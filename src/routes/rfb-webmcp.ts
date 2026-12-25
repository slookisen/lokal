/**
 * WebMCP trial, Rett fra Bonden (A2A dev-request
 * 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene, S2 + S4).
 *
 *  GET /webmcp.js, /rfb-webmcp-sok.js
 *      The browser scripts (src/webmcp/): the shared module and this site's tool.
 *  GET /api/webmcp/rfb/sok?q=<the user's words>&limit=<1-10>&lang=<no|en>
 *      The JSON the producer search tool (src/public/rfb-webmcp-sok.js) hands
 *      the assistant. Behind RFB_WEBMCP_ENABLED: off, or on another site's
 *      host, the request falls through and is answered 404, as if the route
 *      did not exist.
 *
 * Same search as the search page: runSokSearch() (services/rfb-sok-search.ts)
 * is the function GET /sok calls, so the producers and their order are the
 * page's for the same words; this route only cuts the list to `limit`. Each
 * producer is labelled by the same rule lokal_search uses to tell a listed
 * product from a broad category match (searchMatchWords / searchMatchKind in
 * routes/mcp.ts).
 *
 * What it never does:
 *  - no e-mail address, phone number or street address in the answer (the
 *    user is on the site and can open the profile);
 *  - no conversation with a producer (unlike /sok, which stores the visitor's
 *    search as one with the top match): nothing on /samtaler, nothing sent to
 *    a producer — the same rule as lokal_search (routes/mcp.ts, «dev-request
 *    2026-07-25 fix 0g(ii)»).
 * Each call is logged in analytics_queries with its own channel, `webmcp`,
 * and the site's vertical_id (S4), so it is counted apart from the search
 * page, the API and the MCP plugins.
 */
import { Router, Request, Response, NextFunction } from "express";
import { analyticsService, getVerticalFromHost } from "../services/analytics-service";
import { buildRequestMeta } from "../services/conversation-service";
import { searchTrafficClass } from "../services/search-tracking";
import { runSokSearch } from "../services/rfb-sok-search";
import { marketDayText } from "../services/rfb-market-search";
import { withoutOwnerHidden } from "../services/agent-visibility";
import { outsideNorwayText, noProductMatchText } from "../services/rfb-search-reading";
import { isRfbWebMcpEnabled, webMcpScript, WEBMCP_MODULE_SRC, RFB_WEBMCP_TOOL_SRC } from "../services/webmcp-flags";
import { containsEmailAddress } from "../services/email-text-redact";
import { publicFieldChoicesForMany } from "../owner-features/enforce";
import { parseProductPrice } from "../services/knowledge-service";
import { capFreeText } from "../utils/free-text";
import { resolveSearchRadiusKm } from "../utils/geo-query";
import { slugify } from "../utils/slug";
import { localizedPath } from "../i18n/t";
import {
  getAgentKnowledgeSummary, searchMatchWords, searchMatchKind,
  isCategoryLabelProduct, isListedMatch, productsWithMatchesShown,
} from "./mcp";

export const RFB_WEBMCP_SEARCH_PATH = "/api/webmcp/rfb/sok";
/** Most producers one call returns (the tool's `limit` maximum). */
export const RFB_WEBMCP_MAX_LIMIT = 10;
/** Most product names shown per producer (as lokal_search's «🛒 …» line). */
const MAX_PRODUCTS = 5;

export interface WebMcpProducer {
  name: string;
  place: string | null;
  /** Listed products from the profile (no category labels, no prices); the products that matched first. */
  products: string[];
  /** The producer's categories (e.g. "honey", "vegetables"). */
  categories: string[];
  /**
   * True when the producer is in the list only for its broad category: its
   * listed products do not name what was asked for (lokal_search's
   * «Kategoritreff / category-only»). The user should ask the producer.
   */
  category_match_only: boolean;
  /** The profile on this site, as a same-origin path (the tool makes it a full URL on the page's own origin). */
  profile_path: string;
}

export interface WebMcpMarket {
  name: string;
  place: string | null;
  /** «2027-01-16 10:00–15:00, Birkelunden»; null when no date is registered. */
  next_market_day: string | null;
  profile_path: string;
}

export interface WebMcpSearchAnswer {
  query: string;
  count: number;
  producers: WebMcpProducer[];
  /** Only when the text asks for a market by name («bondens marked oslo»). */
  markets?: WebMcpMarket[];
  /** Why the list is empty, or what to tell the user about it. */
  note?: string;
}

/** A phone number written into a product name (8 digits, optionally +47 / 0047). */
const PHONE_IN_TEXT = /(?:\+|00)?(?:47[\s.-]?)?(?:\d[\s.-]?){7}\d/;

function productNameOf(p: unknown): string {
  const name = p && typeof p === "object" ? (p as { name?: unknown }).name : undefined;
  return typeof name === "string" ? name.trim() : "";
}

/** A product name safe to show: no e-mail address and no phone number in it. */
export function showableProductName(p: unknown): string {
  const raw = productNameOf(p);
  if (!raw) return "";
  const { cleanName } = parseProductPrice(p as any);
  const name = String(cleanName || raw).trim();
  if (!name || containsEmailAddress(name) || PHONE_IN_TEXT.test(name)) return "";
  return name;
}

/** `limit` read as the tool documents it: 1-10, default 10; anything else is 10. */
export function resolveWebMcpLimit(raw: unknown): number {
  const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? parseInt(raw.trim(), 10) : NaN;
  if (!Number.isFinite(n) || n < 1) return RFB_WEBMCP_MAX_LIMIT;
  return Math.min(n, RFB_WEBMCP_MAX_LIMIT);
}

