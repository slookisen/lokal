// ─── KPI storage: daily numbers, snapshots, targets and improvements ───────
// A2A dev-request 2026-12-26-kpi-dashbord-per-nettsted.
//
//   kpi_daily         one row per UTC day and site: the counts of
//                     kpi-daily-compute.ts, kept after the raw rows are pruned.
//                     Aggregates only: no session id, IP hash or user agent.
//   kpi_snapshots     state numbers that have no history of their own (profiles
//                     in the catalogue, profiles with a contact route, owners),
//                     one value per day.
//   kpi_targets       targets Daniel sets on the page. Append-only: the newest
//                     row per KPI and site is the target, a NULL target removes it.
//   kpi_improvements  the improvement list: findings the page makes itself
//                     (origin 'auto', one row per stable key) and reports
//                     written by a person ('manuell').
//
// The tables are created on first use, like search_insights: with the feature
// removed nothing reads or writes them.

import type Database from "better-sqlite3";
import { computeKpiDay, planKpiDays, type KpiDay, type KpiDayDetail, type KpiDayItem, type KpiDaySummary } from "./kpi-daily-compute";
import type { VerticalId } from "./analytics-service";

type Db = Database.Database;

export const KPI_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS kpi_daily (
        day TEXT NOT NULL,
        vertical TEXT NOT NULL,
        version INTEGER NOT NULL,
        summary TEXT NOT NULL,
        detail TEXT NOT NULL,
        computed_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (day, vertical)
      )`,
  `CREATE TABLE IF NOT EXISTS kpi_snapshots (
        day TEXT NOT NULL,
        vertical TEXT NOT NULL,
        metric TEXT NOT NULL,
        value REAL NOT NULL,
        PRIMARY KEY (day, vertical, metric)
      ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS kpi_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kpi TEXT NOT NULL,
        vertical TEXT NOT NULL,
        target REAL,
        note TEXT,
        set_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
  `CREATE TABLE IF NOT EXISTS kpi_improvements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        origin TEXT NOT NULL,
        vertical TEXT NOT NULL,
        kpi TEXT,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        suggestion TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'ny',
        note TEXT,
        link TEXT,
        shipped_on TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        resolved_at TEXT,
        returned_on TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
];

const ensured = new WeakSet<object>();

export function ensureKpiTables(db: Db): void {
  if (ensured.has(db)) return;
  for (const ddl of KPI_DDL) db.exec(ddl);
  ensured.add(db);
}

// ── Daily numbers ──────────────────────────────────────────────────────

export function writeKpiDay(db: Db, d: KpiDay): void {
  ensureKpiTables(db);
  db.prepare(`
    INSERT INTO kpi_daily (day, vertical, version, summary, detail, computed_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(day, vertical) DO UPDATE SET
      version = excluded.version, summary = excluded.summary, detail = excluded.detail, computed_at = excluded.computed_at
  `).run(d.day, d.vertical, d.version, JSON.stringify(d.summary), JSON.stringify(d.detail));
}

export interface StoredKpiDay { day: string; version: number; summary: KpiDaySummary }

/** A row that cannot be read is a day that is not measured, never a page that cannot be shown. The job computes it again (runKpiJob). */
function readRow<T>(json: string, what: string): T | null {
  try {
    return JSON.parse(json) as T;
  } catch {
    console.error(`[kpi] unreadable row: ${what}`);
    return null;
  }
}

/** Stored days of one site in [from, to] (inclusive), oldest first. */
export function readKpiDays(db: Db, vertical: VerticalId, from: string, to: string): StoredKpiDay[] {
  ensureKpiTables(db);
  return (db.prepare("SELECT day, version, summary FROM kpi_daily WHERE vertical = ? AND day >= ? AND day <= ? ORDER BY day")
    .all(vertical, from, to) as Array<{ day: string; version: number; summary: string }>)
    .flatMap((r) => { const summary = readRow<KpiDaySummary>(r.summary, `kpi_daily ${r.day} ${vertical}`); return summary ? [{ day: r.day, version: r.version, summary }] : []; });
}

/** `skip`: days to leave out. */
export function readKpiDetails(db: Db, vertical: VerticalId, from: string, to: string, skip?: ReadonlySet<string>): KpiDayDetail[] {
  ensureKpiTables(db);
  return (db.prepare("SELECT day, detail FROM kpi_daily WHERE vertical = ? AND day >= ? AND day <= ? ORDER BY day")
    .all(vertical, from, to) as Array<{ day: string; detail: string }>)
    .filter((r) => !skip?.has(r.day)).flatMap((r) => readRow<KpiDayDetail>(r.detail, `kpi_daily ${r.day} ${vertical} (detail)`) ?? []);
}

// ── Snapshots ──────────────────────────────────────────────────────────

export function writeSnapshots(db: Db, day: string, vertical: VerticalId, values: Record<string, number | null>): void {
  ensureKpiTables(db);
  const stmt = db.prepare(`
    INSERT INTO kpi_snapshots (day, vertical, metric, value) VALUES (?, ?, ?, ?)
    ON CONFLICT(day, vertical, metric) DO UPDATE SET value = excluded.value
  `);
  for (const [metric, value] of Object.entries(values)) if (value !== null && Number.isFinite(value)) stmt.run(day, vertical, metric, value);
}

export function readSnapshots(db: Db, vertical: VerticalId, metric: string, from: string, to: string): Map<string, number> {
  ensureKpiTables(db);
  return new Map((db.prepare("SELECT day, value FROM kpi_snapshots WHERE vertical = ? AND metric = ? AND day >= ? AND day <= ? ORDER BY day")
    .all(vertical, metric, from, to) as Array<{ day: string; value: number }>).map((r) => [r.day, r.value]));
}

// ── Targets ────────────────────────────────────────────────────────────

export interface KpiTarget { value: number; note: string | null; setAt: string }

export function readTargets(db: Db, vertical: VerticalId): Map<string, KpiTarget> {
  ensureKpiTables(db);
  const out = new Map<string, KpiTarget>();
  for (const r of db.prepare("SELECT kpi, target, note, set_at FROM kpi_targets WHERE vertical = ? ORDER BY id")
    .all(vertical) as Array<{ kpi: string; target: number | null; note: string | null; set_at: string }>) {
    if (r.target === null) out.delete(r.kpi);
    else out.set(r.kpi, { value: r.target, note: r.note, setAt: r.set_at });
  }
  return out;
}

export function setTarget(db: Db, vertical: VerticalId, kpi: string, target: number | null, note: string | null): void {
  ensureKpiTables(db);
  db.prepare("INSERT INTO kpi_targets (kpi, vertical, target, note) VALUES (?, ?, ?, ?)").run(kpi, vertical, target, note);
}

// ── Improvements ───────────────────────────────────────────────────────

export const IMPROVEMENT_STATUSES = ["ny", "planlagt", "i_arbeid", "satt_i_drift", "avvist"] as const;
export type ImprovementStatus = (typeof IMPROVEMENT_STATUSES)[number];
export const IMPROVEMENT_SEVERITIES = ["hoy", "middels", "lav"] as const;
export type ImprovementSeverity = (typeof IMPROVEMENT_SEVERITIES)[number];

/** A finding the page makes itself; `key` is stable so the same problem stays one row. */
export interface AutoFinding {
  key: string;
  vertical: VerticalId;
  kpi: string | null;
  severity: ImprovementSeverity;
  title: string;
  detail: string;
  suggestion: string;
  evidence: string[];
}

export interface Improvement {
  id: number;
  key: string;
  origin: "auto" | "manuell";
  vertical: VerticalId;
  kpi: string | null;
  severity: ImprovementSeverity;
  title: string;
  detail: string;
  suggestion: string;
  evidence: string[];
  status: ImprovementStatus;
  note: string | null;
  /** Dev-request slug or pull request, as text. */
  link: string | null;
  /** Day the improvement went live: marked on the KPI's chart, and the split of the before/after numbers. */
  shippedOn: string | null;
  firstSeen: string;
  lastSeen: string;
  /** Automatic findings only: the day the condition was gone. */
  resolvedAt: string | null;
  /** Automatic findings only: marked as shipped, gone, and then found again on this day. */
  returnedOn: string | null;
}

interface ImprovementRow {
  id: number; key: string; origin: string; vertical: string; kpi: string | null; severity: string; title: string; detail: string;
  suggestion: string; evidence: string; status: string; note: string | null; link: string | null; shipped_on: string | null;
  first_seen: string; last_seen: string; resolved_at: string | null; returned_on: string | null;
}

function toImprovement(r: ImprovementRow): Improvement {
  let evidence: string[] = [];
  try { evidence = JSON.parse(r.evidence) as string[]; } catch { /* keep the row readable */ }
  return {
    id: r.id, key: r.key, origin: r.origin as Improvement["origin"], vertical: r.vertical as VerticalId, kpi: r.kpi,
    severity: r.severity as ImprovementSeverity, title: r.title, detail: r.detail, suggestion: r.suggestion, evidence,
    status: r.status as ImprovementStatus, note: r.note, link: r.link, shippedOn: r.shipped_on,
    firstSeen: r.first_seen, lastSeen: r.last_seen, resolvedAt: r.resolved_at, returnedOn: r.returned_on,
  };
}

export function readImprovements(db: Db, vertical?: VerticalId): Improvement[] {
  ensureKpiTables(db);
  const rows = (vertical
    ? db.prepare("SELECT * FROM kpi_improvements WHERE vertical = ? ORDER BY id").all(vertical)
    : db.prepare("SELECT * FROM kpi_improvements ORDER BY id").all()) as ImprovementRow[];
  return rows.map(toImprovement);
}

export function readImprovement(db: Db, id: number): Improvement | null {
  ensureKpiTables(db);
  const r = db.prepare("SELECT * FROM kpi_improvements WHERE id = ?").get(id) as ImprovementRow | undefined;
  return r ? toImprovement(r) : null;
}

/**
 * The site's current automatic findings: new ones are added, known ones get
 * today's text and numbers (status and note are Daniel's and never touched),
 * and ones no longer found are marked as gone. One that comes back opens again,
 * also when it was marked as shipped (returned_on).
 *
 * `unjudged`: keys the numbers could not say anything about today. Those stay
 * as they are: missing numbers are not the same as a problem that is solved.
 */
export function syncAutoFindings(db: Db, vertical: VerticalId, findings: readonly AutoFinding[], day: string, unjudged: readonly string[] = []): void {
  ensureKpiTables(db);
  const upsert = db.prepare(`
    INSERT INTO kpi_improvements (key, origin, vertical, kpi, severity, title, detail, suggestion, evidence, first_seen, last_seen)
    VALUES (@key, 'auto', @vertical, @kpi, @severity, @title, @detail, @suggestion, @evidence, @day, @day)
    ON CONFLICT(key) DO UPDATE SET
      kpi = excluded.kpi, severity = excluded.severity, title = excluded.title, detail = excluded.detail,
      suggestion = excluded.suggestion, evidence = excluded.evidence, last_seen = excluded.last_seen,
      returned_on = CASE WHEN resolved_at IS NOT NULL AND status = 'satt_i_drift' THEN excluded.last_seen ELSE returned_on END,
      resolved_at = NULL, updated_at = datetime('now')
  `);
  db.transaction(() => {
    for (const f of findings) {
      if (f.vertical !== vertical) throw new Error(`finding ${f.key} is not for ${vertical}`);
      upsert.run({ ...f, evidence: JSON.stringify(f.evidence), day });
    }
    const keys = JSON.stringify([...findings.map((f) => f.key), ...unjudged]);
    db.prepare(`
      UPDATE kpi_improvements SET resolved_at = ?, updated_at = datetime('now')
       WHERE origin = 'auto' AND vertical = ? AND resolved_at IS NULL AND key NOT IN (SELECT value FROM json_each(?))
    `).run(day, vertical, keys);
  })();
}

export interface NewImprovement {
  vertical: VerticalId; kpi: string | null; severity: ImprovementSeverity; title: string; detail: string; suggestion: string;
}

export function addImprovement(db: Db, n: NewImprovement, day: string): Improvement {
  ensureKpiTables(db);
  const id = db.transaction(() => {
    const r = db.prepare(`
      INSERT INTO kpi_improvements (key, origin, vertical, kpi, severity, title, detail, suggestion, first_seen, last_seen)
      VALUES ('ny', 'manuell', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(n.vertical, n.kpi, n.severity, n.title, n.detail, n.suggestion, day, day);
    db.prepare("UPDATE kpi_improvements SET key = ? WHERE id = ?").run(`manuell:${r.lastInsertRowid}`, r.lastInsertRowid);
    return Number(r.lastInsertRowid);
  })();
  return readImprovement(db, id)!;
}

