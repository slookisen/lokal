// ─── «Trenger svar» — CS på serveren, S1a ────────────────────────────────
// dev-request 2026-11-10-cs-paa-serveren (slookisen/A2A), skive S1 punkt 4.
//
// Until now nothing on the server could tell which customer threads were
// still unanswered: status was whatever the CS agent last set, a reply to a
// done thread did not reopen it, and a CS reply sent via /compose landed in a
// new thread, so the original never showed an outbound message. This module
// computes it from the messages themselves:
//
//   a thread needs a reply when
//     • status is not done/archived,
//     • category is not system/leverandor, and not an inbound sales pitch
//       (marketing thread whose first message is inbound) — a reply to OUR
//       outreach (marketing thread started outbound) does need an answer,
//     • its latest inbound is newer than its latest REAL outbound (sent_at),
//     • that latest inbound is not an automated mail (auto-reply/bounce/DMARC or TLS report),
//     • and nobody marked it «trenger ikke svar» after that inbound.
//
// Age is hours since the latest inbound; level P0 ≥ 24 h, P1 ≥ 12 h.
// Open crm_untriaged rows and failed inbound forwards are reported alongside,
// because they are inbound mail nobody has handled either.

import { failedReplyDeliveries } from "./crm-delivery-status";
import { getDb } from "../database/init";
import { crmService } from "./crm-service";
import { attachmentsByMessage, attachmentsForInboundThreadId, type AttachmentView } from "./inbound-attachments";
import type { Actor } from "./crm-service";

// ─── Shared SQL fragments ────────────────────────────────────────────
// The one definition of «a message from a person», «a reply that reached the
// customer» and «a thread a customer can be owed a reply in». computeNeedsReply
// and computeReplyWithin24h both build on these, so «Trenger svar» and the
// reply-time claims can never disagree about what counts. Each takes a fixed
// SQL alias written in this file — never user input.

/** Julian day a message counts from: sent_at, else received_at (inbound rows rarely carry sent_at). */
export const INBOUND_JD_SQL = (m: string): string => `COALESCE(julianday(${m}.sent_at), julianday(${m}.received_at))`;

/**
 * An inbound message from a person. An auto-reply, bounce or DMARC/TLS report
 * (raw_metadata.automated = 1) is not; a message without the flag ('{}' / NULL
 * metadata) is.
 */
export const HUMAN_INBOUND_SQL = (m: string): string =>
  `(${m}.direction = 'in' AND NOT (COALESCE(json_valid(${m}.raw_metadata), 0) = 1 AND COALESCE(json_extract(${m}.raw_metadata, '$.automated'), 0) = 1))`;

/**
 * An outbound message that actually went out (sent_at set, delivery_status
 * 'sent') and that Resend did not report as bounced / complained (S3) — a
 * reply that never reached the customer does not count as answered.
 */
export const DELIVERED_OUTBOUND_SQL = (m: string): string =>
  `(${m}.direction = 'out' AND ${m}.sent_at IS NOT NULL AND ${m}.delivery_status = 'sent'
    AND NOT EXISTS (SELECT 1 FROM crm_message_delivery d WHERE d.crm_message_id = ${m}.id AND d.status IN ('bounced', 'complained')))`;

/**
 * A thread a customer can be owed a reply in: not system/leverandor, and not
 * an inbound sales pitch. 'marketing' covers two kinds of thread: OUR outreach
 * (first message outbound — a producer's reply there is exactly what CS must
 * answer) and inbound sales pitches to us (first message inbound — no reply
 * owed). Only the latter is excluded. Says nothing about status.
 */
export const CUSTOMER_THREAD_SQL = (t: string): string =>
  `(COALESCE(${t}.category, 'unknown') NOT IN ('system', 'leverandor')
    AND NOT (
      COALESCE(${t}.category, 'unknown') = 'marketing'
      AND (SELECT m0.direction FROM crm_messages m0
            WHERE m0.thread_id = ${t}.id
            ORDER BY COALESCE(julianday(m0.sent_at), julianday(m0.received_at)) ASC
            LIMIT 1) = 'in'
    ))`;

export const NEEDS_REPLY_P1_HOURS = 12;
export const NEEDS_REPLY_P0_HOURS = 24;

export type NeedsReplyLevel = "p0" | "p1" | "normal";

export function needsReplyLevel(ageHours: number): NeedsReplyLevel {
  if (ageHours >= NEEDS_REPLY_P0_HOURS) return "p0";
  if (ageHours >= NEEDS_REPLY_P1_HOURS) return "p1";
  return "normal";
}

