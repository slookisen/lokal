// ─── GET /admin/discovery/ready-candidates (dev-request 2026-11-29-discovery-oftere-og-kravgjennomgang, slice 2a) ──
//
// READ-ONLY. The discovery routine's work list: stored candidates (Bondens
// Marked pages and Hanen members without a profile, and — slice 2b, K9 —
// Brønnøysund food-NACE units harvested by the nightly job) that the nightly
// pre-screen (services/discovery-candidate-screen.ts, run from
// rfb-enrichment-nightly.ts) marked `klar` — no duplicate of an active
// profile (org.nr, website domain, e-mail, name+place), has a website — and
// that are still unmatched / not registered. A Brreg row's website is Brreg's
// own `hjemmeside` or the site the nightly website search found and checked
// (name AND place, or org.nr, on the page); a row not searched yet is never
// on this list.
// Order: Bondens marked, Hanen and Brreg units whose own text says they sell
// food directly; then other Brreg units; last the Brreg codes that almost never
// give a profile. Oldest first_seen first within each. Each row is re-screened live, so a candidate
// matched or registered since the last night never appears. At most limit +
// DISCOVERY_READY_STALE_MARGIN stored rows are re-screened per call (yielding
// to the event loop in batches), so a page can be shorter than `limit` when
// many stale rows lie ahead.
//
//   ?limit=N  default 50, hard cap 2000; anything not a positive integer → 50.
//
// Answer: { success, limit, remaining_klar, candidates: [{ source
// ("bondens_marked"|"hanen"|"brreg"), candidate_key (BM slug / Hanen row id /
// org.nr), name, place, website, website_source ("listing"|"brreg"|"search"),
// org_nr, kommunenummer, nace_code, direct_sales (the word that shows it, e.g.
// "gårdsbutikk"), activity (Brreg's registered activity) — all four last ones
// for Brreg rows, null otherwise — source_url, first_seen, screened_at }] }.
//
// Auth: X-Admin-Key (same requireAdmin as admin-bm-producer-harvest.ts).

import { Router, Request, Response } from "express";
import { getDb } from "../database/init";
import {
  DISCOVERY_READY_DEFAULT_LIMIT,
  DISCOVERY_READY_MAX_LIMIT,
  listDiscoveryReadyCandidates,
} from "../services/discovery-candidate-screen";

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

/** `?limit=` → 1..DISCOVERY_READY_MAX_LIMIT, default DISCOVERY_READY_DEFAULT_LIMIT. */
export function parseDiscoveryReadyLimit(raw: unknown): number {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return DISCOVERY_READY_DEFAULT_LIMIT;
  const n = parseInt(raw.trim(), 10);
  if (n <= 0) return DISCOVERY_READY_DEFAULT_LIMIT;
  return Math.min(n, DISCOVERY_READY_MAX_LIMIT);
}

router.get("/ready-candidates", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const raw = (req.query as Record<string, unknown> | undefined)?.limit;
  if (raw !== undefined && typeof raw !== "string") {
    res.status(400).json({ error: "query param 'limit' must be given once, as a plain value", param: "limit" });
    return;
  }
  const limit = parseDiscoveryReadyLimit(raw);
  try {
    const { remaining_klar, candidates } = await listDiscoveryReadyCandidates(getDb(), limit);
    res.json({ success: true, limit, remaining_klar, candidates });
  } catch (err: any) {
    res.status(500).json({ error: "ready-candidates failed", detail: err?.message || String(err) });
  }
});

export default router;