export interface ImprovementPatch { status?: ImprovementStatus; note?: string | null; link?: string | null; shippedOn?: string | null }

export function patchImprovement(db: Db, id: number, p: ImprovementPatch): Improvement | null {
  ensureKpiTables(db);
  const row = readImprovement(db, id);
  if (!row) return null;
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [col, v] of [["status", p.status], ["note", p.note], ["link", p.link], ["shipped_on", p.shippedOn]] as const) {
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    params.push(v);
  }
  // A new status or a new day in production is an answer to a finding that came back. A note is not.
  if ((p.status !== undefined && p.status !== row.status) || (p.shippedOn !== undefined && p.shippedOn !== row.shippedOn)) sets.push("returned_on = NULL");
  if (sets.length) db.prepare(`UPDATE kpi_improvements SET ${sets.join(", ")}, updated_at = datetime('now') WHERE id = ?`).run(...params, id);
  return readImprovement(db, id);
}

// ── The job ────────────────────────────────────────────────────────────

/** `vertical` null: a step that is shared by the sites. */
export interface KpiJobError { vertical: VerticalId | null; message: string }

export interface KpiJobResult {
  planned: number;
  computed: number;
  failed: number;
  /** The first five per site. */
  errors: KpiJobError[];
  ms: number;
  skipped?: string;
}