export interface NeedsReplyThread {
  thread_id: string;
  vertical: string;
  subject: string | null;
  status: string;
  category: string | null;
  contact_email: string;
  contact_name: string | null;
  contact_id: string;
  contact_type: string | null;
  last_inbound_at: string;
  last_outbound_at: string | null;
  age_hours: number;
  level: NeedsReplyLevel;
  /** S5: where the conversation came from — the public contact form, or e-mail. */
  source?: "kontaktskjema" | "e-post";
  /** S2: the thread's latest open reply proposal, if any (status + why it stopped). */
  proposal?: { id: string; status: string; block_reason: string | null; created_at: string } | null;
  /** Files on the inbound messages nobody has answered yet (absent when there are none). */
  attachments?: AttachmentView[];
}

/** S2: an outbound reply that did not get out (failed, or outcome unknown). */
export interface NeedsReplyOutboundFailed {
  proposal_id: string | null;
  outbox_id: string | null;
  thread_id: string | null;
  vertical: string | null;
  to_email: string | null;
  reason: string | null;
  at: string;
}

export interface NeedsReplyUntriaged {
  id: string;
  thread_id: string;
  from_email: string;
  subject: string | null;
  created_at: string;
  age_hours: number;
  level: NeedsReplyLevel;
  /** Files on the parked e-mail (absent when there are none). */
  attachments?: AttachmentView[];
}

