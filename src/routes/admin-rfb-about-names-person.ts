// ─── Admin: RFB stock count of stored «om oss» texts that name a person ─────
//
// A2A dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn,
// spec point 5 (AK4). Admin surface of services/rfb-stock-about-names-person.ts,
// mounted at /admin/rfb-about-names-person in src/index.ts:
//
//   GET  /     — the last stored count: profiles, with_about, names_person,
//                clean, empty and by_source {source: {names_person, clean}}.
//                Read-only.
//   POST /run  — recomputes the count now (synchronous, no LLM, no network)
//                and answers with the same shape. Writes only
//                rfb_stock_about_names_person — no profile is changed.
//
// Same X-Admin-Key check (403) as admin-rfb-stock-field-check.ts.

import { Router, Request, Response, NextFunction } from "express";
import { getDb } from "../database/init";
import { countStoredAboutNamesPerson, summarizeAboutNamesPerson } from "../services/rfb-stock-about-names-person";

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

export const rfbAboutNamesPersonRouter = Router();

rfbAboutNamesPersonRouter.get("/", requireAdmin, (_req: Request, res: Response) => {
  try {
    res.json(summarizeAboutNamesPerson(getDb()));
  } catch (err) {
    console.error("[rfb-about-names-person] summary failed:", err);
    res.status(500).json({ error: "Internal error" });
  }
});

rfbAboutNamesPersonRouter.post("/run", requireAdmin, (_req: Request, res: Response) => {
  try {
    res.json(countStoredAboutNamesPerson(getDb()));
  } catch (err) {
    console.error("[rfb-about-names-person] run failed:", err);
    res.status(500).json({ error: "Internal error" });
  }
});
