// ─── Resend event pulse ───────────────────────────────────────────────────
// dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad (slookisen/A2A),
// points 1, 2, 3, 4 and 7.
//
// POST /webhooks/resend records every event it handles in resend_webhook_events
// (services/resend-webhook.ts). Until now nothing showed that table, so
// «0 bounces» could mean good addresses OR that Resend had stopped sending
// events. This module reads it:
//
//   • resendWebhookPulse(now)          — the last 24 h per event type and
//     outcome, the transient-bounce count, and how many e-mails the server
//     handed to the relay in the same window (crm_messages, direction 'out',
//     delivery_status 'sent'). Mail sent and zero events → `silent: true`.
//   • resendPulseDigestLine(pulse)     — the one line the daily CS digest
//     (cs-watchdog.ts buildDailyDigest) carries.
//   • summarizeResendWebhookEvents()   — GET /admin/resend-webhook/summary.
//
// Read-only. Counts and timestamps only: no e-mail address, subject or body
// ever leaves this module.

import { getDb } from "../database/init";

/** The outcome services/resend-webhook.ts writes for a non-permanent bounce. */
export const SOFT_BOUNCE_OUTCOME = "soft_bounce_logged";
const DAY_MS = 24 * 3600_000;

export interface ResendEventCount {
  event_type: string;
  outcome: string;
  n: number;
}

export interface ResendWebhookPulse {
  since: string;
  until: string;
  total: number;
  by_type_outcome: ResendEventCount[];
  soft_bounces: number;
  sent: number;
  silent: boolean;
}

