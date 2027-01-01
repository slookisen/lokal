/**
 * Confirmed assistant opens — dev-request
 * 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut, F2.2.
 *
 * How many times ChatGPT, Claude, Perplexity or DuckDuckGo opened a producer's
 * profile page for someone who asked. An open counts only when the client
 * address is on the list that assistant publishes for exactly that fetcher:
 * the name in the User-Agent alone never counts, because anyone can send it.
 *
 *   counted      GET of a profile page, answered 2xx/304, User-Agent names a
 *                fetcher in CONFIRMED_ASSISTANTS, address on its list
 *   not counted  the same name from any other address; claude-code (a
 *                developer's tool, not someone looking for food); crawlers and
 *                indexers; pages that do not exist (probes); our own traffic
 *
 * The lists, their fetching, validation and refresh are AiReaderIpLists
 * (email-reveal-ai-readers.ts), on an instance of its own. The check runs after
 * the response is sent, so it may wait for a list that is being fetched and
 * never delays a page. The address is used for that check and for the
 * in-memory repeat key (a hash), and is never stored.
 *
 * Repeats: the same address and User-Agent opening the same profile again with
 * the same outcome within ASSISTANT_OPEN_DEDUP_MS counts once, as for «Med i
 * AI-søk». The outcome is part of it so that an open we could not check (no_list)
 * does not hide a confirmed one right after.
 *
 * assistant_open_checks_daily keeps the outcome of every check. Without it a
 * list we failed to fetch (no_list) would look like a day with no opens.
 */

import crypto from "crypto";
import type { Request, Response } from "express";
import type Database from "better-sqlite3";
import { getDb } from "../database/init";
import { isOwnerRequest, type VerticalId } from "./analytics-service";
import { buildRequestMeta, isInternalTraffic } from "./conversation-service";
import { utcDay } from "./profile-ai-deliveries-compute";
import { AiReaderIpLists, type AiReaderIpListFetcher, type AiReaderIpListId, type IpListEvent } from "./email-reveal-ai-readers";

type Db = Database.Database;

export type ConfirmedAssistant = "chatgpt" | "claude" | "perplexity" | "duckduckgo";
export type AssistantOpenOutcome = "confirmed" | "not_listed" | "no_list";

/** The fetchers that open a page because a person asked, each with its own published list. */
export const CONFIRMED_ASSISTANTS: ReadonlyArray<{ assistant: ConfirmedAssistant; pattern: RegExp; list: AiReaderIpListId }> = [
  { assistant: "chatgpt", pattern: /ChatGPT-User/, list: "openai-chatgpt-user" },
  { assistant: "claude", pattern: /Claude-User/, list: "anthropic-bots" },
  { assistant: "perplexity", pattern: /Perplexity-User/, list: "perplexity-user" },
  { assistant: "duckduckgo", pattern: /DuckAssistBot/, list: "duckduckgo-duckassist" },
];

/** The assistant a User-Agent names, or null. claude-code sends «Claude-User (claude-code/…)» and is never one. */
export function assistantOf(userAgent: string): (typeof CONFIRMED_ASSISTANTS)[number] | null {
  if (/claude-code/i.test(userAgent)) return null;
  return CONFIRMED_ASSISTANTS.find((a) => a.pattern.test(userAgent)) ?? null;
}

export const ASSISTANT_OPEN_DEDUP_MS = 30 * 60 * 1000;
export const ASSISTANT_OPEN_FLUSH_MS = 60 * 1000;
/** Upper bound on remembered repeat keys; the oldest go first. */
const MAX_DEDUP_KEYS = 50_000;
/** Checks waiting for a list at once; beyond this an open is recorded as no_list. */
const MAX_WAITING = 500;

const KEY_SEP = "\t";
// vertical \t profile \t day \t assistant -> count not yet written
const pendingOpens = new Map<string, number>();
// vertical \t day \t assistant \t outcome -> count not yet written
const pendingChecks = new Map<string, number>();
// repeat key -> epoch ms until which a repeat is not counted
const seen = new Map<string, number>();

