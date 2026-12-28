/**
 * WebMCP trial, Opplevagent (A2A dev-request
 * 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene, S3 + S4).
 *
 *  GET /webmcp.js, /opplevagent-webmcp-sok.js
 *      The browser scripts (src/webmcp/): the shared module (the same file
 *      Rett fra Bonden serves) and this site's tool.
 *  GET /api/webmcp/opplevagent/sok?q=<the user's words>&limit=<1-10>&lang=<no|en>
 *      The JSON the experience search tool (src/webmcp/opplevagent-webmcp-sok.js)
 *      hands the assistant. Behind OPPLEVAGENT_WEBMCP_ENABLED: off, or on
 *      another site's host, the request falls through and is answered 404, as
 *      if the route did not exist.
 *
 * Mounted only on Opplevagent's host gate in src/index.ts (with
 * ENABLE_EXPERIENCES=1), before the experiences-seo router.
 *
 * Same search as the search page: runOpplevagentSokTextSearch()
 * (services/experience-store.ts) is the function GET /sok calls for its
 * free text, so the experiences and their order are the page's for the same
 * words; this route only cuts the list to `limit`. The page's separate
 * «Produsenter» section (gårdssalg drink producers) is not part of the tool
 * in this round.
 *
 * What it never does:
 *  - no e-mail address, phone number or street address in the answer (the
 *    user is on the site and can open the experience page);
 *  - no conversation, booking or visit request, and nothing sent to a
 *    provider: it only reads the published catalogue.
 * Each call is logged in analytics_queries with its own channel, `webmcp`,
 * and the site's vertical_id ('experiences', S4), so it is counted apart from
 * the search page, the API and the MCP server.
 */
import { Router, Request, Response, NextFunction } from "express";
import { analyticsService, getVerticalFromHost } from "../services/analytics-service";
import { runOpplevagentSokTextSearch } from "../services/experience-store";
import {
  isOpplevagentWebMcpEnabled, webMcpScript, WEBMCP_MODULE_SRC, OPPLEVAGENT_WEBMCP_TOOL_SRC, type WebMcpScriptName,
} from "../services/webmcp-flags";
import { capFreeText } from "../utils/free-text";
import { generalLimiter } from "../middleware/security";
import { cardDisplayTitle, catLabel, placeOf } from "./experiences-seo";

export const OPPLEVAGENT_WEBMCP_SEARCH_PATH = "/api/webmcp/opplevagent/sok";
/** Most experiences one call returns (the tool's `limit` maximum). */
export const OPPLEVAGENT_WEBMCP_MAX_LIMIT = 10;

/** The paths this router answers (src/index.ts sends them here on Opplevagent's host). */
export const OPPLEVAGENT_WEBMCP_PATHS: readonly string[] = [OPPLEVAGENT_WEBMCP_SEARCH_PATH, WEBMCP_MODULE_SRC, OPPLEVAGENT_WEBMCP_TOOL_SRC];

export interface WebMcpExperience {
  /** The name the search page's card shows (Norwegian title on /, the original title for lang=en). */
  name: string;
  /** Municipality and county, as on the card; null when the experience has neither. */
  place: string | null;
  /** The category label the card shows (e.g. «Natur & friluft»). */
  category: string;
  /** Price from, in NOK, when the experience lists one (as on the card); otherwise absent. */
  price_from?: number;
  /** What the price is for, when known: per_adult (the adult price), per_person or per_group. */
  price_unit?: string | null;
  /** «NOK» whenever price_from is given. */
  currency?: "NOK";
  /** The experience page on this site, as a same-origin path (the tool makes it a full URL on the page's own origin). */
  experience_path: string;
}

export interface WebMcpExperienceAnswer {
  query: string;
  count: number;
  experiences: WebMcpExperience[];
  /** Why the list is empty, or what to tell the user about it. */
  note?: string;
}

