/**
 * The report from Rett fra Bonden's two new pages (A2A dev-request 2026-12-22-
 * rfb-nye-forsider-kjopere-og-produsenter, S5 part 3), behind
 * RFB_SIDEMAALING_ENABLED, off by default.
 *
 *  POST /api/kart/rfb/maaling   { page, picture, ready }, sent once per visit by src/kart3d/maaling.js
 *
 * The answer is empty and says nothing about whether the report was counted.
 * What is kept is a number per day (services/rfb-sidemaaling.ts). Reports from
 * robots and from ourselves are not counted. Off, both pages off, or another
 * site: 404, as if it did not exist. The general limit on /api applies.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { getDb } from "../database/init";
import { checkSameOriginWrite } from "../middleware/same-origin-write";
import { getVerticalFromHost, isOwnerRequest } from "../services/analytics-service";
import { isRfbKartEnabled, isRfbSidemaalingEnabled } from "../services/rfb-nye-forsider-flags";
import { readReport, recordReport } from "../services/rfb-sidemaaling";
import { clientClassForUA } from "../services/traffic-classifier";

export const RFB_SIDEMAALING_PATH = "/api/kart/rfb/maaling";

/** For the page's script: where to report, or null while nobody is to. */
export const sidemaalingAddress = (): string | null => (isRfbSidemaalingEnabled() ? RFB_SIDEMAALING_PATH : null);

export function rfbSidemaaling(req: Request, res: Response, next: NextFunction): void {
  if (!isRfbSidemaalingEnabled() || !isRfbKartEnabled() || getVerticalFromHost(req.hostname) !== "rfb") return next();
  res.setHeader("Cache-Control", "no-store");
  if (checkSameOriginWrite(req, RFB_SIDEMAALING_PATH).refused) { res.status(403).end(); return; }
  const report = readReport(req.body);
  if (!report) { res.status(400).end(); return; }
  const ua = req.get("user-agent") || "";
  if (clientClassForUA(ua) === "human" && !isOwnerRequest(req)) {
    try { recordReport(getDb(), report, ua); } catch (err) { console.error("[sidemaaling] not counted:", (err as Error).message); }
  }
  res.status(204).end();
}

const router = Router();
router.post(RFB_SIDEMAALING_PATH, rfbSidemaaling);
export default router;