let lists: AiReaderIpLists | null = null;
let clock: () => number = Date.now;
let flushTimer: NodeJS.Timeout | null = null;
let waiting = 0;
const running = new Set<Promise<void>>();

function add(map: Map<string, number>, parts: string[], n = 1): void {
  const key = parts.join(KEY_SEP);
  map.set(key, (map.get(key) ?? 0) + n);
}

function logListEvent(e: IpListEvent): void {
  if (e.outcome === "failed") console.warn(`[assistant-opens] list ${e.list} not fetched (${e.reason}), previous kept: ${e.kept_previous}`);
}

/** True when this open is a repeat inside the window; otherwise remembers it. */
function isRepeat(ip: string, userAgent: string, vertical: string, profileId: string, outcome: AssistantOpenOutcome, nowMs: number): boolean {
  const key = crypto.createHash("sha256").update([ip, userAgent, vertical, profileId, outcome].join("\n")).digest("base64url").slice(0, 24);
  const until = seen.get(key);
  if (until !== undefined && until > nowMs) return true;
  seen.delete(key); // re-inserted last, so the oldest keys stay first
  seen.set(key, nowMs + ASSISTANT_OPEN_DEDUP_MS);
  for (const k of seen.keys()) {
    if (seen.size <= MAX_DEDUP_KEYS) break;
    seen.delete(k);
  }
  return false;
}

async function checkOutcome(from: AiReaderIpLists, list: AiReaderIpListId, ip: string): Promise<AssistantOpenOutcome> {
  if (from.contains(list, ip)) return "confirmed";
  const fetching = from.pending(list);
  if (fetching && waiting < MAX_WAITING) {
    waiting++;
    try { await fetching; } finally { waiting--; }
    if (from.contains(list, ip)) return "confirmed";
  }
  return from.isUsable(list) ? "not_listed" : "no_list";
}

/**
 * Profile pages (seo.ts): checks and counts one open once the response has
 * finished. Everything else is a no-op, and so is everything before
 * startAssistantOpens(). Never throws. Call before res.send.
 */
export function recordAssistantOpen(req: Request, res: Response, profileId: string, vertical: VerticalId = "rfb"): void {
  try {
    const from = lists;
    const userAgent = req.headers?.["user-agent"] ?? "";
    const hit = from && req.method === "GET" && profileId ? assistantOf(userAgent) : null;
    if (!from || !hit) return;
    if (isOwnerRequest(req) || isInternalTraffic(buildRequestMeta(req))) return;
    const ip = req.ip || "";
    res.once("finish", () => {
      if (!((res.statusCode >= 200 && res.statusCode < 300) || res.statusCode === 304)) return;
      const nowMs = clock();
      const task = checkOutcome(from, hit.list, ip)
        .then((outcome) => {
          if (isRepeat(ip, userAgent, vertical, profileId, outcome, nowMs)) return;
          const day = utcDay(nowMs);
          add(pendingChecks, [vertical, day, hit.assistant, outcome]);
          if (outcome === "confirmed") add(pendingOpens, [vertical, profileId, day, hit.assistant]);
        })
        .catch((err) => console.error("[assistant-opens] check failed:", err))
        .finally(() => { running.delete(task); });
      running.add(task);
    });
  } catch (err) {
    console.error("[assistant-opens] record failed:", err);
  }
}

