// ─── Admin: the RFB stock count of old «om oss» texts and phone numbers ─────
//
// A2A dev-request 2026-11-30-rfb-gammelt-lager-om-oss-og-telefon-repareres,
// points 1 and 3. Admin surfaces of services/rfb-stock-field-check.ts, mounted
// at /admin/rfb-stock-field-check in src/index.ts:
//
//   GET  /     — counts per field × outcome × mismatch kind (rfb_stock_field_
//                checks), how many candidates are counted and how many remain
//                (per selection reason). Read-only.
//   POST /run  — {apply?: boolean, limit?: number}. Absent/false = dry run:
//                the next items a run would take; nothing fetched or stored.
//                apply:true checks one batch now (same per-run caps as the
//                night tick: items, judge calls, runtime) and stores outcomes
//                in rfb_stock_field_checks only — no profile is written. The
//                call waits a short while; a batch still under way answers
//                202 and its report is in GET /last.
//   GET  /last — the last apply report this process produced (in memory).
//
// Same X-Admin-Key check (403) as admin-rfb-enrichment-nightly.ts.

import { Router, Request, Response, NextFunction } from "express";
import { getDb } from "../database/init";
import {
  isStockFieldCheckRunning,
  runStockFieldCheckBatch,
  summarizeStockFieldChecks,
  STOCK_ABOUT_SOURCE_CUTOFF,
  STOCK_FIELD_CHECK_MAX_ITEMS_PER_RUN,
  STOCK_FIELD_CHECK_MAX_JUDGE_CALLS_PER_RUN,
  STOCK_PHONE_SOURCE_CUTOFF,
  type StockFieldCheckReport,
} from "../services/rfb-stock-field-check";
import { summarizeRfbWritePauseExceptions } from "../services/rfb-write-pause-repair-exception";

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

const RUN_ROUTE_WAIT_MS_DEFAULT = 2_000;
let runRouteWaitMs = RUN_ROUTE_WAIT_MS_DEFAULT;
/** Test-only. Pass null to restore the default. */
export function __setStockFieldCheckRunRouteWaitMsForTesting(ms: number | null): void {
  runRouteWaitMs = ms ?? RUN_ROUTE_WAIT_MS_DEFAULT;
}

let lastApplyReport: StockFieldCheckReport | null = null;

export const rfbStockFieldCheckRouter = Router();

rfbStockFieldCheckRouter.get("/", requireAdmin, (_req: Request, res: Response) => {
  try {
    res.json({
      ...summarizeStockFieldChecks(getDb()),
      criteria: {
        about: `no source, undated source, or latest source before ${STOCK_ABOUT_SOURCE_CUTOFF}`,
        phone: `latest source before ${STOCK_PHONE_SOURCE_CUTOFF}, or google_places as the only source type`,
      },
      caps: {
        items_per_run: STOCK_FIELD_CHECK_MAX_ITEMS_PER_RUN,
        judge_calls_per_run: STOCK_FIELD_CHECK_MAX_JUDGE_CALLS_PER_RUN,
      },
      running: isStockFieldCheckRunning(),
      // B5: about repairs written as the one exception to a live RFB write pause. Read-only.
      write_pause_exceptions: summarizeRfbWritePauseExceptions(getDb()),
    });
  } catch (err) {
    console.error("[rfb-stock-field-check] summary failed:", err);
    res.status(500).json({ error: "Internal error" });
  }
});

rfbStockFieldCheckRouter.get("/last", requireAdmin, (_req: Request, res: Response) => {
  res.json({ report: lastApplyReport });
});

rfbStockFieldCheckRouter.post("/run", requireAdmin, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { apply?: unknown; limit?: unknown };
  const apply = body.apply === true;
  const limit = typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined;
  try {
    if (!apply) {
      res.json(await runStockFieldCheckBatch({ dryRun: true, limit }));
      return;
    }
    if (isStockFieldCheckRunning()) {
      res.status(409).json({ error: "already_running" });
      return;
    }
    const run = runStockFieldCheckBatch({ dryRun: false, limit }).then((r) => {
      lastApplyReport = r;
      return r;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([
      run,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), runRouteWaitMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (waited) {
      res.json(waited);
      return;
    }
    run.catch((err) => console.error("[rfb-stock-field-check] manual run failed:", err));
    res.status(202).json({
      started: true,
      apply: true,
      note: "Tellingen pågår. Rapporten kommer i GET /admin/rfb-stock-field-check/last.",
    });
  } catch (err) {
    console.error("[rfb-stock-field-check] run failed:", err);
    res.status(500).json({ error: "Internal error" });
  }
});
