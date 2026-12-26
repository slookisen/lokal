// ─── Nightly delete of crawler and bot page views older than 30 days ─────
// dev-request 2026-12-24-sidevisninger-raadata-30-dager (A2A), choice A. What
// is kept and how readers use it: bot-view-retention.ts.
//
// Per day, oldest first:
//   1. every stored-history summary the day belongs to must exist (day, week and
//      month, all sites), because they are computed from the raw rows;
//   2. one transaction: the normal daily rollups for the bot rows, the two bot
//      sums, the new floor and a "delete pending" marker;
//   3. the rows are deleted in small transactions; the last clears the marker.
// A stop anywhere is safe: the next run (or the full prune) finishes the marked
// delete without summing the day again.
//
// Runs 04:00-06:45 UTC, only after tonight's offsite backup of the rfb database
// succeeded and while no backup is running, at most BOT_PRUNE_MAX_DAYS_PER_RUN
// days per night, so the first catch-up takes a few nights.

import type Database from "better-sqlite3";
import { groupOf, VISIT_GAP_MS } from "./traffic-report";
import { isPagePath, isPageViewStatus } from "./page-view-definition";
import { HISTORY_VERTICALS, addDays, dayMs, dayOf, isDay, monthStartOf, weekStartOf } from "./traffic-history-compute";
import { ensureTrafficHistoryForDaySync } from "./traffic-history";
import { getRetentionWindowDays } from "./retention-window";
import { storedClientClass } from "./traffic-classifier";
import {
  BOT_DELETE_PENDING_JOB, BOT_FLOOR_JOB, getBotRetentionDays, isPrunableBotRow, readBotDeletePending, readBotFloor,
} from "./bot-view-retention";

type Db = Database.Database;

export const BOT_PRUNE_MAX_DAYS_PER_RUN = 8;
const DELETE_CHUNK_ROWS = 2000;
const PAUSE_MS = 25;
const FULL_PRUNE_PENDING_JOB = "retention-rolled-delete-pending:analytics_page_views";

/** SQL condition true for the rows the bot prune takes; needs registerBotRowFunction. */
export const BOT_ROW_SQL = "rfb_is_prunable_bot_row(session_id, client_class, is_owner) = 1";

export function registerBotRowFunction(db: Db): void {
  // Called once per row and statement, ~50,000 rows a day: remember the answer per client.
  const memo = new Map<string, number>();
  db.function("rfb_is_prunable_bot_row", { deterministic: true }, (sid: unknown, cls: unknown, owner: unknown) => {
    if (owner === 1) return 0;
    const key = `${sid === null ? "n" : "s"}${cls ?? ""}\u0000${sid ?? ""}`;
    let v = memo.get(key);
    if (v === undefined) {
      if (memo.size > 50_000) memo.clear();
      v = isPrunableBotRow(sid as string | null, cls as string | null, 0) ? 1 : 0;
      memo.set(key, v);
    }
    return v;
  });
}

export interface BotPruneResult {
  daysPruned: number;
  rowsDeleted: number;
  /** The floor after the run. */
  prunedBefore: string | null;
  /** Why the run stopped before it caught up, else null. */
  stopped: string | null;
}

interface ClientAcc { views: number; visits: number; first: string; last: string; lastMs: number }

function addView(m: Map<string, ClientAcc>, key: string, at: string, ms: number): void {
  const a = m.get(key);
  if (!a) { m.set(key, { views: 1, visits: 1, first: at, last: at, lastMs: ms }); return; }
  a.views += 1;
  if (ms - a.lastMs > VISIT_GAP_MS) a.visits += 1;
  a.last = at;
  a.lastMs = ms;
}