export interface NeedsReplyReport {
  generated_at: string;
  counts: {
    threads: number;
    p0: number;
    p1: number;
    by_vertical: Record<string, number>;
    untriaged_open: number;
    forward_failed: number;
    crm_register_errors_7d: number;
    /** S2: proposals waiting for Daniel in the approval queue. */
    approval_needed: number;
    /** S2: replies that did not get out in the last 7 days (proposals + resend_send outbox rows). */
    outbound_failed_7d: number;
  };
  threads: NeedsReplyThread[];
  untriaged: NeedsReplyUntriaged[];
  outbound_failed: NeedsReplyOutboundFailed[];
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** The «needs reply» report. `vertical` filters threads (untriaged is platform-less and always included). */
export function computeNeedsReply(opts: { vertical?: string | null; limit?: number } = {}): NeedsReplyReport {
  const db = getDb();
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  const params: unknown[] = [];
  let verticalClause = "";
  if (opts.vertical) {
    verticalClause = "AND t.vertical_id = ?";
    params.push(opts.vertical);
  }
  // The clock starts at the latest inbound message from a PERSON. An
  // auto-reply or bounce never starts it, and never hides an earlier human
  // message that is still unanswered. Times compared with julianday (rows
  // mix SQLite and ISO formats).
  const rows = db
    .prepare(
      `WITH h AS (
         -- A sent_at julianday cannot parse falls back to received_at.
         SELECT m.thread_id, MAX(${INBOUND_JD_SQL("m")}) AS jd
           FROM crm_messages m
          WHERE ${HUMAN_INBOUND_SQL("m")}
          GROUP BY m.thread_id
       ), oa AS (
         SELECT thread_id, MAX(julianday(sent_at)) AS jd
           FROM crm_messages
          WHERE direction = 'out' AND sent_at IS NOT NULL AND delivery_status = 'sent'
          GROUP BY thread_id
       ), o AS (
         -- S3: a reply Resend reported as bounced / complained did not reach
         -- the customer — it does not count as answered.
         SELECT m.thread_id, MAX(julianday(m.sent_at)) AS jd
           FROM crm_messages m
          WHERE ${DELIVERED_OUTBOUND_SQL("m")}
          GROUP BY m.thread_id
       )
       SELECT t.id AS thread_id, t.vertical_id AS vertical, t.subject, t.status, t.category,
              c.email AS contact_email, c.name AS contact_name, c.id AS contact_id, c.type AS contact_type,
              strftime('%Y-%m-%dT%H:%M:%SZ', h.jd) AS last_inbound_at, t.last_outbound_at,
              (julianday('now') - h.jd) * 24.0 AS age_hours
         FROM crm_threads t
         JOIN crm_contacts c ON c.id = t.contact_id
         JOIN h ON h.thread_id = t.id
         LEFT JOIN o ON o.thread_id = t.id
         LEFT JOIN oa ON oa.thread_id = t.id
         LEFT JOIN crm_thread_flags f ON f.thread_id = t.id
        WHERE COALESCE(t.status, 'new') NOT IN ('done', 'archived')
          AND ${CUSTOMER_THREAD_SQL("t")}
          AND h.jd IS NOT NULL
          AND (o.jd IS NULL OR h.jd > o.jd)
          -- last_outbound_at only decides for threads with no outbound message
          -- rows (legacy backfill); otherwise the messages above decide.
          AND (oa.jd IS NOT NULL OR t.last_outbound_at IS NULL OR julianday(t.last_outbound_at) IS NULL OR h.jd > julianday(t.last_outbound_at))
          AND (f.no_reply_at IS NULL OR julianday(f.no_reply_at) < h.jd)
          ${verticalClause}
        ORDER BY h.jd ASC
        LIMIT ${limit}`,
    )
    .all(...params) as Array<Omit<NeedsReplyThread, "level">>;

  const threads: NeedsReplyThread[] = rows.map((r) => {
    const age = Math.max(0, round1(Number(r.age_hours) || 0));
    return { ...r, age_hours: age, level: needsReplyLevel(age), source: r.thread_id.startsWith("kontakt-") ? "kontaktskjema" : "e-post" };
  });

  const untriagedRows = db
    .prepare(
      `SELECT id, thread_id, from_email, subject, created_at,
              (julianday('now') - julianday(created_at)) * 24.0 AS age_hours
         FROM crm_untriaged
        WHERE resolved_at IS NULL
        ORDER BY created_at ASC
        LIMIT 500`,
    )
    .all() as Array<Omit<NeedsReplyUntriaged, "level">>;
  const untriaged: NeedsReplyUntriaged[] = untriagedRows.map((r) => {
    const age = Math.max(0, round1(Number(r.age_hours) || 0));
    return { ...r, age_hours: age, level: needsReplyLevel(age) };
  });

  // Files the customer sent: they must be read, or at least mentioned in the reply.
  try {
    if (db.prepare("SELECT 1 FROM inbound_email_attachments LIMIT 1").get()) {
      const unanswered = db.prepare(
        `SELECT m.id FROM crm_messages m
          WHERE m.thread_id = ? AND m.direction = 'in'
            AND ${INBOUND_JD_SQL("m")} > COALESCE(
              (SELECT MAX(julianday(o.sent_at)) FROM crm_messages o WHERE o.thread_id = m.thread_id AND ${DELIVERED_OUTBOUND_SQL("o")}), 0)`,
      );
      for (const t of threads) {
        const files = attachmentsByMessage(t.thread_id);
        if (files.size === 0) continue;
        const list = (unanswered.all(t.thread_id) as Array<{ id: string }>).flatMap((m) => files.get(m.id) ?? []);
        if (list.length) t.attachments = list;
      }
      for (const u of untriaged) {
        const list = attachmentsForInboundThreadId(u.thread_id);
        if (list.length) u.attachments = list;
      }
    }
  } catch {
    // inbound_email_attachments missing (pre-migration DB)
  }

  const byVertical: Record<string, number> = {};
  for (const t of threads) byVertical[t.vertical] = (byVertical[t.vertical] ?? 0) + 1;

  let forwardFailed = 0;
  let registerErrors = 0;
  try {
    // Still being retried, plus the ones given up on in the last 7 days.
    forwardFailed = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM inbound_email_log
            WHERE forward_status = 'failed'
               OR (forward_status = 'exhausted' AND julianday(received_at) >= julianday('now') - 7)`,
        )
        .get() as { n: number }
    ).n;
    registerErrors = (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM inbound_email_log WHERE crm_status = 'error' AND julianday(received_at) >= julianday('now') - 7",
        )
        .get() as { n: number }
    ).n;
  } catch {
    // inbound_email_log missing (pre-migration DB) — report zero, not a 500.
  }

  // S2: open proposals per listed thread, the approval queue, and replies that did not get out.
  let approvalNeeded = 0;
  const outboundFailed: NeedsReplyOutboundFailed[] = [];
  try {
    const open = db.prepare(
      `SELECT id, status, block_reason, created_at FROM cs_reply_proposals
        WHERE thread_id = ? AND status IN ('pending', 'approval_needed', 'approved', 'sending', 'failed')
        ORDER BY created_at DESC LIMIT 1`,
    );
    for (const t of threads) t.proposal = (open.get(t.thread_id) as NeedsReplyThread["proposal"]) ?? null;
    approvalNeeded = (db.prepare("SELECT COUNT(*) AS n FROM cs_reply_proposals WHERE status = 'approval_needed'").get() as { n: number }).n;
    const failedProposals = db
      .prepare(
        `SELECT id AS proposal_id, outbox_id, thread_id, vertical, to_email, COALESCE(block_reason, last_error) AS reason, updated_at AS at
           FROM cs_reply_proposals
          WHERE status = 'failed' AND julianday(updated_at) >= julianday('now') - 7
          ORDER BY updated_at DESC LIMIT 100`,
      )
      .all() as NeedsReplyOutboundFailed[];
    outboundFailed.push(...failedProposals);
  } catch {
    // cs_reply_proposals missing (pre-migration DB)
  }
  try {
    const seen = new Set(outboundFailed.map((o) => o.outbox_id).filter(Boolean));
    const failedOutbox = db
      .prepare(
        `SELECT NULL AS proposal_id, id AS outbox_id, thread_id, vertical_id AS vertical, to_emails AS to_email, error AS reason,
                COALESCE(processed_at, created_at) AS at
           FROM crm_outbox
          WHERE intent = 'resend_send' AND status = 'failed'
            AND julianday(COALESCE(processed_at, created_at)) >= julianday('now') - 7
          ORDER BY COALESCE(processed_at, created_at) DESC LIMIT 100`,
      )
      .all() as NeedsReplyOutboundFailed[];
    // A failed outbox row whose reply proposal is still alive (back-off
    // before a retry, or back in Daniel's queue) has not finally failed: the
    // proposal decides. Only a proposal in «failed» (listed above) or no
    // proposal at all counts.
    const ownerStatus = (() => {
      try {
        const st = db.prepare(`SELECT status FROM cs_reply_proposals WHERE outbox_id = ?`);
        return (id: string | null) => (id ? ((st.get(id) as { status: string } | undefined)?.status ?? null) : null);
      } catch {
        return (_id: string | null) => null; // cs_reply_proposals missing (pre-migration DB)
      }
    })();
    for (const o of failedOutbox) {
      if (seen.has(o.outbox_id)) continue;
      const owner = ownerStatus(o.outbox_id);
      if (owner !== null && owner !== "failed") continue;
      outboundFailed.push(o);
    }
  } catch {
    // ignore
  }
  // S3: replies Resend reported as bounced / complained.
  for (const d of failedReplyDeliveries(new Date(Date.now() - 7 * 86400_000).toISOString())) {
    outboundFailed.push({
      proposal_id: null,
      outbox_id: null,
      thread_id: d.thread_id,
      vertical: d.vertical,
      to_email: d.to_emails,
      reason: `${d.status}${d.detail ? ` (${d.detail})` : ""}`,
      at: d.updated_at,
    });
  }

  return {
    generated_at: new Date().toISOString(),
    counts: {
      threads: threads.length,
      p0: threads.filter((t) => t.level === "p0").length + untriaged.filter((u) => u.level === "p0").length,
      p1: threads.filter((t) => t.level === "p1").length + untriaged.filter((u) => u.level === "p1").length,
      by_vertical: byVertical,
      untriaged_open: untriaged.length,
      forward_failed: forwardFailed,
      crm_register_errors_7d: registerErrors,
      approval_needed: approvalNeeded,
      outbound_failed_7d: outboundFailed.length,
    },
    threads,
    untriaged,
    outbound_failed: outboundFailed,
  };
}

// ─── Reply time: was the customer answered within 24 h? ───────────────
// dev-request 2026-11-29-cs-svartid-claim-fra-serveren (slookisen/A2A), spec 1.
//
// «Trenger svar» above is a snapshot (who waits NOW). This is the matching
// flow measure, built on the same fragments, so it counts exactly the
// messages and replies «Trenger svar» counts:
//
//   customer turn   a human inbound message (HUMAN_INBOUND_SQL) whose previous
//                   counted message in the thread is a delivered reply from us
//                   (DELIVERED_OUTBOUND_SQL), or that is the thread's first.
//                   Further customer messages before our reply belong to the
//                   same turn: the clock starts at the FIRST one and is not
//                   restarted by a reminder («hallo?»), so one long wait is one
//                   late turn, not several. Automated inbound (auto-reply,
//                   bounce, DMARC report) never starts or extends a turn.
//   answered ≤ 24 h the first delivered reply after the turn start has
//                   sent_at ≤ start + 24 h. A Gmail draft, a queued or failed
//                   send, and a reply that bounced or drew a complaint do not
//                   count (same as «Trenger svar»).
//   window          turns that STARTED in [windowStart, windowEnd). The caller
//                   puts windowEnd ≥ 24 h before the time of measurement, so
//                   every counted turn has had its full 24 h: fresh mail is
//                   never counted as late, and the result for a window does
//                   not change with the hour the digest happens to run.
//   excluded        a turn is left out (and counted in `excluded_*`) when
//                   • someone marked the thread «trenger ikke svar» while the
//                     turn was open (no_reply_at ≥ start, before any reply), or
//                   • the thread is done/archived now and the turn never got a
//                     reply — closed without an answer is «no reply needed»,
//                     the same rule «Trenger svar» uses. A thread answered late
//                     and then closed still counts as late.
//                   Threads that are no customer thread (CUSTOMER_THREAD_SQL:
//                   system, leverandor, inbound sales pitch) are never counted.
//                   Untriaged mail (crm_untriaged) has no thread yet and is not
//                   counted here (it is in p0_open).
//   per thread      a thread counts once in `needing` when ≥ 1 counted turn
//                   started in the window, and once in `replied_within_24h`
//                   when EVERY counted turn that started there was answered
//                   ≤ 24 h. replied/needing is then «share of customer threads
//                   in which nobody waited more than 24 h for us».
// Senders: direction is what decides. An inbound message is the customer's
// (also when sent from one of our own addresses — then the CRM filed it as
// inbound, and «Trenger svar» treats it the same); an outbound one is ours.

export const REPLY_WITHIN_HOURS = 24;

export interface ReplyWithin24hThread {
  thread_id: string;
  vertical: string;
  /** Hours from the first counted turn start in the window that missed 24 h to its reply; null = no reply yet. */
  wait_hours: number | null;
}

export interface ReplyWithin24hReport {
  window_start: string;
  window_end: string;
  needing: number;
  replied_within_24h: number;
  /** Counted customer turns (a thread can have more than one in the window). */
  turns: number;
  turns_replied_within_24h: number;
  excluded_no_reply_mark: number;
  excluded_closed_without_reply: number;
  by_vertical: Record<string, { needing: number; replied_within_24h: number }>;
  /** Threads that missed 24 h, oldest wait first (at most 20). */
  late: ReplyWithin24hThread[];
}

/**
 * Customer threads with a turn that started in [windowStart, windowEnd), and
 * how many of them were answered within 24 h. `measuredAt` (default: now) caps
 * the messages read, so a test or a re-run sees what was known then.
 */
export function computeReplyWithin24h(windowStart: Date, windowEnd: Date, measuredAt: Date = new Date()): ReplyWithin24hReport {
  const db = getDb();
  const ws = windowStart.toISOString();
  const we = windowEnd.toISOString();
  const at = measuredAt.toISOString();
  // Threads with a human inbound message in the window.
  const cand = `SELECT DISTINCT m.thread_id FROM crm_messages m JOIN crm_threads t ON t.id = m.thread_id
                 WHERE ${HUMAN_INBOUND_SQL("m")}
                   AND ${INBOUND_JD_SQL("m")} >= julianday(?) AND ${INBOUND_JD_SQL("m")} < julianday(?)
                   AND ${CUSTOMER_THREAD_SQL("t")}`;
  const threads = db
    .prepare(
      `SELECT t.id AS thread_id, t.vertical_id AS vertical, COALESCE(t.status, 'new') AS status, julianday(f.no_reply_at) AS no_reply_jd
         FROM crm_threads t
         LEFT JOIN crm_thread_flags f ON f.thread_id = t.id
        WHERE t.id IN (${cand})`,
    )
    .all(ws, we) as Array<{ thread_id: string; vertical: string; status: string; no_reply_jd: number | null }>;
  // Their counted messages (human inbound + delivered outbound) up to the time
  // of measurement, oldest first; an inbound and a reply at the same instant:
  // inbound first, so the reply answers it (as in «Trenger svar», h.jd > o.jd).
  const msgs = db
    .prepare(
      `SELECT m.thread_id, m.direction,
              CASE WHEN m.direction = 'in' THEN ${INBOUND_JD_SQL("m")} ELSE julianday(m.sent_at) END AS jd
         FROM crm_messages m
        WHERE m.thread_id IN (${cand})
          AND (${HUMAN_INBOUND_SQL("m")} OR ${DELIVERED_OUTBOUND_SQL("m")})
          AND CASE WHEN m.direction = 'in' THEN ${INBOUND_JD_SQL("m")} ELSE julianday(m.sent_at) END <= julianday(?)
        ORDER BY m.thread_id, jd ASC, m.direction ASC`,
    )
    .all(ws, we, at) as Array<{ thread_id: string; direction: "in" | "out"; jd: number | null }>;
  const byThread = new Map<string, Array<{ direction: "in" | "out"; jd: number }>>();
  for (const m of msgs) {
    if (m.jd === null || !Number.isFinite(m.jd)) continue;
    const list = byThread.get(m.thread_id) ?? [];
    list.push({ direction: m.direction, jd: m.jd });
    byThread.set(m.thread_id, list);
  }
  // Window bounds on SQLite's own julianday scale, so they compare exactly with the rows.
  const { ws_jd: wsJd, we_jd: weJd } = db.prepare("SELECT julianday(?) AS ws_jd, julianday(?) AS we_jd").get(ws, we) as { ws_jd: number; we_jd: number };
  const dayFrac = REPLY_WITHIN_HOURS / 24;

  const out: ReplyWithin24hReport = {
    window_start: ws, window_end: we, needing: 0, replied_within_24h: 0, turns: 0, turns_replied_within_24h: 0,
    excluded_no_reply_mark: 0, excluded_closed_without_reply: 0, by_vertical: {}, late: [],
  };
  for (const t of threads) {
    // Turns: start at the first inbound after a reply (or the first inbound), end at the next reply.
    const turns: Array<{ start: number; reply: number | null }> = [];
    let open: { start: number; reply: number | null } | null = null;
    for (const m of byThread.get(t.thread_id) ?? []) {
      if (m.direction === "in") {
        if (!open) { open = { start: m.jd, reply: null }; turns.push(open); }
      } else if (open) {
        open.reply = m.jd;
        open = null;
      }
    }
    let counted = 0;
    let onTime = 0;
    let firstMiss: number | null | undefined;
    for (const turn of turns) {
      if (turn.start < wsJd || turn.start >= weJd) continue;
      if (t.no_reply_jd !== null && t.no_reply_jd >= turn.start && (turn.reply === null || t.no_reply_jd < turn.reply)) {
        out.excluded_no_reply_mark++;
        continue;
      }
      if (turn.reply === null && (t.status === "done" || t.status === "archived")) {
        out.excluded_closed_without_reply++;
        continue;
      }
      counted++;
      if (turn.reply !== null && turn.reply - turn.start <= dayFrac) onTime++;
      else if (firstMiss === undefined) firstMiss = turn.reply === null ? null : Math.round((turn.reply - turn.start) * 240) / 10;
    }
    if (counted === 0) continue;
    out.turns += counted;
    out.turns_replied_within_24h += onTime;
    out.needing++;
    const v = (out.by_vertical[t.vertical] ??= { needing: 0, replied_within_24h: 0 });
    v.needing++;
    if (onTime === counted) {
      out.replied_within_24h++;
      v.replied_within_24h++;
    } else {
      out.late.push({ thread_id: t.thread_id, vertical: t.vertical, wait_hours: firstMiss ?? null });
    }
  }
  out.late.sort((a, b) => (b.wait_hours ?? Infinity) - (a.wait_hours ?? Infinity));
  out.late = out.late.slice(0, 20);
  return out;
}

export const NO_REPLY_REASON_MAX = 300;

/**
 * Mark a thread «trenger ikke svar» as of now. A later inbound makes it need
 * a reply again (the mark only covers inbound up to this moment).
 */
export function markNoReplyNeeded(threadId: string, reason: string, actor: Actor): { ok: true } | { ok: false; error: string } {
  const r = (reason ?? "").trim();
  if (!r) return { ok: false, error: "reason_required" };
  if (r.length > NO_REPLY_REASON_MAX) return { ok: false, error: "reason_too_long" };
  const db = getDb();
  const t = db.prepare("SELECT id, contact_id FROM crm_threads WHERE id = ?").get(threadId) as
    | { id: string; contact_id: string }
    | undefined;
  if (!t) return { ok: false, error: "thread_not_found" };
  // ISO with milliseconds, so a mark set in the same second as an inbound
  // (SQLite datetime has whole seconds) still compares strictly after it.
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO crm_thread_flags (thread_id, no_reply_reason, no_reply_at, no_reply_by, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(thread_id) DO UPDATE SET no_reply_reason = excluded.no_reply_reason,
       no_reply_at = excluded.no_reply_at, no_reply_by = excluded.no_reply_by, updated_at = datetime('now')`,
  ).run(threadId, r, now, actor);
  crmService.logAction({ threadId, contactId: t.contact_id, type: "no_reply_needed", actor, payload: { reason: r } });
  return { ok: true };
}