/** `limit` read as the tool documents it: 1-10, default 10; anything else is 10. */
export function resolveOpplevagentWebMcpLimit(raw: unknown): number {
  const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? parseInt(raw.trim(), 10) : NaN;
  if (!Number.isFinite(n) || n < 1) return OPPLEVAGENT_WEBMCP_MAX_LIMIT;
  return Math.min(n, OPPLEVAGENT_WEBMCP_MAX_LIMIT);
}

const PER_ADULT_NOTE =
  "price_unit per_adult means price_from is the adult price, not the lowest price for all ages. Booking and payment are with the provider, on the experience page.";

function isOpplevagentHost(req: Request): boolean {
  return getVerticalFromHost(req.hostname) === "experiences";
}

export async function opplevagentWebMcpSearch(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!isOpplevagentWebMcpEnabled()) return next();
  if (!isOpplevagentHost(req)) return next();
  const started = Date.now();
  res.setHeader("Cache-Control", "no-store");

  const q = capFreeText(typeof req.query.q === "string" ? req.query.q : "").trim();
  if (!q) {
    res.status(400).json({
      error: "query_missing",
      message: "Give `query`: the kind of experience, a place in Norway, or both, in the user's own words (for example «hvalsafari Tromsø» or «kayak near Bergen»).",
    });
    return;
  }
  const limit = resolveOpplevagentWebMcpLimit(req.query.limit);
  const lang = req.query.lang === "en" ? "en" : "no";

  try {
    const { rows } = runOpplevagentSokTextSearch(q);
    const experiences: WebMcpExperience[] = rows.slice(0, limit).map((row) => {
      const place = placeOf(row);
      const out: WebMcpExperience = {
        name: cardDisplayTitle(row, lang),
        place: place || null,
        category: catLabel(row.category),
        experience_path: `/opplevelse/${encodeURIComponent(row.slug)}`,
      };
      // As the card: a price is shown only when there is one (price_from > 0).
      if (row.price_from) {
        out.price_from = row.price_from;
        out.price_unit = row.price_unit ?? null;
        out.currency = "NOK";
      }
      return out;
    });

    let note: string | undefined;
    if (!experiences.length) {
      note = `No experiences found for «${q}». Try another word, a kind of activity (for example «hvalsafari», «kajakk» or «food tour»), or a place in Norway.`;
    } else if (experiences.some((e) => e.price_unit === "per_adult")) {
      note = PER_ADULT_NOTE;
    }

    analyticsService.logWebMcpSearch(req, Date.now() - started, { query: q, resultCount: rows.length });
    const answer: WebMcpExperienceAnswer = { query: q, count: experiences.length, experiences, ...(note ? { note } : {}) };
    res.json(answer);
  } catch (err) {
    console.error("[webmcp] opplevagent search failed:", err);
    res.status(500).json({ error: "search_failed", message: "The search failed on the server. Try again in a moment, or use the search box on the page." });
  }
}

/**
 * GET /webmcp.js and /opplevagent-webmcp-sok.js on Opplevagent while the
 * switch is on (same origin, so the page's script-src 'self' lets them run);
 * off, or another site's host, the request falls through to 404.
 */
function serveScript(fileName: WebMcpScriptName) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isOpplevagentWebMcpEnabled() || !isOpplevagentHost(req)) return next();
    let body: string;
    try {
      body = webMcpScript(fileName);
    } catch (err) {
      console.error(`[webmcp] could not read ${fileName}:`, err);
      return next();
    }
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(body);
  };
}

const router = Router();
// generalLimiter on the route itself: Opplevagent's host gate in src/index.ts answers
// this path before `app.use("/api", generalLimiter)`, so without it /sok-equivalent
// searches here would be unlimited (review B1). Same limiter as Opplevagent's /sok.
router.get(OPPLEVAGENT_WEBMCP_SEARCH_PATH, generalLimiter, opplevagentWebMcpSearch);
router.get(WEBMCP_MODULE_SRC, serveScript("webmcp.js"));
router.get(OPPLEVAGENT_WEBMCP_TOOL_SRC, serveScript("opplevagent-webmcp-sok.js"));
export default router;