function countSentSince(sinceIso: string, untilIso: string): number {
  return (
    getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM crm_messages
          WHERE direction = 'out' AND delivery_status = 'sent' AND sent_at IS NOT NULL
            AND julianday(sent_at) >= julianday(?) AND julianday(sent_at) <= julianday(?)`,
      )
      .get(sinceIso, untilIso) as { n: number }
  ).n;
}

/** Events received in the 24 h before `now`, per type and outcome. Throws on a DB error. */
export function resendWebhookPulse(now: Date = new Date()): ResendWebhookPulse {
  const until = now.toISOString();
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const rows = getDb()
    .prepare(
      `SELECT event_type, outcome, COUNT(*) AS n FROM resend_webhook_events
        WHERE julianday(received_at) >= julianday(?) AND julianday(received_at) <= julianday(?)
        GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2`,
    )
    .all(since, until) as ResendEventCount[];
  const total = rows.reduce((a, r) => a + r.n, 0);
  const soft = rows.filter((r) => r.outcome === SOFT_BOUNCE_OUTCOME).reduce((a, r) => a + r.n, 0);
  const sent = countSentSince(since, until);
  return { since, until, total, by_type_outcome: rows, soft_bounces: soft, sent, silent: sent > 0 && total === 0 };
}

/** Event type and outcome are written by our own code, but keep the line one clean line regardless. */
function clean(s: string): string {
  return String(s).replace(/[^\w.\-]/g, "").slice(0, 60) || "?";
}

/** The digest line. Always one line; starts with «⚠» when mail went out and no event came back. */
export function resendPulseDigestLine(p: ResendWebhookPulse): string {
  const parts = p.by_type_outcome.map((r) => `${clean(r.event_type)}/${clean(r.outcome)} ${r.n}`).join(", ");
  const head = `RESEND-PULS siste døgn: ${p.total} ${p.total === 1 ? "hendelse" : "hendelser"}${parts ? ` (${parts})` : ""}`;
  const tail = `midlertidige avvisninger ${p.soft_bounces} · e-post sendt fra serveren ${p.sent}`;
  if (p.silent) {
    return `⚠ ${head} · ${tail} — e-post er sendt, men ingen hendelser kom fra Resend. Webhooken kan ha stoppet.`;
  }
  return `${head} · ${tail}`;
}

// ─── GET /admin/resend-webhook/summary ───────────────────────────────────
export const RESEND_SUMMARY_DEFAULT_DAYS = 7;
export const RESEND_SUMMARY_MAX_DAYS = 90;

/** Clamp ?days to 1–RESEND_SUMMARY_MAX_DAYS; anything unparsable → the default. */
export function clampSummaryDays(raw: unknown): number {
  const n = typeof raw === "string" && /^\d{1,6}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n)) return RESEND_SUMMARY_DEFAULT_DAYS;
  return Math.min(RESEND_SUMMARY_MAX_DAYS, Math.max(1, n));
}

function toIso(v: string | null | undefined): string | null {
  if (!v) return null;
  const ms = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v) ? Date.parse(v.replace(" ", "T") + "Z") : Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export interface ResendWebhookSummary {
  days: number;
  since: string;
  until: string;
  last_event_at: string | null;
  total: number;
  by_day: Array<{ day: string; event_type: string; outcome: string; n: number }>;
  by_type_outcome: ResendEventCount[];
  soft_bounces: number;
  delivered: { total: number; not_linked_to_crm_message: number };
  message_id: { with: number; without: number; unknown: number };
}

/**
 * The last `days` whole UTC days (today included). Counts only — no address.
 * `delivered.not_linked_to_crm_message`: email.delivered events whose
 * email_delivery_events row has no crm_message_id (or that have no such row,
 * e.g. an ambiguous recipient). `message_id`: how many events carried
 * data.message_id; `unknown` = rows written before that was recorded.
 */
export function summarizeResendWebhookEvents(days: number, now: Date = new Date()): ResendWebhookSummary {
  const db = getDb();
  const startOfToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const since = new Date(startOfToday - (days - 1) * DAY_MS).toISOString();
  const until = now.toISOString();
  const win = `julianday(e.received_at) >= julianday(?) AND julianday(e.received_at) <= julianday(?)`;
  const byDay = db
    .prepare(
      `SELECT date(e.received_at) AS day, e.event_type, e.outcome, COUNT(*) AS n FROM resend_webhook_events e
        WHERE ${win} GROUP BY 1, 2, 3 ORDER BY 1 DESC, 4 DESC, 2, 3`,
    )
    .all(since, until) as Array<{ day: string; event_type: string; outcome: string; n: number }>;
  const byTypeOutcome = db
    .prepare(
      `SELECT e.event_type, e.outcome, COUNT(*) AS n FROM resend_webhook_events e
        WHERE ${win} GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2`,
    )
    .all(since, until) as ResendEventCount[];
  const delivered = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN d.crm_message_id IS NULL THEN 1 ELSE 0 END), 0) AS not_linked
         FROM resend_webhook_events e LEFT JOIN email_delivery_events d ON d.svix_id = e.svix_id
        WHERE ${win} AND e.event_type = 'email.delivered'`,
    )
    .get(since, until) as { total: number; not_linked: number };
  const mid = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN e.has_message_id = 1 THEN 1 ELSE 0 END), 0) AS w,
              COALESCE(SUM(CASE WHEN e.has_message_id = 0 THEN 1 ELSE 0 END), 0) AS wo,
              COALESCE(SUM(CASE WHEN e.has_message_id IS NULL THEN 1 ELSE 0 END), 0) AS unk
         FROM resend_webhook_events e WHERE ${win}`,
    )
    .get(since, until) as { w: number; wo: number; unk: number };
  // Latest event overall (not only in the window): «when did Resend last talk to us».
  const last = db.prepare(`SELECT received_at FROM resend_webhook_events ORDER BY julianday(received_at) DESC LIMIT 1`).get() as
    | { received_at: string }
    | undefined;
  return {
    days,
    since,
    until,
    last_event_at: toIso(last?.received_at),
    total: byTypeOutcome.reduce((a, r) => a + r.n, 0),
    by_day: byDay,
    by_type_outcome: byTypeOutcome,
    soft_bounces: byTypeOutcome.filter((r) => r.outcome === SOFT_BOUNCE_OUTCOME).reduce((a, r) => a + r.n, 0),
    delivered: { total: delivered.total, not_linked_to_crm_message: delivered.not_linked },
    message_id: { with: mid.w, without: mid.wo, unknown: mid.unk },
  };
}