export interface KpiJobDeps {
  db: Db;
  nowMs?: number;
  /** Computes one day; the default runs it in the stats worker when usable, else synchronously. */
  compute?: (item: KpiDayItem, nowMs: number) => Promise<KpiDay>;
  /** After the days: catalogue snapshots and findings (kpi-findings.ts). Gives what went wrong, per site. */
  after?: (db: Db, nowMs: number) => KpiJobError[];
  /** Do nothing when the stats worker cannot be used (production: never scan page views on the main thread). */
  requireWorker?: boolean;
}

let running: Promise<KpiJobResult> | null = null;
let lastRun: (KpiJobResult & { at: string }) | null = null;

export function getKpiJobState(): { running: boolean; lastRun: typeof lastRun } {
  return { running: running !== null, lastRun };
}

/** Computes every missing day, newest first, one at a time. One run at a time. */
export function runKpiJob(deps: KpiJobDeps): Promise<KpiJobResult> {
  if (running) return running;
  running = (async () => {
    const t0 = Date.now();
    const nowMs = deps.nowMs ?? Date.now();
    const result: KpiJobResult = { planned: 0, computed: 0, failed: 0, errors: [], ms: 0 };
    const note = (vertical: VerticalId | null, message: string) => {
      result.failed += 1;
      if (result.errors.filter((e) => e.vertical === vertical).length < 5) result.errors.push({ vertical, message });
    };
    const say = (err: unknown) => (err instanceof Error ? err.message : String(err));
    try {
      ensureKpiTables(deps.db);
      const off = require("./offthread-stats") as typeof import("./offthread-stats");
      const worker = off.offThreadStatsEnvUsable(deps.db);
      if (deps.requireWorker && !deps.compute && !worker) {
        result.skipped = "stats worker not usable (OFFTHREAD_STATS_DISABLED=1 or no WAL)";
        return result;
      }
      const compute = deps.compute ?? (async (item: KpiDayItem, now: number) =>
        worker ? off.runStatsTaskOffThread<KpiDay>(deps.db.name, { kind: "kpiDay", item, nowMs: now }) : computeKpiDay(deps.db, item, now));
      // A row that cannot be read counts as not stored.
      const stored = deps.db.prepare("SELECT day, vertical, CASE WHEN json_valid(summary) AND json_valid(detail) THEN version ELSE 0 END AS version FROM kpi_daily").all() as Array<{ day: string; vertical: string; version: number }>;
      const items = planKpiDays(deps.db, stored, nowMs);
      result.planned = items.length;
      for (const item of items) {
        try {
          writeKpiDay(deps.db, await compute(item, nowMs));
          result.computed += 1;
        } catch (err) {
          note(item.vertical, `${item.day}: ${say(err)}`);
        }
        await new Promise<void>((r) => setImmediate(r));
      }
      try { for (const e of deps.after?.(deps.db, nowMs) ?? []) note(e.vertical, e.message); } catch (err) { note(null, say(err)); }
      return result;
    } finally {
      result.ms = Date.now() - t0;
      lastRun = { ...result, at: new Date().toISOString() };
    }
  })().finally(() => { running = null; });
  return running;
}

