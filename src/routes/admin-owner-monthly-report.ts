// ─── /admin/owner-monthly-report ────────────────────────────────────────────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut (P3-3).
// Admin routes for the quarterly owner report send job
// (services/owner-monthly-report-job.ts). All need X-Admin-Key.
//
//   GET  /admin/owner-monthly-report/dry-run?month=YYYY-MM&format=json|md&agent=<id>
//        The dry run: who would get the report for the month, the numbers
//        each would see, and why everyone else is left out. Sends nothing and
//        writes nothing. Works with the send flag off. `agent` narrows it to
//        one producer. month = the last of three whole months; default: the
//        latest finished quarter (Oslo). `blocked: google_not_final` = a send
//        now would be stopped.
//   GET  /admin/owner-monthly-report/status?month=YYYY-MM
//        What a quarter's send-out led to: sent, failed, delivered,
//        unsubscribed, owners who logged in within seven days. Read only.
//   POST /admin/owner-monthly-report/run   {"apply": true, "month"?, "agent_ids"?: [..]}
//        A run outside the tick (for example a first send to one owner).
//        `apply: true` is required, and OWNER_MONTHLY_REPORT_SEND_ENABLED
//        must be on (409 otherwise). Without `apply` it answers 400 and
//        points to the dry run. A send takes a finished month only, and none
//        before OWNER_REPORT_FIRST_MONTH (400). Google's numbers not final →
//        200 with `blocked: google_not_final` and nothing sent.
//   POST /admin/owner-monthly-report/resubscribe   {"agent_id": "<id>"}
//        Takes an owner's unsubscribe back when they write in and ask for
//        the report again. One row in the owner's change log.
//
// Addresses appear in the admin answer only; nothing here logs them.

import { Router, Request, Response } from "express";
import { getDb } from "../database/init";
import { OWNER_REPORT_FIRST_MONTH, defaultReportMonth, osloMonthOf, parseReportMonth, undoOwnerReportUnsubscribe } from "../services/owner-monthly-report";
import {
  ownerReportMonthStatus,
  ownerReportRunMarkdown,
  runOwnerMonthlyReport,
  type OwnerReportSender,
} from "../services/owner-monthly-report-job";
import { OWNER_MONTHLY_REPORT_SEND_FLAG, isOwnerMonthlyReportSendEnabled } from "../services/owner-report-flag";

// Injectable seams (tests only).
let dbOverrideForTesting: ReturnType<typeof getDb> | null = null;
let senderOverrideForTesting: OwnerReportSender | null = null;
let clock: () => number = Date.now;
/** Test-only. Pass null to clear. */
export function __setOwnerMonthlyReportAdminForTesting(db: ReturnType<typeof getDb> | null, send: OwnerReportSender | null = null, now: (() => number) | null = null): void {
  dbOverrideForTesting = db;
  senderOverrideForTesting = send;
  clock = now ?? Date.now;
}
function resolveDb(): ReturnType<typeof getDb> {
  return dbOverrideForTesting ?? getDb();
}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  if (((req.headers["x-admin-key"] as string) || "") !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return false;
  }
  return true;
}

function monthFrom(raw: unknown, nowMs: number): string | null {
  const m = parseReportMonth(raw === undefined ? defaultReportMonth(nowMs) : raw, nowMs);
  return m ? m.month : null;
}

const router = Router();

router.get("/dry-run", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  const format = req.query.format === undefined ? "json" : String(req.query.format);
  if (format !== "json" && format !== "md") {
    res.status(400).json({ error: "invalid format", allowed: ["json", "md"] });
    return;
  }
  const nowMs = clock();
  const month = monthFrom(req.query.month, nowMs);
  if (!month) {
    res.status(400).json({ error: "invalid month", expected: "YYYY-MM, not in the future" });
    return;
  }
  const agent = typeof req.query.agent === "string" ? req.query.agent.trim() : "";
  if (agent.length > 200) {
    res.status(400).json({ error: "invalid agent id" });
    return;
  }
  try {
    const result = await runOwnerMonthlyReport({
      trigger: "admin", apply: false, month, db: resolveDb(), now: new Date(nowMs),
      ...(agent ? { agentIds: [agent] } : {}),
    });
    if (format === "md") {
      res.status(200).type("text/markdown; charset=utf-8").send(ownerReportRunMarkdown(result));
      return;
    }
    res.json(result);
  } catch (err) {
    console.error("[owner-report] dry run failed:", err instanceof Error ? err.message : "error");
    res.status(500).json({ error: "owner report dry run failed" });
  }
});

