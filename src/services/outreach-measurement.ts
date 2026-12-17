// ─── Shared read-only helpers for the per-send outreach measurements ───────
//
// Used by GET /api/opplevelser/admin/gardssalg-outreach-v4-measurement
// (routes/opplevelser.ts, Opplevagent) and GET /api/marketplace/admin/
// rfb-outreach-measurement (routes/admin-rfb-outreach-measurement.ts, RFB),
// so both count a human page view, a reply and a «fjern» the same way.
// Moved out of routes/opplevelser.ts unchanged (behaviour identical); reads
// only, never writes.

import type { getDb } from "../database/init";
import { storedClientClass } from "./traffic-classifier";
import { replyOwnText } from "./cs-inbound";

type Db = ReturnType<typeof getDb>;

/** `YYYY-MM-DD HH:MM:SS` (UTC) — the format SQLite's datetime('now') columns hold. */
export function toSqliteUtc(d: Date): string {
  return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
}

/**
 * Human page views (shared definition, see profile-activity-service getViews30)
 * of one exact path in [from, to): owner views left out, 2xx/304 only, and the
 * session classed 'human' by storedClientClass.
 */
export function countHumanPageViews(db: Db, path: string, from: Date, to: Date): number {
  const sessions = db
    .prepare(
      `SELECT session_id, MAX(client_class) AS client_class, COUNT(*) AS views
         FROM analytics_page_views
        WHERE path = ?
          AND (is_owner IS NULL OR is_owner = 0)
          AND created_at >= ? AND created_at < ?
          AND (status_code IS NULL OR (status_code >= 200 AND status_code < 300) OR status_code = 304)
          AND session_id IS NOT NULL
        GROUP BY session_id`,
    )
    .all(path, toSqliteUtc(from), toSqliteUtc(to)) as Array<{ session_id: string; client_class: string | null; views: number }>;
  let human = 0;
  for (const s of sessions) {
    if (storedClientClass(s.session_id, s.client_class) === "human") human += s.views;
  }
  return human;
}

/**
 * Per outreach send: replied, «fjern» reply, and unsubscribed («fjern» or an
 * email_bounces 'unsubscribe' row after the send — the /avmeld link writes one,
 * services/avmeld-service.ts). A reply is an inbound crm_messages row in the
 * send's CRM thread, or from the recipient address, at or after the send.
 * «fjern» is read only in the text the sender wrote (replyOwnText): our own
 * mail, quoted in the reply, tells the recipient to answer «fjern» and must
 * not count.
 *
 * The returned function takes the thread id (null: address lookup only), the
 * recipient address (lower-cased; "" = none) and the send time.
 */
export function makeOutreachReplyClassifier(db: Db) {
  // Two statements instead of one OR: thread_id is indexed (idx_crm_messages_thread);
  // from_email has no index on crm_messages, so that lookup is a scan, run once per
  // send (a handful of sends per day). datetime() normalises ISO ('T…Z') and
  // space-format timestamps so same-day replies compare correctly.
  const replyByThreadStmt = db.prepare(
    `SELECT id, body_text FROM crm_messages
      WHERE direction = 'in' AND thread_id = ?
        AND datetime(COALESCE(sent_at, received_at)) >= datetime(?)`,
  );
  const replyByAddressStmt = db.prepare(
    `SELECT id, body_text FROM crm_messages
      WHERE direction = 'in' AND LOWER(from_email) = ?
        AND datetime(COALESCE(sent_at, received_at)) >= datetime(?)`,
  );
  const unsubStmt = db.prepare(
    `SELECT COUNT(*) AS n FROM email_bounces WHERE LOWER(TRIM(email)) = ? AND bounce_type = 'unsubscribe' AND datetime(bounced_at) >= datetime(?)`,
  );
  return (threadId: string | null, recipient: string, sentAt: string): { replied: boolean; fjern: boolean; unsubscribed: boolean } => {
    const replyRows = [
      ...(threadId ? (replyByThreadStmt.all(threadId, sentAt) as Array<{ id: string; body_text: string | null }>) : []),
      ...(recipient ? (replyByAddressStmt.all(recipient, sentAt) as Array<{ id: string; body_text: string | null }>) : []),
    ];
    const replies = replyRows.filter((r, i) => replyRows.findIndex((x) => x.id === r.id) === i);
    const fjern = replies.some((r) => /\bfjern\b/i.test(replyOwnText(r.body_text)));
    const unsubscribed = fjern || (recipient !== "" && (unsubStmt.get(recipient, sentAt) as { n: number }).n > 0);
    return { replied: replies.length > 0, fjern, unsubscribed };
  };
}
