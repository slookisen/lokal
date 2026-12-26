// ─── Withheld e-mail reveals per day: a counter that survives a deploy ──
// dev-request 2026-12-26-epostvern-teller-for-avviste-visninger.
//
// email-reveal-guard.ts logs one `email_reveal_withheld` line per answer with
// an e-mail held back; no job reads the Fly logs. This module counts the same
// events per UTC day, host and reason in `email_reveal_withheld_daily`
// (database/init.ts), read by GET /admin/email-reveal/withheld.
//
// Request path: record() only adds to an in-memory map keyed day|host|reason
// (never throws, never touches the DB); the day is that of the event, not of
// the write. A short unref'd timer, started by the first record(), adds the
// pending counts to the table in one transaction (additive upsert). A failed
// write keeps them for the next one (the transaction rolled back, so nothing
// is counted twice). The same job deletes rows older than 90 days, at most
// once an hour. Counts not yet written are lost if the process stops.
//
// Counts only: no IP, no client hash, no User-Agent, no profile id, no e-mail.

import type Database from "better-sqlite3";
import { getDb } from "../database/init";
import { trackJob } from "./event-loop-monitor";
import type { EmailRevealHost } from "./email-reveal-guard";

export type EmailRevealWithheldReason = "limit" | "trap_blocked" | "ccbot" | "no_ip";

export const EMAIL_REVEAL_WITHHELD_RETENTION_DAYS = 90;
const FLUSH_EVERY_MS = 30_000;
const PRUNE_EVERY_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The timer's name in the event-loop monitor (stalls, [slow-job]). */
export const EMAIL_REVEAL_WITHHELD_FLUSH_JOB = "email-reveal-withheld-flush";

export interface EmailRevealWithheldRow {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  host: EmailRevealHost;
  reason: EmailRevealWithheldReason;
  /** Answers with at least one e-mail held back. */
  requests: number;
  emails_withheld: number;
}

/** This process's writer, so "nothing withheld" and "writes failing" can be told apart. */
export interface EmailRevealWithheldWriterStats {
  /** Requests written to the table since this process started. */
  persisted_requests: number;
  pending_requests: number;
  pending_emails_withheld: number;
  errors: number;
  last_error_at: string | null;
  last_write_at: string | null;
  /** Rows deleted as older than the retention. */
  pruned: number;
}

export interface EmailRevealWithheldStore {
  /** Request path: O(1), never throws, never touches the DB. */
  record(host: EmailRevealHost, reason: EmailRevealWithheldReason, emailsWithheld: number): void;
  /** Timer (or a test): writes the pending counts, prunes when due. Never throws. */
  flush(): void;
  /**
   * Stored rows from `fromDay` to `toDay` (inclusive) with the pending counts
   * added, ordered by day, host, reason. Throws when the DB read fails.
   */
  read(fromDay: string, toDay: string): EmailRevealWithheldRow[];
  writerStats(): EmailRevealWithheldWriterStats;
  /** Stops the timer (tests). Pending counts stay pending. */
  stop(): void;
}

