// ─── GET /api/marketplace/admin/rfb-outreach-measurement (admin, read-only) ─
//
// RFB utsending v4, AC7: per RFB outreach e-mail the daily job actually sent,
// what happened in the 72 hours after it. The RFB twin of GET /api/opplevelser/
// admin/gardssalg-outreach-v4-measurement (routes/opplevelser.ts) and built on
// the same helpers (services/outreach-measurement.ts): the same human page-view
// definition, the same reply / «fjern» / unsubscribe rule.
//
// Source: rfb_marketing_send_ledger rows with status 'sent' and a template
// starting with `rfb-outreach-` (services/rfb-marketing-daily.ts writes one per
// recipient). Per send:
//   • sent_at           — COALESCE(updated_at, reserved_at). updated_at is set by
//                          finalizeLedgerRow right after the transport confirmed
//                          the send (ISO-8601), so for a 'sent' row it is the send
//                          time; reserved_at (just before compose) is the fallback.
//                          `day` is only the UTC date.
//   • slug              — slugify(agents.name), as resolveRfbCanonicalProfileUrl
//                          builds https://rettfrabonden.com/produsent/<slug>; null
//                          when the agent row is gone.
//   • views_profile_72h — countHumanPageViews of /produsent/<slug> in
//                          [sent_at, sent_at + 72 h).
//   • selger_opens_72h  — always null: the mail links to /selger?agent=<id>, and
//                          the page-view middleware stores req.path without the
//                          query string (analytics-service trackPageView), so an
//                          open cannot be tied to an agent. (Only /selger.html
//                          keeps its query — trackSelgerHtmlOpen — and the mail
//                          does not link there.)
//   • code_requested    — an agent_claims row for the agent created at or after
//                          the send (any status: the producer asked to take the
//                          profile over), test rows (source 'test') left out.
//   • claimed           — agents.claimed_at is set.
//   • replied / fjern / unsubscribed — makeOutreachReplyClassifier on the
//                          ledger's thread_id and the recipient address
//                          (crm_messages direction 'in'; «fjern» only in the
//                          sender's own text; email_bounces 'unsubscribe', which
//                          is also where /avmeld records, services/avmeld-service.ts).
//   • delivery          — crm_message_delivery.status of the CRM message behind
//                          the ledger's outbox_id (crm_outbox.crm_message_id);
//                          null when there is no link or no verdict yet.
//
// No personal data in the answer: no e-mail address, no message text, no
// person names. The recipient address is used only inside the SQL lookups.
// Reads only; no schema change. On a locked secondary vertical host
// (opplevagent.no / finn-tannlege.com) the answer is empty, as for the other
// rfb-only admin reads (routes/analytics.ts lockedVerticalForHost).

import { Router, Request, Response, NextFunction } from "express";
import { getDb } from "../database/init";
import { countHumanPageViews, makeOutreachReplyClassifier, toSqliteUtc } from "../services/outreach-measurement";
import { slugify } from "../utils/slug";

type Db = ReturnType<typeof getDb>;

export const RFB_OUTREACH_MEASUREMENT_WINDOW_HOURS = 72;
export const RFB_OUTREACH_MEASUREMENT_DEFAULT_DAYS = 28;
export const RFB_OUTREACH_MEASUREMENT_MAX_DAYS = 60;

/**
 * True on a locked secondary vertical host — the same test as routes/analytics.ts
 * lockedVerticalForHost (not exported there; analytics-service starts a timer at
 * import, so it is not pulled in for three lines).
 */
function isLockedSecondaryHost(req: Request): boolean {
  const h = (req.hostname || "").toLowerCase();
  return h.includes("finn-tannlege") || h.includes("opplevagent");
}

function getAdminKey(): string {
  return process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const expected = getAdminKey();
  const provided = (req.headers["x-admin-key"] as string) || "";
  if (!expected || !provided || provided !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }
  next();
}

export interface RfbOutreachMeasurementRow {
  agent_id: string;
  slug: string | null;
  sent_at: string;
  touch: string;
  template: string;
  subject_variant: string | null;
  window_complete: boolean;
  views_profile_72h: number | null;
  selger_opens_72h: number | null;
  code_requested: boolean;
  claimed: boolean;
  replied: boolean;
  fjern: boolean;
  unsubscribed: boolean;
  delivery: string | null;
}

export interface RfbOutreachMeasurementTemplateSummary {
  sends: number;
  replied: number;
  fjern: number;
  unsubscribed: number;
  code_requested: number;
  claimed: number;
  with_views_72h: number;
}

export interface RfbOutreachMeasurement {
  success: true;
  window_hours: number;
  window: { from: string | null; to: string | null; days: number };
  summary: { total_sends: number; by_template: Record<string, RfbOutreachMeasurementTemplateSummary> };
  sends: RfbOutreachMeasurementRow[];
}

/** The answer on a locked secondary vertical host: nothing. */
export function emptyRfbOutreachMeasurement(): RfbOutreachMeasurement {
  return {
    success: true,
    window_hours: RFB_OUTREACH_MEASUREMENT_WINDOW_HOURS,
    window: { from: null, to: null, days: 0 },
    summary: { total_sends: 0, by_template: {} },
    sends: [],
  };
}

/** `?days=` → 1..60 (floored, capped), default 28. */
export function parseRfbOutreachMeasurementDays(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1
    ? Math.min(Math.floor(n), RFB_OUTREACH_MEASUREMENT_MAX_DAYS)
    : RFB_OUTREACH_MEASUREMENT_DEFAULT_DAYS;
}