/** Boot + hourly runs (index.ts). Off with KPI_DASHBOARD_JOB_DISABLED=1. */
export function startKpiScheduler(opts: {
  getDb: () => Db;
  after: (db: Db, nowMs: number) => KpiJobError[];
  bootDelayMs?: number;
  intervalMs?: number;
  log?: (msg: string) => void;
}): { stop: () => void } {
  const log = opts.log ?? ((m: string) => console.log(m));
  if (process.env.KPI_DASHBOARD_JOB_DISABLED === "1") {
    log("[kpi] disabled (KPI_DASHBOARD_JOB_DISABLED=1)");
    return { stop: () => {} };
  }
  const tick = async () => {
    try {
      const r = await runKpiJob({ db: opts.getDb(), after: opts.after, requireWorker: true });
      if (r.computed || r.failed || r.skipped) {
        log(`[kpi] computed ${r.computed}/${r.planned} days in ${r.ms} ms${r.failed ? `, ${r.failed} failed: ${r.errors.map((e) => `${e.vertical ?? "all"} ${e.message}`).join("; ")}` : ""}${r.skipped ? `, skipped: ${r.skipped}` : ""}`);
      }
    } catch (err) {
      log(`[kpi] job failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const boot = setTimeout(() => void tick(), opts.bootDelayMs ?? 0);
  const every = setInterval(() => void tick(), opts.intervalMs ?? 3600_000);
  boot.unref?.();
  every.unref?.();
  return { stop: () => { clearTimeout(boot); clearInterval(every); } };
}