router.get("/status", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  const month = monthFrom(req.query.month, clock());
  if (!month) {
    res.status(400).json({ error: "invalid month", expected: "YYYY-MM, not in the future" });
    return;
  }
  try {
    res.json({ send_enabled: isOwnerMonthlyReportSendEnabled(), ...ownerReportMonthStatus(resolveDb(), month) });
  } catch (err) {
    console.error("[owner-report] status failed:", err instanceof Error ? err.message : "error");
    res.status(500).json({ error: "owner report status failed" });
  }
});

router.post("/run", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  res.setHeader("Cache-Control", "no-store");
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  if (body.apply !== true) {
    res.status(400).json({ error: "apply_required", message: "POST sends. For a run that sends nothing, use GET /admin/owner-monthly-report/dry-run." });
    return;
  }
  if (!isOwnerMonthlyReportSendEnabled()) {
    res.status(409).json({ error: "send_flag_off", flag: OWNER_MONTHLY_REPORT_SEND_FLAG });
    return;
  }
  const nowMs = clock();
  const month = monthFrom(body.month, nowMs);
  if (!month) {
    res.status(400).json({ error: "invalid month", expected: "YYYY-MM, not in the future" });
    return;
  }
  // A send uses up the quarter for the owner (one report per owner and month),
  // so it takes a finished month only. The dry run and the preview still
  // accept the current month.
  if (month >= osloMonthOf(nowMs)) {
    res.status(400).json({ error: "month_not_finished", message: "A send takes a finished month. Use the dry run for the current month." });
    return;
  }
  if (month < OWNER_REPORT_FIRST_MONTH) {
    res.status(400).json({ error: "before_first_report", first_month: OWNER_REPORT_FIRST_MONTH, message: "No report before the first one is ever sent. Use the dry run for earlier months." });
    return;
  }
  let agentIds: string[] | undefined;
  if (body.agent_ids !== undefined) {
    if (!Array.isArray(body.agent_ids) || body.agent_ids.length === 0 || body.agent_ids.length > 500
      || body.agent_ids.some((v) => typeof v !== "string" || v.length === 0 || v.length > 200)) {
      res.status(400).json({ error: "invalid agent_ids" });
      return;
    }
    agentIds = body.agent_ids as string[];
  }
  try {
    const result = await runOwnerMonthlyReport({
      trigger: "admin", apply: true, month, db: resolveDb(), now: new Date(nowMs),
      ...(agentIds ? { agentIds } : {}),
      ...(senderOverrideForTesting ? { send: senderOverrideForTesting } : {}),
    });
    res.json(result);
  } catch (err) {
    console.error("[owner-report] run failed:", err instanceof Error ? err.message : "error");
    res.status(500).json({ error: "owner report run failed" });
  }
});

// POST /admin/owner-monthly-report/resubscribe  { agent_id }
// The owner wrote in and asked for the report again. «Mine valg» cannot switch
// it back on while choosing how often is not built, so this takes the
// unsubscribe back (one row in the owner's change log). It removes an
// unsubscribe and nothing else, and works with the send flag on or off.
router.post("/resubscribe", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const agentId = typeof body.agent_id === "string" ? body.agent_id.trim() : "";
  if (!agentId || agentId.length > 200) {
    res.status(400).json({ error: "invalid agent_id" });
    return;
  }
  try {
    const result = undoOwnerReportUnsubscribe(resolveDb(), agentId, "admin: owner asked for the report again");
    if (result === "not_found") { res.status(404).json({ error: "agent not found" }); return; }
    if (result === "locked") { res.status(409).json({ error: "admin_locked" }); return; }
    res.json({ agent_id: agentId, resubscribed: result === "resubscribed", result });
  } catch (err) {
    console.error("[owner-report] resubscribe failed:", err instanceof Error ? err.message : "error");
    res.status(500).json({ error: "owner report resubscribe failed" });
  }
});

export default router;
