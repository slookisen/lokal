// ─── Admin: Search Console per query and page (read-only) ───────────────────
//
// GET /admin/analytics/search-insights
//   ?view=summary                  every domain: sums per position and page group (default)
//   ?view=queries|pages|ai         stored rows, most seen first (`ai`: Google's AI answers)
//   ?view=opportunities            position 4-20, with estimated extra clicks
//   ?view=gaps                     queries where our best page is past the first ten
//   ?view=producers                rfb profiles that are seen but lack something
//   ?view=indexing                 the weekly sample of addresses checked for indexing
//   &domain=rettfrabonden.com      required for every view but summary
//   &week=YYYY-MM-DD               Monday of a stored week (default: the newest)
//   &limit=1..2000 (100)  &minImpressions=0.. (10)
//
// A2A dev-request 2026-12-24-sokeinnsikt-per-sok-og-side. Reads what
// services/search-insights.ts stored; no network. Read by the discovery and
// enrichment jobs in A2A. Mounted before /admin/analytics with adminLimiter;
// auth as the other analytics routes: X-Admin-Key against ADMIN_KEY (falling
// back to ANALYTICS_ADMIN_KEY), 503 when neither is set, 401 on a wrong key.

import { Router, Request, Response } from "express";
import { SEARCH_CONSOLE_DOMAINS } from "../config/search-consoles";
import { getDb } from "../database/init";
import { marketplaceRegistry } from "../services/marketplace-registry";
import {
  SEARCH_INSIGHT_VIEWS,
  gapsView,
  indexingView,
  insightRowsView,
  opportunitiesView,
  producersView,
  searchInsightsSummary,
  type InsightQuery,
  type ProducerProfile,
  type SearchInsightView,
} from "../services/search-insights";
import { isDay, weekStartOf } from "../services/traffic-history-compute";

const router = Router();

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) {
    res.status(503).json({ error: "Analytics not configured: ANALYTICS_ADMIN_KEY not set" });
    return false;
  }
  if (req.headers["x-admin-key"] !== expected) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

/** A profile text shorter than this says little more than name and place. */
const THIN_ABOUT_CHARS = 80;

function listLength(json: unknown): number {
  try {
    const v = JSON.parse(String(json ?? "[]"));
    return Array.isArray(v) ? v.length : 0;
  } catch {
    return 0;
  }
}

/** What the public profile behind a slug lacks, from the fields the enrichment job fills in. */
export function producerProfileBySlug(slug: string): ProducerProfile | null {
  const agent = marketplaceRegistry.getAgentBySlugIncludingUmbrellas(slug);
  if (!agent) return null;
  const k = getDb()
    .prepare("SELECT about, address, website, phone, email, opening_hours, products, images, last_enriched_at FROM agent_knowledge WHERE agent_id = ?")
    .get(agent.id) as Record<string, string | null> | undefined;
  const has = (v: string | null | undefined) => (v ?? "").trim() !== "";
  const missing: string[] = [];
  if ((k?.about ?? "").trim().length < THIN_ABOUT_CHARS) missing.push("about");
  if (!has(k?.address)) missing.push("address");
  if (!has(k?.website)) missing.push("website");
  if (!has(k?.phone) && !has(k?.email)) missing.push("contact");
  if (listLength(k?.opening_hours) === 0) missing.push("opening_hours");
  if (listLength(k?.products) === 0) missing.push("products");
  if (listLength(k?.images) === 0) missing.push("images");
  return { id: agent.id, name: agent.name, city: agent.location?.city ?? null, missing, lastEnrichedAt: k?.last_enriched_at ?? null };
}

function intParam(raw: unknown, fallback: number, min: number, max: number): number | null {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}

router.get("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const view = (req.query.view ?? "summary") as SearchInsightView;
  if (!SEARCH_INSIGHT_VIEWS.includes(view)) {
    res.status(400).json({ error: `view must be one of ${SEARCH_INSIGHT_VIEWS.join(", ")}` });
    return;
  }
  const domains = SEARCH_CONSOLE_DOMAINS.map((d) => d.domain);
  const domain = req.query.domain;
  if (view !== "summary" && (typeof domain !== "string" || !domains.includes(domain))) {
    res.status(400).json({ error: `domain must be one of ${domains.join(", ")}` });
    return;
  }
  const week = req.query.week;
  if (week !== undefined && (typeof week !== "string" || !isDay(week))) {
    res.status(400).json({ error: "week must be a date YYYY-MM-DD (any day of the week; its Monday is used)" });
    return;
  }
  const limit = intParam(req.query.limit, 100, 1, 2000);
  const minImpressions = intParam(req.query.minImpressions, 10, 0, 1_000_000_000);
  if (limit === null || minImpressions === null) {
    res.status(400).json({ error: "limit must be 1-2000 and minImpressions a whole number from 0" });
    return;
  }
  try {
    const db = getDb();
    if (view === "summary") {
      res.json(searchInsightsSummary(db));
      return;
    }
    const q: InsightQuery = { domain: domain as string, week: week ? weekStartOf(week as string) : undefined, limit, minImpressions };
    switch (view) {
      case "queries": res.json(insightRowsView(db, "query", q)); return;
      case "pages": res.json(insightRowsView(db, "page", q)); return;
      case "ai": res.json(insightRowsView(db, "ai_page", q)); return;
      case "opportunities": res.json(opportunitiesView(db, q)); return;
      case "gaps": res.json(gapsView(db, q)); return;
      case "producers": res.json(producersView(db, q, producerProfileBySlug)); return;
      case "indexing": res.json(indexingView(db, q)); return;
    }
  } catch (err: any) {
    console.error("[search-insights] admin view failed:", err?.name ?? "Error");
    res.status(500).json({ error: "search insights view failed" });
  }
});

export default router;
