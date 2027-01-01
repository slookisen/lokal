// ─── Admin: Search Console per query and page (read-only) ───────────────────
//
// GET /admin/analytics/search-insights
//   ?view=summary                  every domain: sums per position and page group (default)
//   ?view=queries|pages|ai         stored rows, most seen first (`ai`: Google's AI answers)
//   ?view=opportunities            position 4-20, with estimated extra clicks
//   ?view=gaps                     queries where we are past the first ten
//   ?view=producers                rfb profiles that are seen but lack something, or have something
//                                  visibly wrong; &minImpressions=0 for the ones nobody sees yet too
//   ?view=owners                   each rfb producer with an owner: shown and clicked in Google, and
//                                  shown in Google's AI answers, over three whole months;
//                                  &month=YYYY-MM is the last of them (default: the newest stored)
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
import { ownerProfileFieldBlank } from "../owner-features/blank-field";
import { customerRuleSql } from "../services/customer-rule";
import { marketplaceRegistry } from "../services/marketplace-registry";
import { ownerReportMissingFields } from "../services/owner-monthly-report";
import { isProfileGoogleMonth, ownersGoogleView } from "../services/profile-google-numbers";
import { profileFaults } from "../services/rfb-profile-faults";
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
import { slugify } from "../utils/slug";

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

/**
 * What public profiles lack, from the fields the enrichment job fills in, and what is visibly wrong
 * with them (rfb-profile-faults.ts). By slug: null when the slug is no public profile. Opening hours and products by the owner portal's own rule
 * (ownerReportMissingFields): what an owner has written in any form is not missing.
 */
export function producerProfiles(): { bySlug: (slug: string) => ProducerProfile | null; all: () => ProducerProfile[] } {
  const db = getDb();
  const active = marketplaceRegistry.getActiveAgents();
  const listed = new Set(active.map((a) => a.id));
  const read = db.prepare(
    `SELECT ${customerRuleSql("a")} AS owned, a.city, a.description, k.about, k.address, k.postal_code, k.website, k.phone, k.email, k.products, k.images, k.last_enriched_at, k.homepage_unreachable_since
       FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.id = ?`,
  );
  const profile = (agent: { id: string; name: string }): ProducerProfile | null => {
    const k = read.get(agent.id) as Record<string, string | null> | undefined;
    if (!k) return null; // deleted while the list of active profiles was still cached
    const has = (v: string | null) => (v ?? "").trim() !== "";
    const owners = ownerReportMissingFields(db, agent.id);
    const missing: string[] = [];
    if ((k.about ?? "").trim().length < THIN_ABOUT_CHARS) missing.push("about");
    if (!has(k.address)) missing.push("address");
    if (!has(k.website)) missing.push("website");
    if (!has(k.phone) && !has(k.email)) missing.push("contact");
    if (owners.includes("opening_hours")) missing.push("opening_hours");
    if (owners.includes("products")) missing.push("products");
    if (ownerProfileFieldBlank(k.images)) missing.push("images");
    return {
      id: agent.id, name: agent.name, slug: slugify(agent.name), city: k.city, missing,
      faults: profileFaults({ city: k.city, about: k.about, description: k.description, address: k.address, postal_code: k.postal_code, website: k.website, products: k.products }),
      lastEnrichedAt: k.last_enriched_at, siteDownSince: k.homepage_unreachable_since, claimed: Number(k.owned) === 1,
    };
  };
  return {
    bySlug: (slug) => {
      const agent = marketplaceRegistry.getAgentBySlugIncludingUmbrellas(slug) ?? marketplaceRegistry.resolveAgentSlugAlias(slug);
      return agent && listed.has(agent.id) ? profile(agent) : null;
    },
    all: () => active.map(profile).filter((p): p is ProducerProfile => p !== null),
  };
}

/** The producers the owner report is for, by the same rule as services/owner-monthly-report-job.ts: an owner, and a public profile. */
function producersWithOwner(): { id: string; name: string }[] {
  const owned = getDb()
    .prepare(`SELECT a.id AS id, a.name AS name FROM agents a WHERE COALESCE(a.vertical_id, 'rfb') = 'rfb' AND a.is_active = 1 AND ${customerRuleSql("a")} ORDER BY a.id`)
    .all() as { id: string; name: string }[];
  return owned.filter((o) => !marketplaceRegistry.isQuarantinedFromPublicView(o.id));
}

/** The profile an address leads to today, also from an earlier name. */
function agentIdOfSlug(slug: string): string | null {
  return (marketplaceRegistry.getAgentBySlugIncludingUmbrellas(slug) ?? marketplaceRegistry.resolveAgentSlugAlias(slug))?.id ?? null;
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
  const month = req.query.month;
  if (month !== undefined && (typeof month !== "string" || !isProfileGoogleMonth(month))) {
    res.status(400).json({ error: "month must be YYYY-MM (the last of the three months)" });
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
      case "producers": {
        const profiles = producerProfiles();
        res.json(producersView(db, q, profiles.bySlug, q.domain === "rettfrabonden.com" ? profiles.all : undefined));
        return;
      }
      case "owners": {
        if (q.domain !== "rettfrabonden.com") {
          res.status(400).json({ error: "view=owners is for rettfrabonden.com only" });
          return;
        }
        res.json(ownersGoogleView(db, { month: month as string | undefined, limit }, producersWithOwner(), agentIdOfSlug));
        return;
      }
      case "indexing": res.json(indexingView(db, q)); return;
    }
  } catch (err: any) {
    console.error("[search-insights] admin view failed:", err?.name ?? "Error");
    res.status(500).json({ error: "search insights view failed" });
  }
});

export default router;