/** Writes the buffered sums in one transaction. Returns the rows written. */
export function flushAssistantOpens(db: Db = getDb()): number {
  if (pendingOpens.size === 0 && pendingChecks.size === 0) return 0;
  const opens = [...pendingOpens];
  const checks = [...pendingChecks];
  pendingOpens.clear();
  pendingChecks.clear();
  try {
    const upOpen = db.prepare(`
      INSERT INTO confirmed_assistant_opens_daily (vertical_id, profile_id, day, assistant, count) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (vertical_id, profile_id, day, assistant) DO UPDATE SET count = count + excluded.count`);
    const upCheck = db.prepare(`
      INSERT INTO assistant_open_checks_daily (vertical_id, day, assistant, outcome, count) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (vertical_id, day, assistant, outcome) DO UPDATE SET count = count + excluded.count`);
    db.transaction(() => {
      for (const [key, n] of opens) upOpen.run(...key.split(KEY_SEP), n);
      for (const [key, n] of checks) upCheck.run(...key.split(KEY_SEP), n);
    })();
    return opens.length + checks.length;
  } catch (err) {
    // Keep the counts for the next flush.
    for (const [key, n] of opens) add(pendingOpens, [key], n);
    for (const [key, n] of checks) add(pendingChecks, [key], n);
    console.error("[assistant-opens] flush failed:", err);
    return 0;
  }
}

/** Turns the counting on (index.ts). The shutdown handlers call flushAssistantOpens once more. */
export function startAssistantOpens(opts: { fetcher?: AiReaderIpListFetcher; now?: () => number } = {}): void {
  if (lists) return;
  clock = opts.now ?? Date.now;
  lists = new AiReaderIpLists({ fetcher: opts.fetcher, now: clock, onEvent: logListEvent });
  flushTimer = setInterval(() => { flushAssistantOpens(); }, ASSISTANT_OPEN_FLUSH_MS);
  flushTimer.unref?.();
}

export interface ConfirmedAssistantOpens {
  /** First day of the window ('YYYY-MM-DD', UTC). */
  from: string;
  /**
   * The first UTC day any open was checked: the count cannot say anything
   * about earlier days. That day itself is only partly covered. null = none yet.
   */
  countingSince: string | null;
  /** Confirmed opens in the window, and how many profiles they were spread over. */
  opens: number;
  profiles: number;
  /** Every check in the window, per assistant and outcome. */
  checks: Array<{ assistant: string; outcome: AssistantOpenOutcome; count: number }>;
}

/** Totals for the last `days` days (today included, max 400), all verticals when none is given. */
export function computeConfirmedAssistantOpens(db: Db, days: number, vertical: string | undefined, nowMs: number): ConfirmedAssistantOpens {
  const span = Math.max(1, Math.min(400, Math.floor(days) || 1));
  const from = utcDay(nowMs - (span - 1) * 86_400_000);
  const v = vertical ?? null;
  const since = db.prepare("SELECT MIN(day) AS d FROM assistant_open_checks_daily WHERE (? IS NULL OR vertical_id = ?)").get(v, v) as { d: string | null };
  const sums = db.prepare(
    `SELECT COALESCE(SUM(count), 0) AS opens, COUNT(DISTINCT vertical_id || ':' || profile_id) AS profiles
       FROM confirmed_assistant_opens_daily WHERE day >= ? AND (? IS NULL OR vertical_id = ?)`,
  ).get(from, v, v) as { opens: number; profiles: number };
  const checks = db.prepare(
    `SELECT assistant, outcome, SUM(count) AS count FROM assistant_open_checks_daily
      WHERE day >= ? AND (? IS NULL OR vertical_id = ?) GROUP BY assistant, outcome ORDER BY assistant, outcome`,
  ).all(from, v, v) as ConfirmedAssistantOpens["checks"];
  return { from, countingSince: since.d, opens: sums.opens, profiles: sums.profiles, checks };
}

/** Test-only: waits for every running check. */
export async function __assistantOpensSettledForTesting(): Promise<void> {
  while (running.size > 0) await Promise.allSettled([...running]);
}

/** Test-only: counting off, everything buffered forgotten. */
export function __resetAssistantOpensForTesting(): void {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
  lists = null;
  clock = Date.now;
  pendingOpens.clear();
  pendingChecks.clear();
  seen.clear();
}