export interface EmailRevealWithheldStoreDeps {
  /** Default: the main DB (database/init.ts), resolved at flush/read time. */
  getDb?: () => Database.Database;
  now?: () => number;
  /** Timer period; null = no timer (tests call flush()). Default 30 s. */
  flushEveryMs?: number | null;
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const rowKey = (r: { day: string; host: string; reason: string }) => `${r.day}|${r.host}|${r.reason}`;

const UPSERT_SQL = `INSERT INTO email_reveal_withheld_daily (day, host, reason, requests, emails_withheld)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (day, host, reason) DO UPDATE SET
    requests = requests + excluded.requests,
    emails_withheld = emails_withheld + excluded.emails_withheld`;

const READ_SQL = `SELECT day, host, reason, requests, emails_withheld FROM email_reveal_withheld_daily
  WHERE day >= ? AND day <= ?`;

export function createEmailRevealWithheldStore(deps: EmailRevealWithheldStoreDeps = {}): EmailRevealWithheldStore {
  const resolveDb = deps.getDb ?? (() => getDb());
  const now = deps.now ?? Date.now;
  const flushEveryMs = deps.flushEveryMs === undefined ? FLUSH_EVERY_MS : deps.flushEveryMs;
  // At most 3 hosts × 4 reasons per day, and no day older than the retention.
  const pending = new Map<string, EmailRevealWithheldRow>();
  let persisted = 0;
  let errors = 0;
  let pruned = 0;
  let lastErrorAt: string | null = null;
  let lastWriteAt: string | null = null;
  let lastPruneAt = -Infinity;
  let timer: ReturnType<typeof setInterval> | null = null;

  function failed(t: number): void {
    errors++;
    lastErrorAt = new Date(t).toISOString();
  }

  function record(host: EmailRevealHost, reason: EmailRevealWithheldReason, emailsWithheld: number): void {
    try {
      const day = utcDay(now());
      const key = rowKey({ day, host, reason });
      const row = pending.get(key);
      if (row) {
        row.requests++;
        row.emails_withheld += emailsWithheld;
      } else {
        pending.set(key, { day, host, reason, requests: 1, emails_withheld: emailsWithheld });
      }
      if (!timer && flushEveryMs !== null) {
        timer = setInterval(trackJob(EMAIL_REVEAL_WITHHELD_FLUSH_JOB, flush), flushEveryMs);
        if (typeof (timer as any).unref === "function") (timer as any).unref();
      }
    } catch {
      // A counter must never break the answer it counts.
    }
  }

  function flush(): void {
    let t = Date.now();
    try {
      t = now();
      const pruneDue = t - lastPruneAt >= PRUNE_EVERY_MS;
      if (pending.size === 0 && !pruneDue) return;
      // Once an hour whatever happens below: a failing prune is not retried every tick.
      if (pruneDue) lastPruneAt = t;
      const cutoff = utcDay(t - EMAIL_REVEAL_WITHHELD_RETENTION_DAYS * DAY_MS);
      for (const [key, row] of pending) if (row.day < cutoff) pending.delete(key);
      const db = resolveDb();
      if (pending.size > 0) {
        try {
          const upsert = db.prepare(UPSERT_SQL);
          db.transaction(() => {
            for (const r of pending.values()) upsert.run(r.day, r.host, r.reason, r.requests, r.emails_withheld);
          })();
          // Cleared only after the commit; flush is synchronous, so nothing was recorded in between.
          for (const r of pending.values()) persisted += r.requests;
          pending.clear();
          lastWriteAt = new Date(t).toISOString();
        } catch {
          failed(t);
        }
      }
      if (pruneDue) pruned += db.prepare(`DELETE FROM email_reveal_withheld_daily WHERE day < ?`).run(cutoff).changes;
    } catch {
      // flush runs on a timer, where a throw would be an uncaught exception.
      failed(t);
    }
  }

  function read(fromDay: string, toDay: string): EmailRevealWithheldRow[] {
    const rows = new Map<string, EmailRevealWithheldRow>();
    for (const r of resolveDb().prepare(READ_SQL).all(fromDay, toDay) as EmailRevealWithheldRow[]) rows.set(rowKey(r), r);
    for (const [key, p] of pending) {
      if (p.day < fromDay || p.day > toDay) continue;
      const r = rows.get(key);
      if (r) {
        r.requests += p.requests;
        r.emails_withheld += p.emails_withheld;
      } else {
        rows.set(key, { ...p });
      }
    }
    return [...rows.keys()].sort().map((k) => rows.get(k)!);
  }

  function writerStats(): EmailRevealWithheldWriterStats {
    let requests = 0;
    let emails = 0;
    for (const r of pending.values()) {
      requests += r.requests;
      emails += r.emails_withheld;
    }
    return {
      persisted_requests: persisted,
      pending_requests: requests,
      pending_emails_withheld: emails,
      errors,
      last_error_at: lastErrorAt,
      last_write_at: lastWriteAt,
      pruned,
    };
  }

  return {
    record,
    flush,
    read,
    writerStats,
    stop: () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

let shared: EmailRevealWithheldStore | null = null;

/**
 * The process's one store (guard writes, admin route reads), created on first
 * use. Under NODE_ENV=test it has no timer, so a test run never writes counts
 * to whatever DB the singleton happens to hold.
 */
export function emailRevealWithheldStore(): EmailRevealWithheldStore {
  if (!shared) shared = createEmailRevealWithheldStore(process.env.NODE_ENV === "test" ? { flushEveryMs: null } : {});
  return shared;
}

/** Test-only: replace the shared store (null → a fresh default on next use). */
export function __setEmailRevealWithheldStoreForTesting(next: EmailRevealWithheldStore | null): void {
  shared?.stop();
  shared = next;
}