/** A prepared statement, or null when its table/column is missing (pre-migration DB). */
function prepareOrNull(db: Db, sql: string) {
  try {
    return db.prepare(sql);
  } catch {
    return null;
  }
}

export function computeRfbOutreachMeasurement(db: Db, opts: { days: number; now?: Date }): RfbOutreachMeasurement {
  const now = opts.now ?? new Date();
  const from = new Date(now.getTime() - opts.days * 24 * 60 * 60 * 1000);
  const ledger = db
    .prepare(
      `SELECT id, agent_id, recipient_email, touch, subject_variant, template, thread_id, outbox_id,
              COALESCE(updated_at, reserved_at) AS sent_at
         FROM rfb_marketing_send_ledger
        WHERE status = 'sent' AND template LIKE 'rfb-outreach-%'
          AND datetime(COALESCE(updated_at, reserved_at)) >= datetime(?)
          AND datetime(COALESCE(updated_at, reserved_at)) <= datetime(?)
        ORDER BY datetime(COALESCE(updated_at, reserved_at)) ASC, id ASC`,
    )
    .all(from.toISOString(), now.toISOString()) as Array<{
    id: number;
    agent_id: string;
    recipient_email: string;
    touch: string;
    subject_variant: string | null;
    template: string;
    thread_id: string | null;
    outbox_id: string | null;
    sent_at: string;
  }>;

  const agentStmt = db.prepare(`SELECT name, claimed_at FROM agents WHERE id = ?`);
  const claimStmt = db.prepare(
    `SELECT COUNT(*) AS n FROM agent_claims
      WHERE agent_id = ? AND COALESCE(source, '') <> 'test'
        AND datetime(created_at) >= datetime(?)`,
  );
  // Resend's verdict (dev-request 2026-11-26-innsyn-i-levering, point 4) via the
  // outbox row compose filed for this send. Defensive: both the link column and
  // the verdict table come from migrations.
  const deliveryStmt = prepareOrNull(
    db,
    `SELECT d.status AS status FROM crm_outbox o
       JOIN crm_message_delivery d ON d.crm_message_id = o.crm_message_id
      WHERE o.id = ?`,
  );
  const classify = makeOutreachReplyClassifier(db);

  const sends: RfbOutreachMeasurementRow[] = [];
  for (const l of ledger) {
    const sentAt = new Date(l.sent_at);
    if (!Number.isFinite(sentAt.getTime())) continue;
    const windowEnd = new Date(sentAt.getTime() + RFB_OUTREACH_MEASUREMENT_WINDOW_HOURS * 60 * 60 * 1000);
    const agent = agentStmt.get(l.agent_id) as { name: string | null; claimed_at: string | null } | undefined;
    const slug = agent?.name ? slugify(String(agent.name)) || null : null;
    const recipient = String(l.recipient_email || "").trim().toLowerCase();
    const { replied, fjern, unsubscribed } = classify(l.thread_id, recipient, l.sent_at);
    const delivery =
      l.outbox_id && deliveryStmt ? ((deliveryStmt.get(l.outbox_id) as { status: string } | undefined)?.status ?? null) : null;
    sends.push({
      agent_id: l.agent_id,
      slug,
      sent_at: l.sent_at,
      touch: l.touch,
      template: l.template,
      subject_variant: l.subject_variant ?? null,
      window_complete: windowEnd.getTime() <= now.getTime(),
      views_profile_72h: slug ? countHumanPageViews(db, `/produsent/${slug}`, sentAt, windowEnd) : null,
      // Not stored: see the header comment (path is kept without ?agent=).
      selger_opens_72h: null,
      code_requested: (claimStmt.get(l.agent_id, toSqliteUtc(sentAt)) as { n: number }).n > 0,
      claimed: !!agent?.claimed_at,
      replied,
      fjern,
      unsubscribed,
      delivery,
    });
  }

  const byTemplate: Record<string, RfbOutreachMeasurementTemplateSummary> = {};
  for (const t of Array.from(new Set(sends.map((s) => s.template))).sort()) {
    const rows = sends.filter((s) => s.template === t);
    byTemplate[t] = {
      sends: rows.length,
      replied: rows.filter((s) => s.replied).length,
      fjern: rows.filter((s) => s.fjern).length,
      unsubscribed: rows.filter((s) => s.unsubscribed).length,
      code_requested: rows.filter((s) => s.code_requested).length,
      claimed: rows.filter((s) => s.claimed).length,
      with_views_72h: rows.filter((s) => (s.views_profile_72h ?? 0) + (s.selger_opens_72h ?? 0) > 0).length,
    };
  }

  return {
    success: true,
    window_hours: RFB_OUTREACH_MEASUREMENT_WINDOW_HOURS,
    window: { from: from.toISOString(), to: now.toISOString(), days: opts.days },
    summary: { total_sends: sends.length, by_template: byTemplate },
    sends,
  };
}

const router = Router();

router.get("/", requireAdmin, (req: Request, res: Response) => {
  // rfb-only data: never exposed on a locked secondary host.
  if (isLockedSecondaryHost(req)) {
    res.json(emptyRfbOutreachMeasurement());
    return;
  }
  try {
    res.json(computeRfbOutreachMeasurement(getDb(), { days: parseRfbOutreachMeasurementDays(req.query.days) }));
  } catch (err) {
    console.error("[rfb-outreach-measurement] failed:", err);
    res.status(500).json({ error: "Internal error" });
  }
});

export default router;
