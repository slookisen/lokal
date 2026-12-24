// ─── Crawler and bot page views: 30 days raw, daily sums until day 60 ────
// dev-request 2026-12-24-sidevisninger-raadata-30-dager (A2A), choice A.
//
// Raw rows in analytics_page_views by crawlers and bots are deleted after
// getBotRetentionDays() (30) days; people, AI assistants fetching for someone,
// scripts, scanners and rows of unknown class keep the full window
// (RFB_AUTO_PRUNE_DAYS, 60). The prune itself is bot-view-prune.ts.
//
// Every bot row of a day before the "floor" (readBotFloor) lives in two small
// daily tables instead, so a window that reaches further back than 30 days
// keeps its crawler numbers:
//   page_view_bot_client_daily  day x site x client: page views, visits, first
//                               and last time. Views, unique visitors, visits,
//                               bot names and the daily series come out exact.
//   page_view_bot_page_daily    day x site x page x group: page views.
// Both are deleted when the day leaves the full window. Client ids are the
// session_id of the raw row (salted IP hash + the bot's user agent), so they
// must not outlive it.
//
// The floor is one stored day, written in the same transaction as the day's
// sums. A reader takes a day before the floor from the sums and skips the bot
// rows that may still be waiting to be deleted: no day is counted twice or lost.
//
// Pure: no database/init import, safe in the off-thread stats worker.

import type Database from "better-sqlite3";
import { getRetentionWindowDays } from "./retention-window";
import { storedClientClass, uaFromSessionId, type ClientClass } from "./traffic-classifier";

type Db = Database.Database;

/** The classes deleted after 30 days: the statistics' crawler and bot classes. */
export const PRUNED_BOT_CLASSES: ReadonlySet<ClientClass> = new Set<ClientClass>([
  "ai_crawler", "search_engine", "seo_bot", "social", "other_bot",
]);

export const DEFAULT_BOT_RETENTION_DAYS = 30;

/**
 * Days raw crawler and bot rows are kept: RFB_BOT_PRUNE_DAYS, default 30, never
 * under 30 (a lower limit is Daniel's decision) and never over the full window.
 * At the full window (rollback: RFB_BOT_PRUNE_DAYS=60) the bot prune does nothing.
 */
export function getBotRetentionDays(): number {
  const full = getRetentionWindowDays();
  const days = parseInt(process.env.RFB_BOT_PRUNE_DAYS || "", 10) || DEFAULT_BOT_RETENTION_DAYS;
  return Math.min(full, Math.max(DEFAULT_BOT_RETENTION_DAYS, days));
}

/**
 * True for a raw row the bot prune may delete. The class is the statistics' own
 * (storedClientClass), so a row is never deleted as a bot and counted as a
 * person. A row with neither a stored class nor a user agent is unknown: kept.
 */
export function isPrunableBotRow(sessionId: string | null, clientClass: string | null, isOwner: number | null): boolean {
  if (isOwner === 1) return false;
  const sid = sessionId ?? "";
  if (!clientClass && !uaFromSessionId(sid).trim()) return false;
  return PRUNED_BOT_CLASSES.has(storedClientClass(sid, clientClass));
}

export const BOT_FLOOR_JOB = "bot-rows-pruned-before:analytics_page_views";
export const BOT_DELETE_PENDING_JOB = "bot-rows-delete-pending:analytics_page_views";

function readState(db: Db, job: string): string | null {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'boot_job_state'").get();
  if (!table) return null;
  return (db.prepare("SELECT last_completed_at AS v FROM boot_job_state WHERE job = ?").get(job) as { v: string } | undefined)?.v ?? null;
}

/** First UTC day ('YYYY-MM-DD') whose bot rows are all still raw; null when none were ever pruned. */
export function readBotFloor(db: Db): string | null {
  const v = readState(db, BOT_FLOOR_JOB);
  return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

/** "lo|hi" of a day that is summed but not fully deleted, or null. */
export function readBotDeletePending(db: Db): string | null {
  return readState(db, BOT_DELETE_PENDING_JOB);
}

export interface BotClientDay {
  day: string;
  session_id: string;
  views: number;
  visits: number;
  first_at: string;
  last_at: string;
}

export interface BotPageSum {
  path: string;
  grp: "ai_crawler" | "bot";
  views: number;
}

/**
 * The days of [fromIso, toIso) that must be read from the sums, or null when
 * the whole window is raw. A window that starts in the middle of a day takes
 * the whole day (as analytics-rollup-reads.ts): at most one day more.
 */
export function botSumWindow(db: Db, fromIso: string, toIso: string): { fromDay: string; toDay: string; floor: string } | null {
  const floor = readBotFloor(db);
  if (!floor) return null;
  const fromDay = fromIso.slice(0, 10);
  // Exclusive end: a window ending inside a day includes that day.
  const lastDay = new Date(Date.parse(toIso.replace(" ", "T") + "Z") - 1).toISOString().slice(0, 10);
  const afterLast = new Date(Date.parse(`${lastDay}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const toDay = afterLast < floor ? afterLast : floor;
  return fromDay < toDay ? { fromDay, toDay, floor } : null;
}

/** One row per client and day, oldest first. `vertical` undefined = all sites. */
export function readBotClientDays(db: Db, w: { fromDay: string; toDay: string }, vertical?: string): BotClientDay[] {
  // A client on several sites in one day has a row per site (multi = 1) plus one
  // 'all' row, because its visits do not add up across sites.
  const site = vertical ? "vertical_id = ?" : "(vertical_id = 'all' OR multi = 0)";
  return db.prepare(`
    SELECT day, session_id, views, visits, first_at, last_at FROM page_view_bot_client_daily
    WHERE day >= ? AND day < ? AND ${site} ORDER BY day, first_at
  `).all(w.fromDay, w.toDay, ...(vertical ? [vertical] : [])) as BotClientDay[];
}

/** Bot page views per page and group over the days; `pathPrefix` narrows it. */
export function readBotPageSums(db: Db, w: { fromDay: string; toDay: string }, vertical?: string, pathPrefix?: string): BotPageSum[] {
  const V = vertical ? " AND vertical_id = ?" : "";
  const P = pathPrefix ? " AND substr(path, 1, ?) = ?" : "";
  return db.prepare(`
    SELECT path, grp, SUM(views) AS views FROM page_view_bot_page_daily
    WHERE day >= ? AND day < ?${V}${P} GROUP BY path, grp
  `).all(w.fromDay, w.toDay, ...(vertical ? [vertical] : []), ...(pathPrefix ? [pathPrefix.length, pathPrefix] : [])) as BotPageSum[];
}
