// ─── GET /admin/resend-webhook/summary ────────────────────────────────────
// dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, points 3,
// 4 and 7: what Resend has told us through POST /webhooks/resend, read from the
// resend_webhook_events ledger. Per UTC day, event type and outcome; the time
// of the latest event; transient bounces; email.delivered events not linked to
// a CRM message; how many events carried data.message_id. Read-only. Counts and
// timestamps only — no e-mail address, subject or body in the response.
//
//   ?days=N   window in whole UTC days incl. today, clamped to 1–90 (default 7)
//
// GET /admin/resend-webhook/expired — point 8: the addresses held out of the
// next outreach round because their mail expired undelivered («Message
// expired»), newest first: { ok, count, held: [{ email, first_expired_at,
// last_expired_at, expired_count, detail }] }. This list carries addresses by
// design (the owner asked to see them); it is admin-only like every route here.
//
// Auth: X-Admin-Key via admin-pool-blocker-explain's requireAdmin (same check
// as every admin route). Mounted under adminLimiter in index.ts.

import { Router, Request, Response } from "express";
import { requireAdmin } from "./admin-pool-blocker-explain";
import { clampSummaryDays, summarizeResendWebhookEvents } from "../services/resend-webhook-pulse";
import { listExpiredHolds } from "../services/expired-address-hold";

const router = Router();

router.get("/summary", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    res.json({ ok: true, ...summarizeResendWebhookEvents(clampSummaryDays(req.query.days)) });
  } catch (err: any) {
    console.error("[admin/resend-webhook] summary failed:", err?.message ?? err);
    res.status(500).json({ error: "summary failed" });
  }
});

router.get("/expired", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    res.json({ ok: true, ...listExpiredHolds() });
  } catch (err: any) {
    console.error("[admin/resend-webhook] expired list failed:", err?.message ?? err);
    res.status(500).json({ error: "expired list failed" });
  }
});

export default router;
