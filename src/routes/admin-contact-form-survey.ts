// ─── Admin: contact-form survey (kartlegging, tørrkjøring) ──────────────────
//
// dev-request 2026-10-03-rfb-kontaktskjema-henvendelser, slice 2 (endring 1,
// AC2). Mapping only — nothing is submitted (services/contact-form-survey.ts).
//
//   POST /admin/contact-form-survey            body {limit?≤100, agentIds?, recheck?}
//        → 202 {run_id, status:'running', candidates_total, poll}
//        One run at a time (409). Without agentIds the run takes the next
//        `limit` producers of the pool that have no result yet (recheck:true
//        takes them again).
//   GET  /admin/contact-form-survey            → the survey so far: newest result per
//        producer, summary (the AC2 count), pool size, recent runs (?rows=1 adds the rows)
//   GET  /admin/contact-form-survey/runs/:id   → one run: summary + per-producer rows
//
// Switch RFB_CONTACT_FORM_SURVEY_ENABLED (default off → 404, as if the route
// did not exist, before the key check) and the X-Admin-Key check every admin
// route uses. No answer contains an e-mail address.

import { Router, Request, Response } from "express";
import {
  activeSurveyRunId,
  CONTACT_FORM_SURVEY_MAX_LIMIT,
  contactFormSurveyEnabled,
  getSurveyOverview,
  getSurveyRun,
  startContactFormSurvey,
} from "../services/contact-form-survey";

const router = Router();

function getAdminKey(): string {
  return process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = getAdminKey();
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  const provided = (req.headers["x-admin-key"] as string) || "";
  if (provided !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return false;
  }
  return true;
}

function requireSwitch(res: Response): boolean {
  if (contactFormSurveyEnabled()) return true;
  res.status(404).json({ error: "Not found" });
  return false;
}

router.post("/", (req: Request, res: Response) => {
  if (!requireSwitch(res) || !requireAdmin(req, res)) return;
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;

  let agentIds: string[] | undefined;
  if (body.agentIds !== undefined) {
    if (
      !Array.isArray(body.agentIds) ||
      body.agentIds.length > CONTACT_FORM_SURVEY_MAX_LIMIT ||
      body.agentIds.some((x) => typeof x !== "string" || !x.trim())
    ) {
      return res.status(400).json({ error: `agentIds må være en liste med høyst ${CONTACT_FORM_SURVEY_MAX_LIMIT} tekst-id-er` });
    }
    agentIds = (body.agentIds as string[]).map((x) => x.trim());
  }
  if (body.limit !== undefined && (typeof body.limit !== "number" || !Number.isFinite(body.limit) || body.limit < 1)) {
    return res.status(400).json({ error: "limit må være et positivt tall" });
  }
  if (body.recheck !== undefined && typeof body.recheck !== "boolean") {
    return res.status(400).json({ error: "recheck må være true eller false" });
  }

  const active = activeSurveyRunId();
  if (active) return res.status(409).json({ error: "En kartlegging pågår allerede", run_id: active });

  const started = startContactFormSurvey({
    agentIds,
    limit: body.limit as number | undefined,
    recheck: body.recheck === true,
  });
  return res.status(202).json({
    run_id: started.run_id,
    status: "running",
    candidates_total: started.candidates_total,
    poll: `/admin/contact-form-survey/runs/${started.run_id}`,
  });
});

router.get("/", (req: Request, res: Response) => {
  if (!requireSwitch(res) || !requireAdmin(req, res)) return;
  return res.json(getSurveyOverview({ includeRows: String(req.query?.rows ?? "0") === "1" }));
});

router.get("/runs/:id", (req: Request, res: Response) => {
  if (!requireSwitch(res) || !requireAdmin(req, res)) return;
  const run = getSurveyRun(String(req.params.id));
  if (!run) return res.status(404).json({ error: "Fant ikke kjøringen" });
  return res.json(run);
});

export default router;