/** Writes the two bot sums of [lo, hi). Same page-view, class and visit rules as computeTrafficReport. */
function writeBotSums(db: Db, lo: string, hi: string): void {
  const perSite = new Map<string, Map<string, ClientAcc>>();
  const all = new Map<string, ClientAcc>();
  const pages = new Map<string, number>();
  const rows = db.prepare(`
    SELECT session_id, client_class, path, created_at, status_code, vertical_id FROM analytics_page_views
    WHERE created_at >= ? AND created_at < ? AND ${BOT_ROW_SQL} ORDER BY created_at
  `).raw(true).all(lo, hi) as Array<[string | null, string | null, string, string, number | null, string | null]>;
  for (const [sidRaw, cls, path, at, status, site] of rows) {
    if (!isPagePath(path) || !isPageViewStatus(status)) continue;
    const ms = Date.parse(`${at.replace(" ", "T")}${at.endsWith("Z") ? "" : "Z"}`);
    if (!Number.isFinite(ms)) continue;
    const sid = sidRaw ?? "";
    const v = site ?? "";
    let m = perSite.get(v);
    if (!m) { m = new Map(); perSite.set(v, m); }
    addView(m, sid, at, ms);
    addView(all, sid, at, ms);
    const key = `${v}\u0000${groupOf(storedClientClass(sid, cls))}\u0000${path}`;
    pages.set(key, (pages.get(key) ?? 0) + 1);
  }
  const insClient = db.prepare(`
    INSERT OR REPLACE INTO page_view_bot_client_daily (day, vertical_id, session_id, multi, views, visits, first_at, last_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const [sid, a] of all) {
    const sites = [...perSite].filter(([, m]) => m.has(sid));
    const multi = sites.length > 1 ? 1 : 0;
    for (const [v, m] of sites) {
      const s = m.get(sid)!;
      insClient.run(lo, v, sid, multi, s.views, s.visits, s.first, s.last);
    }
    if (multi) insClient.run(lo, "all", sid, 1, a.views, a.visits, a.first, a.last);
  }
  const insPage = db.prepare("INSERT OR REPLACE INTO page_view_bot_page_daily (day, vertical_id, path, grp, views) VALUES (?, ?, ?, ?, ?)");
  for (const [key, views] of pages) {
    const [v, grp, ...path] = key.split("\u0000");
    insPage.run(lo, v, path.join("\u0000"), grp, views);
  }
}

/** Null when every stored-history period `day` belongs to is stored, else what is missing. */
function missingHistory(db: Db, day: string): string | null {
  const have = db.prepare("SELECT 1 FROM traffic_history WHERE period = ? AND period_start = ? AND vertical = ?");
  const periods: Array<[string, string]> = [["day", day], ["week", weekStartOf(day)], ["month", monthStartOf(day)]];
  for (const [period, start] of periods) {
    for (const v of HISTORY_VERTICALS) if (!have.get(period, start, v)) return `history missing: ${period} ${start} (${v})`;
  }
  return null;
}

/** Finishes an interrupted bot delete. The day is already summed. */
export function* finishPendingBotDelete(db: Db, chunk = DELETE_CHUNK_ROWS): Generator<void, number, void> {
  const pending = readBotDeletePending(db);
  if (!pending) return 0;
  const [lo, hi] = pending.split("|");
  registerBotRowFunction(db);
  const del = db.prepare(`
    DELETE FROM analytics_page_views WHERE rowid IN (
      SELECT rowid FROM analytics_page_views WHERE created_at >= ? AND created_at < ? AND ${BOT_ROW_SQL} LIMIT ?)`);
  const clear = db.prepare("DELETE FROM boot_job_state WHERE job = ? AND last_completed_at = ?");
  let total = 0;
  for (;;) {
    let n = 0;
    db.transaction(() => {
      n = del.run(lo, hi, chunk).changes;
      if (n < chunk) clear.run(BOT_DELETE_PENDING_JOB, pending);
    })();
    total += n;
    if (n < chunk) return total;
    yield;
  }
}

export interface BotPruneOpts {
  nowMs?: number;
  maxDays?: number;
  chunkSize?: number;
  /** Rollup statements for the bot rows of (lo, hi); from retention-service.ts. */
  rollupSql: (db: Db, extraWhere: string) => string[];
}

/** One step per transaction; the caller decides how to pause between them. */
export function* pruneBotViewsSteps(db: Db, opts: BotPruneOpts): Generator<void, BotPruneResult, void> {
  const out: BotPruneResult = { daysPruned: 0, rowsDeleted: 0, prunedBefore: readBotFloor(db), stopped: null };
  const days = getBotRetentionDays();
  const cutoff = dayOf((opts.nowMs ?? Date.now()) - days * 86_400_000);
  db.exec("CREATE TABLE IF NOT EXISTS boot_job_state (job TEXT PRIMARY KEY, last_completed_at TEXT NOT NULL)");
  registerBotRowFunction(db);
  out.rowsDeleted += yield* finishPendingBotDelete(db, opts.chunkSize);
  if (days >= getRetentionWindowDays()) return { ...out, stopped: "disabled (bot limit = full window)" };
  const fullPrunePending = db.prepare("SELECT 1 FROM boot_job_state WHERE job = ?");
  const oldest = (db.prepare("SELECT substr(MIN(created_at), 1, 10) AS d FROM analytics_page_views WHERE created_at >= '1970'").get() as { d: string | null }).d;
  if (!oldest || !isDay(oldest)) return out;
  const setState = db.prepare(`INSERT INTO boot_job_state (job, last_completed_at) VALUES (?, ?)
    ON CONFLICT(job) DO UPDATE SET last_completed_at = excluded.last_completed_at`);
  const rollups = opts.rollupSql(db, ` AND ${BOT_ROW_SQL}`).map((s) => db.prepare(s));

  let day = out.prunedBefore && out.prunedBefore > oldest ? out.prunedBefore : oldest;
  for (; day < cutoff; day = addDays(day, 1)) {
    if (out.daysPruned >= (opts.maxDays ?? BOT_PRUNE_MAX_DAYS_PER_RUN)) return { ...out, stopped: "day cap reached" };
    const next = addDays(day, 1);
    // A day the full prune has rolled up but not deleted yet must not be rolled up
    // again. Checked per day, in the same synchronous step as the transaction.
    if (fullPrunePending.get(FULL_PRUNE_PENDING_JOB)) return { ...out, stopped: "full prune not finished" };
    ensureTrafficHistoryForDaySync(db, day, opts.nowMs);
    const missing = missingHistory(db, day);
    if (missing) return { ...out, stopped: missing };
    db.transaction(() => {
      for (const st of rollups) st.run(day, next);
      writeBotSums(db, day, next);
      setState.run(BOT_FLOOR_JOB, next);
      setState.run(BOT_DELETE_PENDING_JOB, `${day}|${next}`);
    })();
    out.prunedBefore = next;
    yield;
    out.rowsDeleted += yield* finishPendingBotDelete(db, opts.chunkSize);
    out.daysPruned += 1;
    yield;
  }
  return out;
}

/** 04:00-06:45 UTC: after the backup window opens, and done well before the 07-09 morning traffic. */
export function inBotPruneWindow(now: Date): boolean {
  const m = now.getUTCHours() * 60 + now.getUTCMinutes();
  return m >= 4 * 60 && m < 6 * 60 + 45;
}

export function shouldRunBotPrune(now: Date, backup: { configured: boolean; running: unknown; lastSuccessAt: Record<string, string | null> | null }): boolean {
  if (!inBotPruneWindow(now) || !backup.configured || backup.running) return false;
  const last = backup.lastSuccessAt?.rfb;
  // Tonight's copy: the backup window opens at 04:00 UTC.
  return !!last && Date.parse(last) >= dayMs(dayOf(now.getTime())) + 4 * 3600_000;
}

let running = false;
let lastRunDay: string | null = null;

/** The scheduler's tick (index.ts). One finished run per night; never throws. */
export async function runBotPruneTick(deps: {
  db: Db;
  rollupSql: BotPruneOpts["rollupSql"];
  backup: () => Parameters<typeof shouldRunBotPrune>[1];
  now?: () => Date;
  pauseMs?: number;
  maxDays?: number;
}): Promise<BotPruneResult | null> {
  const now = deps.now ?? (() => new Date());
  const today = dayOf(now().getTime());
  if (running || lastRunDay === today) return null;
  running = true;
  try {
    if (!shouldRunBotPrune(now(), deps.backup())) return null;
    const t0 = Date.now();
    const gen = pruneBotViewsSteps(deps.db, { rollupSql: deps.rollupSql, nowMs: now().getTime(), maxDays: deps.maxDays });
    let r = gen.next();
    while (!r.done) {
      await new Promise<void>((resolve) => setTimeout(resolve, deps.pauseMs ?? PAUSE_MS));
      // Another backup started (its read lock keeps the WAL from being reused), or
      // the window closed: stop here. The marker lets the next tick finish.
      if (!inBotPruneWindow(now()) || deps.backup().running) {
        console.log(`[bot-prune] paused, prunedBefore=${readBotFloor(deps.db)}`);
        return null;
      }
      r = gen.next();
    }
    lastRunDay = today;
    try { deps.db.pragma("wal_checkpoint(PASSIVE)"); } catch { /* non-fatal */ }
    console.log(`[bot-prune] days=${r.value.daysPruned} deleted=${r.value.rowsDeleted} prunedBefore=${r.value.prunedBefore} ` +
      `stopped=${r.value.stopped ?? "-"} ms=${Date.now() - t0}`);
    return r.value;
  } catch (err) {
    console.error("[bot-prune] failed (non-fatal):", err);
    return null;
  } finally {
    running = false;
  }
}

/** Tests only. */
export function resetBotPruneTickForTests(): void { running = false; lastRunDay = null; }
