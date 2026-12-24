// ─── DB table sizes: the computation behind GET /admin/db/table-sizes ──
// dev-request 2026-12-24-tabellstorrelser-uten-aa-fryse-serveren (A2A).
//
// `dbstat` reads every page of the DB file (7.7 s and 22.2 s measured in prod,
// before the file passed 1.8 GB), so prod runs this only in the off-thread
// stats worker ("diagnostics" lane, offthread-stats.ts). Keep the import graph
// pure: the worker loads this file, so no database/init and no side effects.
//
// SELECT-only against sqlite_master and `dbstat`.

import type Database from "better-sqlite3";

interface DbStatRow {
  name: string;
  bytes: number;
  pages: number;
}

interface TableSizeEntry {
  name: string;
  type: "table" | "index";
  bytes: number;
  mb: number;
  pages: number;
  row_count: number | null;
}

function toMb(bytes: number): number {
  return Math.round((bytes / 1024 / 1024) * 10) / 10;
}

// Shape of a freshly-computed (or cached) result, before the route stitches
// the `cached` flag on.
export interface TableSizesPayload {
  success: true;
  total_bytes: number;
  total_mb: number;
  dbstat_total_bytes: number;
  generated_at: string;
  tables: TableSizeEntry[];
}

// Per-table/index byte breakdown via SQLite's built-in `dbstat` virtual
// table, joined against sqlite_master to label rows as "table" vs "index"
// and to attach a live row count for real tables. Sorted descending by
// bytes so the biggest consumer is first. Reads every page of the file.
export function computeTableSizes(db: Database.Database): TableSizesPayload {
  // dbstat gives us per-name (table or index btree) page/byte totals.
  const statRows = db
    .prepare(`SELECT name, SUM(pgsize) AS bytes, COUNT(*) AS pages FROM dbstat GROUP BY name`)
    .all() as DbStatRow[];

  // sqlite_master tells us which names are real, user-created tables (as
  // opposed to indexes, or internal sqlite-owned tables/btrees like
  // sqlite_sequence / sqlite_autoindex_* / sqlite_stat1). Everything in
  // dbstat that isn't one of these "real tables" is reported as an index —
  // that includes actual CREATE INDEX rows and any internal sqlite_%
  // btrees, both of which we deliberately don't COUNT(*) on.
  const realTableNames = new Set(
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all()
      .map((r: any) => r.name as string),
  );

  // One COUNT(*) per real table. There are only a few dozen tables and
  // this endpoint is admin-only / infrequently called, so N small queries
  // is fine — no need to optimize this into a single statement.
  const rowCountByTable = new Map<string, number>();
  for (const tableName of realTableNames) {
    try {
      const row = db.prepare(`SELECT COUNT(*) AS c FROM "${tableName}"`).get() as { c: number };
      rowCountByTable.set(tableName, row.c);
    } catch {
      // Should not happen (name came straight from sqlite_master), but
      // don't let one bad table sink the whole diagnostic.
      rowCountByTable.set(tableName, -1);
    }
  }

  const tables: TableSizeEntry[] = statRows.map((r) => {
    const type: "table" | "index" = realTableNames.has(r.name) ? "table" : "index";
    const bytes = Number(r.bytes) || 0;
    return {
      name: r.name,
      type,
      bytes,
      mb: toMb(bytes),
      pages: Number(r.pages) || 0,
      row_count: type === "table" ? (rowCountByTable.get(r.name) ?? null) : null,
    };
  });

  tables.sort((a, b) => b.bytes - a.bytes);

  const dbstatTotalBytes = tables.reduce((sum, t) => sum + t.bytes, 0);

  // Cross-check against PRAGMA page_count * page_size, which reflects the
  // full file size including free pages / overhead that dbstat's per-name
  // grouping may not fully account for. These two numbers are NOT
  // guaranteed to be identical — dbstat sums pages attributed to named
  // btrees, while page_count*page_size is the raw file size (can include
  // freelist pages not attributed to any table/index). We report the
  // pragma-derived total as `total_bytes` (the more authoritative "actual
  // file size" figure) and keep dbstat's sum implicitly reflected in the
  // per-row breakdown.
  const pageCount = (db.pragma("page_count", { simple: true }) as number) || 0;
  const pageSize = (db.pragma("page_size", { simple: true }) as number) || 0;
  const pragmaTotalBytes = pageCount * pageSize;

  const totalBytes = pragmaTotalBytes || dbstatTotalBytes;

  return {
    success: true,
    total_bytes: totalBytes,
    total_mb: toMb(totalBytes),
    // Surfaced for transparency: if this differs meaningfully from
    // total_bytes, the gap is free/unattributed pages (e.g. after a large
    // DELETE without VACUUM) — itself a useful diagnostic signal.
    dbstat_total_bytes: dbstatTotalBytes,
    generated_at: new Date().toISOString(),
    tables,
  };
}