const CATEGORY_NOTE =
  "Producers with category_match_only=true are listed for their broad category; their listed products do not name what was asked for, so the user should ask the producer whether they sell it.";

export async function rfbWebMcpSearch(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!isRfbWebMcpEnabled()) return next();
  if (getVerticalFromHost(req.hostname) !== "rfb") return next();
  const started = Date.now();
  res.setHeader("Cache-Control", "no-store");

  const q = capFreeText(typeof req.query.q === "string" ? req.query.q : "").trim();
  if (!q) {
    res.status(400).json({
      error: "query_missing",
      message: "Give `query`: what the user is looking for, a place, or both, in their own words (for example «honning Trondheim» or «lamb near Voss»).",
    });
    return;
  }
  const limit = resolveWebMcpLimit(req.query.limit);
  const lang = req.query.lang === "en" ? "en" : "no";

  try {
    // As on /sok: our own traffic, probes and spam raise no discovery counter.
    const trackDiscovery = searchTrafficClass({ meta: buildRequestMeta(req), text: q }) === "external";
    // /sok's search with no position, no «hele Norge» and the page's default radius.
    const sok = await runSokSearch({ q, coords: null, radiusKm: resolveSearchRadiusKm(undefined), heleNorge: false, trackDiscovery });
    const shown = sok.results.slice(0, limit);
    // As in lokal_search: a market whose owner keeps it from assistants is left out.
    const shownMarkets = withoutOwnerHidden(sok.markets, "ai_assistants");

    // lokal_search's labelling (routes/mcp.ts): a specific name search shows no labels.
    const isSpecificQuery = sok.results.length <= 3 && !!sok.nameQuery;
    const { productTerms, labelWords } = searchMatchWords({
      q, parsed: sok.parsed as any, discoverMeta: sok.lastMeta, isSpecificQuery, unmatched: !!sok.unmatchedTerms?.length,
    });
    const choices = publicFieldChoicesForMany(shown.map((r: any) => r.agent.id));
    const producers: WebMcpProducer[] = shown.map((r: any) => {
      const agent = r.agent;
      const summary = getAgentKnowledgeSummary("webmcp_sok", agent.id, choices.get(agent.id));
      const matchedNames = sok.lastMeta.productMatches?.get(agent.id) ?? [];
      const kind = isSpecificQuery
        ? { documented: false, categoryOnly: false }
        : searchMatchKind({ matchedNames, products: summary.products, productTerms, labelWords, matchReasons: r.matchReasons ?? [] });
      let products: readonly unknown[] = summary.products ?? [];
      if (kind.documented && products.length) {
        const names = new Set(matchedNames.map((n: string) => n.trim().toLowerCase()));
        products = productsWithMatchesShown(products, (p) => isListedMatch(p, names, labelWords));
      }
      const productNames: string[] = [];
      for (const p of products) {
        if (productNames.length >= MAX_PRODUCTS) break;
        if (isCategoryLabelProduct(p)) continue;
        const n = showableProductName(p);
        if (n && !productNames.includes(n)) productNames.push(n);
      }
      return {
        name: String(agent.name),
        place: agent.location?.city || agent.city || null,
        products: productNames,
        categories: Array.isArray(agent.categories) ? agent.categories.slice(0, 5) : [],
        category_match_only: !!kind.categoryOnly,
        profile_path: localizedPath(`/produsent/${slugify(agent.name)}`, lang),
      };
    });

    let note: string | undefined;
    if (sok.outsideNorway) note = outsideNorwayText(sok.outsideNorway, "en");
    else if (sok.unmatchedTerms?.length) note = noProductMatchText(sok.unmatchedTerms, "en");
    else if (shownMarkets.length) note = "`markets` are the markets asked for, where local producers sell. A next_market_day of null means that no date is registered here now.";
    else if (!producers.length) note = `No producers found for «${q}». Try another word, a category (for example «honey» or «vegetables»), a producer name, or a place in Norway.`;
    else if (producers.some((p) => p.category_match_only)) note = CATEGORY_NOTE;

    analyticsService.logWebMcpSearch(req, Date.now() - started, { query: q, resultCount: sok.results.length + shownMarkets.length });
    const markets: WebMcpMarket[] = shownMarkets.map((m) => ({
      name: m.name, place: m.city || null, next_market_day: marketDayText(m.next) || null, profile_path: localizedPath(`/produsent/${m.slug}`, lang),
    }));
    const answer: WebMcpSearchAnswer = { query: q, count: producers.length, producers, ...(markets.length ? { markets } : {}), ...(note ? { note } : {}) };
    res.json(answer);
  } catch (err) {
    console.error("[webmcp] rfb search failed:", err);
    res.status(500).json({ error: "search_failed", message: "The search failed on the server. Try again in a moment, or use the search box on the page." });
  }
}

/**
 * GET /webmcp.js and /rfb-webmcp-sok.js on Rett fra Bonden while the switch is
 * on (same origin, so the one CSP's script-src 'self' lets them run); off, or
 * another site's host, the request falls through to 404.
 */
function serveScript(fileName: "webmcp.js" | "rfb-webmcp-sok.js") {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isRfbWebMcpEnabled() || getVerticalFromHost(req.hostname) !== "rfb") return next();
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
router.get(RFB_WEBMCP_SEARCH_PATH, rfbWebMcpSearch);
router.get(WEBMCP_MODULE_SRC, serveScript("webmcp.js"));
router.get(RFB_WEBMCP_TOOL_SRC, serveScript("rfb-webmcp-sok.js"));
export default router;
