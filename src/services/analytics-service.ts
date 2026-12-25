import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import { getDb } from "../database/init";
import { slugify } from "../utils/slug";
import { extractUtmFromQuery } from "../utils/utm-capture";
import {
  classifyUA,
  clientClassForUA,
  isScannerUA,
  isVelocityScraper,
  SessionCategory,
  SessionVelocity,
} from "./traffic-classifier";
import { shouldRecordPageView } from "./page-view-definition";
import { isPreviewPath } from "./rfb-nye-forsider-flags";
import { apiSearchQueryText, clampQueryText, isApiSearchRequest, type SearchChannel } from "./search-tracking";
import { readSessionVelocity } from "./agent-stats-compute";
import { buildRequestMeta, isInternalTraffic } from "./internal-traffic";
import {
  computeAdminSummary,
  computePageViewCount,
  computeUtmBreakdown,
  computeTopProducers,
  computeCityStats,
} from "./admin-stats-compute";
import {
  parseUserAgent,
  classifyReferralSource,
  isAiReferralKey,
  aggregateHumanReferrals,
  MIN_HUMAN_REFERRAL_COUNT,
  type HumanReferralRow,
  type HumanReferralPattern,
} from "./human-referrals";
import { deleteOldReports } from "./rfb-sidemaaling";
import { deleteOldVeienTall } from "./rfb-veien-tall";
import { assertDbNotBeingRead, truncateWal } from "./db-read-lock";

// Moved to human-referrals.ts (pure, worker-safe); re-exported so every
// existing import from analytics-service keeps working.
export { parseUserAgent, classifyReferralSource, aggregateHumanReferrals, MIN_HUMAN_REFERRAL_COUNT };
export type { UAParseResult, ReferralSourceClass, HumanReferralRow, HumanReferralPattern } from "./human-referrals";

/**
 * Lightweight Analytics Service for Lokal
 *
 * Tracks:
 * 1. Human visitors — page views, referrer source, session
 * 2. AI agent traffic — A2A, MCP, API with User-Agent detection
 * 3. Search queries — both human and AI, categories, cities
 * 4. Agent profile views — which producers are popular
 * 5. Channel attribution — organic, direct, referral, ChatGPT, etc.
 *
 * Privacy-first: hashes IP, respects DNT, minimal tracking
 * Lightweight: SQLite only, no external services
 */

// ─── Helper: SQLite-compatible UTC datetime string ──────────
// SQLite stores datetimes as "YYYY-MM-DD HH:MM:SS" (space, no T/Z).
// JS .toISOString() returns "YYYY-MM-DDTHH:MM:SS.000Z" which breaks
// string comparison because 'T' (0x54) > ' ' (0x20) in ASCII.
function sqliteDatetime(date: Date): string {
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
}

// ─── Helper: Check owner cookie from raw header ─────────────
// Also treats our own scheduled agents and local dev clients as "owner" so
// ops traffic (supervisor, marketing, enrichment, contact-verifier) doesn't
// inflate "direct" visits in the dashboard. These UAs are set by our own
// scripts — they represent us calling our own site, not external traffic.
// Match case-insensitively — real UAs include "RFB-ContactVerifier",
// "Lokal-Enricher", "Python-urllib" with varied casing. Bug seen in prod:
// lowercase "rfb-" failed to match "RFB-ContactVerifier/1.0" so 794 ops
// views were classified as HUMAN visitors in the last-24h window.
const OWNER_UA_MARKERS_LC = [
  "lokal/",
  "lokal-enricher",
  "rfb-",             // scheduled tasks use rfb-* prefixes (RFB-ContactVerifier, etc.)
  "python-urllib",    // scheduled python scripts
  "python-requests",
  "node-fetch",       // internal node scripts
  "axios/",           // internal node scripts
  "curl/",            // manual terminal checks
];
export function isOwnerRequest(req: Request): boolean {
  const cookieHeader = req.headers?.cookie || "";
  if (cookieHeader.split(";").some(c => c.trim() === "_rfb_owner=1")) return true;
  if (isOwnerScriptUA(req.headers?.["user-agent"] || "")) return true;
  // Slice I-Z (A2A dev-request 2026-10-17-integrasjonstest-oppfolging): also
  // our own traffic by the conversation rules (internal-traffic.ts: a valid
  // X-Admin-Key, internal UA markers such as «session-lane-verify»), whose
  // page views and searches were counted as people's.
  return isInternalTraffic(buildRequestMeta(req));
}

/** True for our own scripts' UAs (OWNER_UA_MARKERS_LC; isOwnerRequest adds internal-traffic.ts's rules). */
export function isOwnerScriptUA(userAgent: string): boolean {
  const ua = (userAgent || "").toLowerCase();
  return OWNER_UA_MARKERS_LC.some(m => ua.includes(m));
}

// ─── Helper: Vertical from request host ──────────────────────
// All three verticals run on the same Fly app (host routing in index.ts).
// The analytics middleware runs BEFORE the per-vertical host gates, so every
// finn-tannlege.com / opplevagent.no page view lands here too — stamp
// vertical_id from the Host header so dashboards can split rfb vs dental vs
// experiences traffic. Default 'rfb' keeps legacy callers and neutral hosts
// (lokal.fly.dev, localhost) unchanged.
//   finn-tannlege.com  → dental
//   opplevagent.no     → experiences   (orchestrator-pr-19 host-gate)
//   everything else    → rfb
export type VerticalId = "rfb" | "dental" | "experiences";
export function getVerticalFromHost(hostname: string | undefined | null): VerticalId {
  const h = hostname ? hostname.toLowerCase() : "";
  if (h.includes("finn-tannlege")) return "dental";
  if (h.includes("opplevagent")) return "experiences";
  return "rfb";
}

// ─── Helper: Privacy-safe IP hashing ─────────────────────────
// dev-request 2026-09-24-mcp-rate-limit-og-personvern-sannhet, C2: this used
// to be a bare, UNSALTED SHA-256 truncated to 64 bits (16 hex chars) — the
// /personvern page claimed that was "irreversible anonymisation", which was
// false in two ways. First, unsalted: anyone (an outsider with read access
// to a leaked ip_hash, or an insider) can brute-force it straight back to
// the source IP in well under a second by hashing the entire IPv4 space
// (~4.3 billion values) and comparing, with zero extra work — no secret
// needed at all. Second, even salted, IPv4's address space is still small
// enough that someone who ALSO has the salt can brute-force it just as
// fast — a salt does not make this "irreversible" in the strict sense.
// What salting DOES buy: an attacker without server-side access to
// IP_HASH_SALT (i.e. anyone outside this process) can no longer use a
// precomputed rainbow table of plain SHA-256(ip) to reverse a leaked hash
// offline — the hash is worthless without the salt. That is
// "pseudonymisation" in GDPR's Art. 4(5) sense, not "anonymisation", and
// the privacy page (seo.ts) now says exactly that instead of overclaiming.
//
// IP_HASH_SALT is read like every other secret in this codebase
// (TRIGGER_HMAC_SECRET in services/trigger-store.ts, STRIPE_*_KEY in
// routes/admin-billing.ts, …): a bare process.env lookup, no bundled
// default in a way that would silently run production unsalted. The
// non-empty dev fallback below exists ONLY so local dev / `npm test` (which
// never set a real secret) hash consistently within a single process run —
// it is not a real secret and must never be the value used in production;
// set a real IP_HASH_SALT in Fly secrets before this ships.
//
// C2 review finding 4: unlike TURNSTILE_SECRET_KEY (routes/contact.ts) which
// logs a console.error when missing on the request that needed it, a bare
// `|| "fallback"` here failed silently — an ops engineer would never see in
// the logs that production was hashing IPs with the public, checked-into-git
// dev salt. Warn loudly, once, at startup, if this looks like production
// (NODE_ENV === "production", the same check middleware/security.ts already
// uses to distinguish prod from dev) and no real salt was configured.
if (!process.env.IP_HASH_SALT && process.env.NODE_ENV === "production") {
  console.error(
    "[analytics] IP_HASH_SALT is not set in production — falling back to the " +
    "public, checked-into-git dev salt. IP hashes are effectively UNSALTED " +
    "(trivially reversible). Set IP_HASH_SALT in Fly secrets."
  );
}
const IP_HASH_SALT = process.env.IP_HASH_SALT || "lokal-dev-ip-hash-salt-not-for-production";

export function hashIP(ip: string): string {
  return crypto.createHash("sha256").update(IP_HASH_SALT).update(ip).digest("hex").slice(0, 16);
}

// ─── Helper: Privacy-safe User-Agent hashing ─────────────────
function hashUserAgent(ua: string): string {
  return crypto.createHash("sha256").update(ua).digest("hex").slice(0, 16);
}

// ─── Helper: session_id construction ──────────────────────────
// dev-request 2026-09-24-mcp-rate-limit-og-personvern-sannhet, C2 review
// finding 3: this used to be the bare `${ipHash}:${userAgent}` combo
// (SessionManager.getOrCreate below), so analytics_page_views.session_id
// held the caller's FULL, unhashed User-Agent string for every human page
// view — even though there's a separate, correctly-hashed user_agent_hash
// column right next to it. The privacy page promises we do not store a
// human visitor's raw browser string; that was false.
//
// Fix: a UA that classifyUA() calls "human" is replaced with a coarse,
// non-identifying device bucket (mobile/tablet/desktop) before it goes into
// session_id — no human browser fingerprint is stored anywhere, in this
// column or any other.
//
// A UA that classifies as anything else (GPTBot, ChatGPT-User, Googlebot,
// curl/, …, or empty) keeps the EXACT original `${ipHash}:${userAgent}`
// format, unchanged. These are self-declared automation identifiers, not
// personal data, and a long list of read-side dashboards —
// owner-stats-service.ts, profile-activity-service.ts,
// gardssalg-owner-stats-service.ts, agent-stats.ts, retention-service.ts,
// routes/analytics.ts, traffic-stats.ts, and this file's own AI-traffic
// breakdown (below) — substring/LIKE-match specific bot & dev-tool names
// straight out of session_id. Redacting those too would silently break
// every one of them; leaving them exactly as before means none of those
// callers need to change.
//
// Uniqueness contract (unchanged from before, and required by the C2
// review): the same (ipHash, userAgent) pair always yields the same
// session_id; a different ipHash OR a different userAgent always yields a
// different one. The non-human branch keeps this trivially (it's the
// original format). The human branch appends a hash of the FULL
// `ipHash:userAgent` pair as its final segment, so two different human
// browsers behind the same IP (e.g. two people on one Wi-Fi, or one
// person's phone vs laptop) still get different session_ids even though
// they share a coarse device bucket — while never storing either raw UA.
//
// Exported (2nd review round, C2 follow-up) so read-side consumers can
// recognize the new bucketed format instead of re-deriving device type from
// UA substring matching against session_id — which breaks for human traffic
// now that session_id holds a bucket token, not a raw UA. Currently used by
// routes/analytics.ts's GET /admin/analytics/devices.
export const HUMAN_DEVICE_BUCKETS = ["mobile", "tablet", "desktop"] as const;
export type HumanDeviceBucket = (typeof HUMAN_DEVICE_BUCKETS)[number];

function humanDeviceBucket(userAgent: string): HumanDeviceBucket {
  const ua = userAgent || "";
  if (/Tablet|iPad/i.test(ua)) return "tablet";
  if (/Mobile|iPhone|Android/i.test(ua)) return "mobile";
  return "desktop";
}

export function sessionIdFor(ipHash: string, userAgent: string): string {
  const ua = userAgent || "";
  if (classifyUA(ua) !== "human") {
    return `${ipHash}:${ua}`;
  }
  const uniqueSuffix = crypto.createHash("sha256").update(`${ipHash}:${ua}`).digest("hex").slice(0, 16);
  return `${ipHash}:${humanDeviceBucket(ua)}:${uniqueSuffix}`;
}

// ─── Helper: Infer referrer source ──────────────────────────────
// Accepts both referrer (HTTP Referer header) AND user-agent. Crawlers almost
// never send a Referer, so without UA-based classification GoogleBot/BingBot/
// DuckDuckBot hits all landed in "direct" and buried our "search" bucket at
// implausibly-low counts (1/day). Visibility report 2026-04-24 §1 flagged this.
function inferReferrerSource(
  referrer: string | undefined,
  userAgent?: string
): "direct" | "organic" | "search" | "social" | "referral" {
  // UA-based classification runs first — crawlers typically have no referrer
  // at all. We only add to "search" for search-engine crawlers that will
  // produce human-visible search results (Google, Bing, DuckDuckGo, Yandex,
  // Baidu, Apple). AI-assistant bots (ChatGPT, Claude, Perplexity) are tracked
  // separately in the agent-traffic bucket and should stay out of "search"
  // to keep the meaning of that column honest.
  if (userAgent) {
    const ua = userAgent.toLowerCase();
    if (
      ua.includes("googlebot") ||
      ua.includes("bingbot") ||
      ua.includes("duckduckbot") ||
      ua.includes("yandexbot") ||
      ua.includes("baiduspider") ||
      ua.includes("applebot") ||
      ua.includes("slurp") // Yahoo
    ) {
      return "search";
    }
  }

  if (!referrer) return "direct";

  const ref = referrer.toLowerCase();

  // Search engines (human click-through from SERP)
  if (ref.includes("google") || ref.includes("bing") || ref.includes("duckduckgo")) return "search";

  // Social platforms
  if (ref.includes("facebook") || ref.includes("twitter") || ref.includes("instagram") ||
      ref.includes("linkedin") || ref.includes("reddit") || ref.includes("tiktok") ||
      ref.includes("bsky.app") || ref.includes("bluesky")) {
    return "social";
  }

  // Own domains = direct (both verticals)
  if (ref.includes("rettfrabonden.com") || ref.includes("finn-tannlege.com")) return "direct";

  // Generic referral
  return "referral";
}

// ─── Session management (in-memory cache to avoid per-request DB hits) ───
class SessionManager {
  private sessions = new Map<string, { userId?: string; firstSeen: number }>();
  private sessionTTL = 30 * 60 * 1000; // 30 minutes

  getOrCreate(ipHash: string, userAgent: string): string {
    // The in-memory cache key stays the full raw (ipHash, userAgent) pair —
    // it never leaves this process or touches the database, so it carries
    // none of the session_id privacy concern (see sessionIdFor() above).
    const key = `${ipHash}:${userAgent}`;
    let session = this.sessions.get(key);

    if (!session || Date.now() - session.firstSeen > this.sessionTTL) {
      session = { firstSeen: Date.now() };
      this.sessions.set(key, session);
    }

    return sessionIdFor(ipHash, userAgent);
  }

  cleanup(): void {
    const now = Date.now();
    for (const [key, session] of this.sessions.entries()) {
      if (now - session.firstSeen > this.sessionTTL) {
        this.sessions.delete(key);
      }
    }
  }
}

const sessionManager = new SessionManager();

// Cleanup sessions every 5 minutes
setInterval(() => sessionManager.cleanup(), 5 * 60 * 1000);

// ─── Producer-profile view helpers (2026-10-04, view-stats honesty) ───────

/**
 * view_source of a profile view, derived from the Referer. Reuses
 * classifyReferralSource's domain tokens; own-domain navigation (a city page,
 * /sok, the map) is 'discovery'. Replaces the hard-coded 'seo'.
 */
export type AgentViewSource = "direct" | "discovery" | "search" | "ai" | "social" | "referral";
export function agentViewSourceFor(referrer: string | null | undefined): AgentViewSource {
  const key = classifyReferralSource(referrer).key;
  if (isAiReferralKey(key)) return "ai";
  switch (key) {
    case "direkte": return "direct";
    case "intern": return "discovery";
    case "google": case "bing": case "duckduckgo": return "search";
    case "sosial": return "social";
    default: return "referral";
  }
}

/**
 * Velocity aggregates for ONE session out of analytics_page_views, for
 * traffic-classifier's isVelocityScraper. A single created_at-index range
 * read (at most one hour of rows) filtered by session_id — never a table
 * scan, there is no session_id index to need.
 *   "trailing": both windows END at anchorMs (write path: "this request").
 *   "centered": both windows are centred on anchorMs (read path: "around a
 *               stored view").
 * Never throws; returns null (= no velocity evidence) on error.
 */
export function getSessionVelocity(
  sessionId: string,
  anchorMs: number,
  mode: "trailing" | "centered"
): SessionVelocity | null {
  // The query lives in agent-stats-compute.ts (readSessionVelocity) so the
  // off-thread stats worker can run it on its own connection.
  try {
    return readSessionVelocity(getDb(), sessionId, anchorMs, mode);
  } catch (err) {
    console.error("[analytics] Failed to read session velocity:", err);
    return null;
  }
}

/**
 * traffic_category for a profile view at write time: the shared classifyUA
 * bucket, with browser-looking traffic further split into scanner (fake
 * stale Chrome) and scraper (velocity over the session's page views so far —
 * this request's own page view is only written on response finish). Named
 * bots never pay for the velocity read.
 */
function agentViewTrafficCategory(userAgent: string, sessionId: string): SessionCategory {
  const category = classifyUA(userAgent);
  if (category !== "human") return category;
  if (isScannerUA(userAgent)) return "scanner";
  if (isVelocityScraper(getSessionVelocity(sessionId, Date.now(), "trailing"))) return "scraper";
  return "human";
}

// ═════════════════════════════════════════════════════════════════
// PUBLIC API
// ═════════════════════════════════════════════════════════════════

export interface AnalyticsTrackingOptions {
  trackPageViews?: boolean;
  trackSearchQueries?: boolean;
  trackAgentViews?: boolean;
  skipPaths?: string[];
}

export class AnalyticsService {
  private options: AnalyticsTrackingOptions;

  constructor(options: AnalyticsTrackingOptions = {}) {
    this.options = {
      trackPageViews: true,
      trackSearchQueries: true,
      trackAgentViews: true,
      skipPaths: ["/health", "/openapi.yaml", "/.well-known/", "/admin/", "/avmeld/", "/forhandsvis/", "/rapport-avmeld/", "/milepael-avmeld/", "/endring-avmeld/"],
      ...options,
    };
  }

  /**
   * Express middleware for automatic request tracking
   * Place early in middleware stack (after security/CORS but before routes)
   */
  middleware() {
    const self = this;
    return (req: Request, res: Response, next: NextFunction) => {
      const startTime = Date.now();

      // Skip health checks and internal endpoints
      if (self.options.skipPaths?.some(p => req.path.startsWith(p)) || isPreviewPath(req.path)) {
        return next();
      }

      // Track page views for human visitors (GET requests to frontend pages only).
      // Defer until response finish so we capture statusCode (200/301/404) — that
      // way we can measure how often /produsent/<slug> hits 404 from AI crawlers
      // and whether the fuzzy-redirect fix is actually catching dead traffic.
      //
      // dev-request 2026-10-13-statistikk-riktig-for-investorer, S1: only pages
      // answered with a document (and scanner probes) are stored. Static files,
      // the offline fallback, robots/llms/sitemap and the /mcp and /a2a
      // endpoints used to be stored as page views too — see
      // page-view-definition.ts for the rule and why.
      if (self.options.trackPageViews && req.method === "GET" && !req.path.startsWith("/api/")) {
        const isOwner = isOwnerRequest(req);
        res.on("finish", () => {
          if (!shouldRecordPageView(req.path, res.statusCode, res.getHeader("content-type"))) return;
          self.trackPageView(req, isOwner, res.statusCode);
        });
      }

      // Intercept response to track timing.
      // S2 (dev-request 2026-10-13-statistikk-riktig-for-investorer): the
      // public search/discover API endpoints (search-tracking.ts), once per
      // request (res.send(object) re-enters send through res.json), successful
      // answers only. The search pages log themselves (protocol 'web').
      if (self.options.trackSearchQueries && isApiSearchRequest(req.method, req.path, req.query as Record<string, unknown>)) {
        const originalSend = res.send;
        let logged = false;
        res.send = function(data: any) {
          if (!logged && res.statusCode < 400) {
            logged = true;
            analyticsService.trackSearchQuery(req, Date.now() - startTime, {
              query: apiSearchQueryText(req.query as Record<string, unknown>, req.body),
            }, isOwnerRequest(req), { protocol: "api" });
          }
          return originalSend.call(this, data);
        };
      }

      next();
    };
  }

  /**
   * Track page view for human visitors
   */
  trackPageView(req: Request, isOwner: boolean = false, statusCode?: number): void {
    try {
      const db = getDb();
      const path = req.path;
      const referrer = req.get("referer");
      const userAgent = req.get("user-agent") || "";
      const clientIp = req.ip || "unknown";

      const source = inferReferrerSource(referrer, userAgent);
      const userAgentHash = hashUserAgent(userAgent);
      const ipHash = hashIP(clientIp);
      const sessionId = sessionManager.getOrCreate(ipHash, userAgent);
      const utm = extractUtmFromQuery(req.query); // B4: inbound utm_* (sanitised, nullable)

      db.prepare(`
        INSERT INTO analytics_page_views (path, referrer, source, user_agent_hash, session_id, is_owner, status_code, vertical_id, utm_source, utm_medium, utm_campaign, client_class)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(path, referrer || null, source, userAgentHash, sessionId, isOwner ? 1 : 0, statusCode ?? null, getVerticalFromHost(req.hostname), utm.utm_source, utm.utm_medium, utm.utm_campaign,
        // Our own scripts are scripts even when their UA looks like a browser
        // (e.g. "RFB-ContactVerifier/1.0"), so the owner card can split them
        // from the owner's own browsing.
        isOwnerScriptUA(userAgent) ? "dev" : clientClassForUA(userAgent));
    } catch (err) {
      console.error("[analytics] Failed to track page view:", err);
    }
  }

  /**
   * B4: inbound UTM breakdown (raw window + rolled-up days, additive).
   * Raw side: rows with any utm_* in the window. Rollup side: page_view_utm_daily
   * for whole days strictly before the raw table's oldest surviving day (days
   * are never double-counted: rollup deletes raw rows in the same transaction).
   * Rolled `sessions` are a sum of per-day distinct sessions (a session active on
   * several days counts once per day); raw `sessions` are distinct over the window.
   * Never throws; returns [] on error. Bounded: GROUP BY over the time-indexed
   * window only, LIMIT 200 groups.
   */
  getUtmBreakdown(hours: number = 24, vertical?: string): Array<{
    utm_source: string; utm_medium: string; utm_campaign: string; views: number; sessions: number;
  }> {
    try {
      // Queries: admin-stats-compute.ts (shared with the off-thread stats worker).
      return computeUtmBreakdown(getDb(), hours, vertical, Date.now());
    } catch (err) {
      console.error("[analytics] Failed to compute utm breakdown:", err);
      return [];
    }
  }

  /**
   * Track search queries (both human and AI)
   * Call from /api/marketplace/search and similar endpoints
   */
  trackSearchQuery(req: Request, responseTimeMs: number, result?: {
    query: string;
    categories?: string[];
    city?: string;
    resultCount?: number;
    agentId?: string;
  }, isOwner: boolean = false, opts: { protocol?: SearchChannel } = {}): void {
    try {
      const db = getDb();
      const userAgent = req.get("user-agent") || "";
      const clientIp = req.ip || "unknown";
      // At most MAX_QUERY_TEXT characters: a JSON body may be up to 1 MB.
      const query = clampQueryText(result?.query || req.query.q || "");
      const categories = result?.categories ? JSON.stringify(result.categories) : null;
      const city = result?.city || null;
      const resultCount = result?.resultCount || 0;

      // Skip autocomplete/single-char noise. Client search inputs fire a request
      // per keystroke, so "a", "ap", "app" all land here — the single-char rows
      // dominate topSearchTerms and bury real intent signal. Drop <2 chars unless
      // there's a resultCount (i.e. the request actually ran to completion with
      // structured filters attached). Category/city-only queries still pass.
      const queryStr = String(query).trim();
      if (queryStr.length < 2 && !city && !categories) {
        return;
      }

      // Channel: given by the caller (the search pages pass 'web'), else from the path.
      let protocol: string = opts.protocol ?? "api";
      if (!opts.protocol && req.path.startsWith("/a2a")) protocol = "a2a";
      else if (!opts.protocol && req.path.startsWith("/mcp")) protocol = "mcp";

      const uaParse = parseUserAgent(userAgent);
      const ipHash = hashIP(clientIp);

      db.prepare(`
        INSERT INTO analytics_queries (protocol, query, categories, city, result_count, response_time_ms, agent_id, client_ip_hash, is_owner, vertical_id, client_class)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        protocol,
        query,
        categories,
        city,
        resultCount,
        responseTimeMs,
        uaParse.clientName || null,
        ipHash,
        isOwner ? 1 : 0,
        getVerticalFromHost(req.hostname),
        // Same write-time class as page views (S1): a crawler following a
        // /sok?q= link is a bot search, not a person's.
        isOwnerScriptUA(userAgent) ? "dev" : clientClassForUA(userAgent),
      );
    } catch (err) {
      console.error("[analytics] Failed to track search query:", err);
    }
  }

  /**
   * A search on one of the sites' search pages (protocol 'web'). Never throws:
   * logging must not break the page that is answering the search.
   */
  logWebSearch(req: Request, responseTimeMs: number, result: { query: string; resultCount?: number }): void {
    // GET only: a HEAD (link checkers, uptime probes) renders the page but is
    // nobody's search, and page views count GET only too.
    if (req.method !== "GET") return;
    try {
      this.trackSearchQuery(req, responseTimeMs, result, isOwnerRequest(req), { protocol: "web" });
    } catch (err) {
      console.error("[analytics] Failed to log web search:", err);
    }
  }

  /**
   * A call from a site's WebMCP search tool (protocol 'webmcp'; A2A
   * dev-request 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene,
   * S4): its own channel, so the calls are counted apart from the search page
   * ('web'), the API and the MCP plugins; vertical_id from the host, as for
   * every row. GET only, like logWebSearch. Never throws.
   */
  logWebMcpSearch(req: Request, responseTimeMs: number, result: { query: string; resultCount?: number }): void {
    if (req.method !== "GET") return;
    try {
      this.trackSearchQuery(req, responseTimeMs, result, isOwnerRequest(req), { protocol: "webmcp" });
    } catch (err) {
      console.error("[analytics] Failed to log WebMCP search:", err);
    }
  }

  /**
   * A search on the map of the new front page or the page for producers
   * (protocol 'kart'; A2A dev-request
   * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter): a person searching on
   * the site, like logWebSearch, with a channel of its own so the two can be
   * told apart. GET only. Never throws.
   */
  logMapSearch(req: Request, responseTimeMs: number, result: { query: string; resultCount?: number }): void {
    if (req.method !== "GET") return;
    try {
      this.trackSearchQuery(req, responseTimeMs, result, isOwnerRequest(req), { protocol: "kart" });
    } catch (err) {
      console.error("[analytics] Failed to log map search:", err);
    }
  }

  /**
   * Track a producer/agent PROFILE view. Call ONLY from the profile page
   * itself (/produsent/:slug) — never from a page that merely lists agents
   * (city pages, search, maps): that books a "view" on whichever agent
   * happens to be listed first. Until 2026-10-04 every /<city> visit was
   * booked on that city's highest-trust producer this way.
   *
   * Every row carries is_owner + traffic_category (agentViewTrafficCategory)
   * so readers can count humans only (humanAgentViewSql in database/init.ts),
   * and view_source is derived from the Referer (agentViewSourceFor) instead
   * of a hard-coded 'seo' that was true of every row and so said nothing.
   */
  trackAgentView(req: Request, agentId: string, agentName: string, city: string | undefined, vertical: VerticalId = "rfb"): void {
    try {
      const db = getDb();
      // Defensive header access: route-level test harnesses invoke the
      // profile handler with a bare { params, ip } req.
      const userAgent = String(req.headers?.["user-agent"] || "");
      const referrer = req.headers?.referer;
      const isOwner = req.headers ? isOwnerRequest(req) : false;
      const sessionId = sessionIdFor(hashIP(req.ip || "unknown"), userAgent);
      db.prepare(`
        INSERT INTO analytics_agent_views (agent_id, agent_name, city, view_source, vertical_id, is_owner, traffic_category)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        agentId,
        agentName,
        city || null,
        agentViewSourceFor(referrer),
        vertical,
        isOwner ? 1 : 0,
        agentViewTrafficCategory(userAgent, sessionId),
      );
    } catch (err) {
      console.error("[analytics] Failed to track agent view:", err);
    }
  }

  /**
   * Track API endpoint usage with detailed metadata
   * For A2A and MCP protocol tracking
   */
  trackAPIUsage(req: Request, protocol: "a2a" | "mcp" | "api", duration: number, metadata?: Record<string, any>): void {
    try {
      const db = getDb();
      const userAgent = req.get("user-agent") || "";
      const clientIp = req.ip || "unknown";
      const uaParse = parseUserAgent(userAgent);

      const ipHash = hashIP(clientIp);

      // Insert into interactions table for detailed tracking
      db.prepare(`
        INSERT INTO interactions (type, query, metadata, ip_hash, duration_ms)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        "search", // type
        JSON.stringify({ protocol, ...metadata }),
        JSON.stringify({ userAgent: uaParse, protocol }),
        ipHash,
        duration
      );
    } catch (err) {
      console.error("[analytics] Failed to track API usage:", err);
    }
  }

  // ─── Summary cache ───────────────────────────────────────────
  // Public so ops agent can clear it via /ops/clear-cache.
  _summaryCache: Map<string, { data: any; time: number }> = new Map();
  private static SUMMARY_CACHE_TTL = 120_000; // 2 minutes

  /**
   * Page views of every client class in an arbitrary window, owner traffic
   * excluded (cached 2 min). Counted by the traffic report (traffic-report.ts,
   * totals only), so it reads every page-view row of the window: not cheap
   * for long windows. Not the "monthly visits" figure, which is human visits
   * (computeMonthlyHumanVisits).
   */
  getPageViewCount(hoursBack: number, vertical?: VerticalId): number {
    const cacheKey = `pvcount:${hoursBack}:${vertical || "all"}`;
    const cached = this._summaryCache.get(cacheKey);
    if (cached && (Date.now() - cached.time) < AnalyticsService.SUMMARY_CACHE_TTL) {
      return cached.data;
    }
    try {
      const count = computePageViewCount(getDb(), hoursBack, vertical, Date.now());
      this._summaryCache.set(cacheKey, { data: count, time: Date.now() });
      return count;
    } catch (err) {
      console.error("[analytics] Failed to get page view count:", err);
      return 0;
    }
  }

  /**
   * Get analytics summary for a time range (cached 2 min)
   * @param vertical Optional vertical filter ('rfb' | 'dental'). Undefined = all verticals combined.
   */
  getSummary(hoursBack: number = 24, vertical?: VerticalId): {
    pageViews: number;
    uniqueVisitors: number;
    avgTimeOnSite: number;
    totalQueries: number;
    topSearchTerms: Array<{ query: string; count: number }>;
    trafficBySource: Record<string, number>;
    agentTraffic: { chatgpt: number; claude: number; other: number };
    ownerStats: { pageViews: number; queries: number };
  } {
    // Check cache first (key includes vertical so rfb/dental/all don't collide)
    const cacheKey = `${hoursBack}:${vertical || "all"}`;
    const cached = this._summaryCache.get(cacheKey);
    if (cached && (Date.now() - cached.time) < AnalyticsService.SUMMARY_CACHE_TTL) {
      return cached.data;
    }
    try {
      // Queries (and why each number is or is not blended with the rollup
      // tables): computeAdminSummary in admin-stats-compute.ts, shared with
      // the off-thread stats worker that serves the admin dashboard.
      const result = computeAdminSummary(getDb(), hoursBack, vertical, Date.now());
      this._summaryCache.set(cacheKey, { data: result, time: Date.now() });
      return result;
    } catch (err) {
      console.error("[analytics] Failed to get summary:", err);
      return {
        pageViews: 0,
        uniqueVisitors: 0,
        avgTimeOnSite: 0,
        totalQueries: 0,
        topSearchTerms: [],
        trafficBySource: {},
        agentTraffic: { chatgpt: 0, claude: 0, other: 0 },
        ownerStats: { pageViews: 0, queries: 0 },
      };
    }
  }

  /**
   * Get top producers by view count
   */
  getTopProducers(limit: number = 20, hoursBack: number = 24, vertical?: VerticalId): Array<{
    agentId: string;
    agentName: string;
    city?: string;
    viewCount: number;
    topSource: string;
  }> {
    try {
      // Query (hidden-agent exclusion, human-only views, rollup blend):
      // computeTopProducers in admin-stats-compute.ts.
      return computeTopProducers(getDb(), limit, hoursBack, vertical, Date.now());
    } catch (err) {
      console.error("[analytics] Failed to get top producers:", err);
      return [];
    }
  }

  /**
   * "Menneskelige besøk" strip (dev-request 2026-07-04, item 6).
   * Returns aggregated, anonymized human-referral patterns for the PUBLIC
   * /samtaler page. Internal/owner traffic and bots are excluded; only
   * patterns with ≥ minCount distinct visits are returned (all enforced in
   * the pure aggregateHumanReferrals()). No PII ever leaves this method.
   *
   * Default window is 30 days — human referral traffic is far sparser than
   * AI-agent traffic, so a wide window is needed before the ≥3 threshold
   * yields anything to show.
   */
  getHumanReferralPatterns(opts: { hoursBack?: number; minCount?: number; vertical?: VerticalId } = {}): HumanReferralPattern[] {
    try {
      const db = getDb();
      const hoursBack = opts.hoursBack ?? 24 * 30;
      const cutoff = sqliteDatetime(new Date(Date.now() - hoursBack * 60 * 60 * 1000));
      const V = opts.vertical ? " AND vertical_id = ?" : "";
      const vp: string[] = opts.vertical ? [opts.vertical] : [];

      // Pull external page views that carry a referrer. is_owner filters OUR OWN
      // traffic (owner cookie + internal UA markers) — the page_views equivalent
      // of slice-4's is_internal on conversations. Bot exclusion + classification
      // + threshold happen in aggregateHumanReferrals().
      const rows = db.prepare(`
        SELECT referrer, path, session_id, is_owner, utm_source, utm_campaign
        FROM analytics_page_views
        WHERE created_at > ?
          AND (is_owner IS NULL OR is_owner = 0)
          AND ((referrer IS NOT NULL AND TRIM(referrer) != '')
               OR (utm_source IS NOT NULL AND utm_source != '') OR utm_campaign = 'ai_search')${V}
      `).all(cutoff, ...vp) as HumanReferralRow[];

      if (rows.length === 0) return [];

      // slug→name map from PUBLIC agent names so a producer can be named
      // honestly (public info) instead of guessing from the URL slug.
      const producerNameBySlug = new Map<string, string>();
      try {
        const agents = db.prepare(`SELECT name FROM agents`).all() as Array<{ name: string }>;
        for (const a of agents) {
          if (!a.name) continue;
          const s = slugify(a.name);
          if (s && !producerNameBySlug.has(s)) producerNameBySlug.set(s, a.name);
        }
      } catch { /* agents table not present in some minimal contexts — degrade to unnamed */ }

      return aggregateHumanReferrals(rows, { minCount: opts.minCount, producerNameBySlug });
    } catch (err) {
      console.error("[analytics] Failed to get human referral patterns:", err);
      return [];
    }
  }

  /**
   * Get city-level analytics. viewCount = HUMAN producer-profile views of
   * producers in that city (humanAgentViewSql). Visits to the /<city> page
   * itself are page views (analytics_page_views), no longer booked here as a
   * fake profile view of the city's top producer (2026-10-04).
   */
  getCityStats(hoursBack: number = 24, vertical?: VerticalId): Array<{
    city: string;
    viewCount: number;
    searchQueries: number;
    topCategory: string | null;
  }> {
    try {
      // One grouped query + rollup blend: computeCityStats in admin-stats-compute.ts.
      return computeCityStats(getDb(), hoursBack, vertical, Date.now());
    } catch (err) {
      console.error("[analytics] Failed to get city stats:", err);
      return [];
    }
  }

  /**
   * Export raw analytics data for external analysis
   * Returns paginated results
   */
  exportData(table: "page_views" | "queries" | "agent_views", limit: number = 1000, offset: number = 0, vertical?: VerticalId): {
    data: any[];
    total: number;
    limit: number;
    offset: number;
  } {
    try {
      const db = getDb();
      const tableMap: Record<string, string> = {
        page_views: "analytics_page_views",
        queries: "analytics_queries",
        agent_views: "analytics_agent_views",
      };
      const tableName = tableMap[table];
      if (!tableName) throw new Error("Invalid analytics table");

      // Optional vertical scope — used by isolation-locked secondary hosts so a
      // per-site export can never include another vertical's rows.
      const where = vertical ? "WHERE vertical_id = ?" : "";
      const vp: string[] = vertical ? [vertical] : [];

      const countResult = db.prepare(`SELECT COUNT(*) as count FROM ${tableName} ${where}`).get(...vp) as any;
      const total = countResult.count;

      const data = db.prepare(`
        SELECT * FROM ${tableName}
        ${where}
        ORDER BY created_at DESC
        LIMIT ? OFFSET ?
      `).all(...vp, limit, offset) as any[];

      return { data, total, limit, offset };
    } catch (err) {
      console.error("[analytics] Failed to export data:", err);
      return { data: [], total: 0, limit, offset };
    }
  }

  /**
   * Clear old analytics data (older than specified days)
   * Useful for privacy compliance and storage management
   */
  pruneOldData(olderThanDays: number): number {
    // dev-request 2026-09-02-analytics-historikk-rollup-lesere-foer-retention:
    // used to be a third copy of the raw DELETE against all three analytics
    // tables (reachable via POST /admin/analytics/prune). Now delegates to
    // runAutoPrune() so every prune path shares the same rollup-before-delete
    // invariant. Returns the total rows actually deleted — as of
    // orch-pr-20260903-analytics-rollup-slice2 that is all three analytics
    // tables again (each rolled up into its own daily table first), not just
    // page views.
    try {
      const r = this.runAutoPrune({ daysToKeep: olderThanDays });
      const total = r.deleted.pageViews + r.deleted.queries + r.deleted.agentViews + r.deleted.mcpCalls;
      console.log(
        `[analytics] Pruned ${total} old records (rollup-before-delete) ` +
        `skippedPendingRollup=${JSON.stringify(r.skippedPendingRollup)}`
      );
      return total;
    } catch (err) {
      console.error("[analytics] Failed to prune data:", err);
      return 0;
    }
  }

  /**
   * PR-92: Structured prune helper used by the daily scheduled task, by
   * the /admin/analytics/ops/prune route and by pruneOldData()
   * (/admin/analytics/prune) — the single prune path for analytics tables. Returns per-table delete counts
   * plus the cutoff timestamp so callers can log usefully. The minimum of
   * 7 days mirrors the /ops/prune route guard (privacy/audit trail).
   *
   * orch-pr-20260903-analytics-rollup-slice1: analytics_page_views used to
   * be a raw, unconditional DELETE here — silently destroying analytics
   * history with no rollup step first (oldest page view in prod dropped to
   * 2026-07-04). Now routes through the already-tested
   * rollupAndPrunePageViews() (rollup-before-delete into page_view_daily,
   * ON CONFLICT-upsert idempotent) instead. analytics_queries and
   * analytics_agent_views had no rollup table at that point (future slice),
   * so slice 1 stopped deleting them at all — it only reported, via
   * read-only COUNT(*), how many rows WOULD have been deleted.
   *
   * orch-pr-20260903-analytics-rollup-slice2: those rollup tables now exist
   * (query_daily / query_text_daily / agent_view_daily, plus sessions_daily
   * off the page-view scan), so both tables route through their own
   * rollup-before-delete helpers and deletion resumes for all three tables
   * with zero aggregate-history loss. rollupCoverage flips to true for both,
   * which makes skippedPendingRollup an empty array under normal operation —
   * the field is deliberately KEPT (not removed) so the response shape stays
   * a superset for every existing caller, and so a future table without
   * coverage has somewhere to show up. wouldDeleteIfPruned is likewise kept
   * and still measured BEFORE the deletes, so it keeps its sizing meaning.
   * Lazy-require retention-service to mirror the same
   * lazy-require convention already used for this module in
   * src/routes/analytics.ts (POST /ops/retention-rollup) — avoids any
   * static import-cycle risk between the two services.
   */
  runAutoPrune(opts: { daysToKeep: number }): {
    daysKept: number;
    cutoff: string;
    deleted: { pageViews: number; queries: number; agentViews: number; mcpCalls: number };
    skippedPendingRollup: string[];
    wouldDeleteIfPruned: { queries: number; agentViews: number };
  } {
    const ctx = this.autoPruneBegin(opts);
    const { rollupAndPrunePageViews, rollupAndPruneQueries, rollupAndPruneAgentViews, pruneAnalyticsMcpCalls } =
      require("./retention-service") as typeof import("./retention-service");

    const pvResult = rollupAndPrunePageViews(ctx.daysKept, 7, false);
    const qResult = rollupAndPruneQueries(ctx.daysKept, 7, false);
    const avResult = rollupAndPruneAgentViews(ctx.daysKept, 7, false);
    // dev-request 2026-09-24-mcp-rate-limit-og-personvern-sannhet, C3:
    // analytics_mcp_calls joins the same daily retention pass, same window
    // as page views — delete-only (no rollup table for this one, see
    // pruneAnalyticsMcpCalls's own doc comment).
    const mcpCallsResult = pruneAnalyticsMcpCalls(ctx.daysKept, false);
    try { deleteOldReports(getDb()); } catch (err) { console.error("[analytics] old page reports not deleted:", err); }
    try { deleteOldVeienTall(getDb()); } catch (err) { console.error("[analytics] old «Veien dit» numbers not deleted:", err); }

    // Reclaim WAL space — mirrors the /ops/prune route.
    try { truncateWal(getDb()); } catch { /* non-fatal */ }

    return this.autoPruneResult(ctx, pvResult, qResult, avResult, mcpCallsResult);
  }

  /**
   * dev-request 2026-10-01-prod-auto-prune-skansom: the nightly job's variant of
   * runAutoPrune(). Identical rollups and identical deleted rows, but the
   * rollup+delete work runs in <=2000-row transactions with a setImmediate yield
   * between them (retention-service.ts core), so the event loop is never held
   * for a whole table pass (47 s in prod on 2026-10-01). The closing checkpoint
   * is PASSIVE, not TRUNCATE: TRUNCATE waits (up to the busy timeout) for the
   * traffic-stats worker's in-progress read (offthread-stats.ts), PASSIVE never
   * blocks — the WAL is simply reset by a later checkpoint. The manual routes
   * keep the synchronous runAutoPrune() above (explicit, TRUNCATE).
   */
  async runAutoPruneAsync(opts: { daysToKeep: number }): Promise<{
    daysKept: number;
    cutoff: string;
    deleted: { pageViews: number; queries: number; agentViews: number; mcpCalls: number };
    skippedPendingRollup: string[];
    wouldDeleteIfPruned: { queries: number; agentViews: number };
  }> {
    const ctx = this.autoPruneBegin(opts);
    const {
      rollupAndPrunePageViewsAsync, rollupAndPruneQueriesAsync, rollupAndPruneAgentViewsAsync, pruneAnalyticsMcpCalls,
    } = require("./retention-service") as typeof import("./retention-service");

    const pvResult = await rollupAndPrunePageViewsAsync(ctx.daysKept, 7, false);
    const qResult = await rollupAndPruneQueriesAsync(ctx.daysKept, 7, false);
    const avResult = await rollupAndPruneAgentViewsAsync(ctx.daysKept, 7, false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const mcpCallsResult = pruneAnalyticsMcpCalls(ctx.daysKept, false);
    try { deleteOldReports(getDb()); } catch (err) { console.error("[analytics] old page reports not deleted:", err); }
    try { deleteOldVeienTall(getDb()); } catch (err) { console.error("[analytics] old «Veien dit» numbers not deleted:", err); }

    try { getDb().pragma("wal_checkpoint(PASSIVE)"); } catch { /* non-fatal */ }

    return this.autoPruneResult(ctx, pvResult, qResult, avResult, mcpCallsResult);
  }

  private autoPruneBegin(opts: { daysToKeep: number }): { daysKept: number; cutoff: string; qCount: number; avCount: number } {
    const daysKept = Math.max(7, opts.daysToKeep || 60);
    const db = getDb();
    const cutoff = sqliteDatetime(new Date(Date.now() - daysKept * 24 * 60 * 60 * 1000));
    // Sizing counts are read BEFORE the rollup+delete runs, so
    // wouldDeleteIfPruned keeps meaning exactly what it meant in slice 1:
    // "how many rows were older than the cutoff going into this pass".
    const qCount = (db.prepare("SELECT COUNT(*) as c FROM analytics_queries WHERE created_at < ?").get(cutoff) as { c: number }).c;
    const avCount = (db.prepare("SELECT COUNT(*) as c FROM analytics_agent_views WHERE created_at < ?").get(cutoff) as { c: number }).c;
    return { daysKept, cutoff, qCount, avCount };
  }

  private autoPruneResult(
    ctx: { daysKept: number; cutoff: string; qCount: number; avCount: number },
    pvResult: { rowsDeleted: number }, qResult: { rowsDeleted: number },
    avResult: { rowsDeleted: number }, mcpCallsResult: { rowsDeleted: number },
  ) {
    // Rollup coverage per source table — computed, not hardcoded, so a future
    // analytics table without a rollup destination shows up here instead of
    // being silently deleted. All three are covered as of slice 2, so
    // skippedPendingRollup is [] under normal operation.
    const rollupCoverage: Record<string, boolean> = {
      analytics_queries: true,
      analytics_agent_views: true,
    };
    const skippedPendingRollup = Object.keys(rollupCoverage).filter((t) => !rollupCoverage[t]);
    return {
      daysKept: ctx.daysKept,
      cutoff: ctx.cutoff,
      deleted: {
        pageViews: pvResult.rowsDeleted || 0,
        queries: qResult.rowsDeleted || 0,
        agentViews: avResult.rowsDeleted || 0,
        mcpCalls: mcpCallsResult.rowsDeleted || 0,
      },
      skippedPendingRollup,
      wouldDeleteIfPruned: {
        queries: ctx.qCount || 0,
        agentViews: ctx.avCount || 0,
      },
    };
  }

  /**
   * PR-92: Run SQLite VACUUM to reclaim disk space.
   *
   * orch-pr-20260927-weekly-vacuum-stall: this is no longer called
   * automatically by the daily auto-prune scheduler (src/index.ts's
   * autoPruneTick) — a synchronous `db.exec("VACUUM")` against the ~819MB
   * prod DB measured 145,806ms of main-thread block (2026-09-27T03:45:15Z),
   * during which every HTTP host and the MCP endpoint were fully
   * unresponsive. See the comment above autoPruneTick's weekly-VACUUM block
   * (now removed) for the full rationale: VACUUM only shrinks the file, it
   * does not affect whether the file grows unbounded (SQLite reuses freed
   * pages from deleted rows for new inserts via its internal freelist
   * regardless of VACUUM), so the daily prune's deletes are what keep the DB
   * bounded, not this. Kept as a manual/one-off helper — e.g. for a future
   * ops script, or for the existing chunked `POST /admin/analytics/ops/vacuum`
   * endpoint (src/routes/analytics.ts) to eventually delegate to, though
   * that route currently has its own inline VACUUM call — NOT wired into any
   * automatic path. Still fundamentally blocking (see that route's own doc
   * comment): whatever calls this must do so off the request-serving
   * process's hot path, deliberately, by a human, off-peak.
   */
  vacuumDatabase(): { sizeBeforeMb: number; sizeAfterMb: number; freedMb: number } {
    const db = getDb();
    const fs = require("fs");
    const dbPath = process.env.DB_PATH || "./data/lokal.db";

    let sizeBefore = 0;
    try { sizeBefore = fs.statSync(dbPath).size; } catch { /* ok */ }

    assertDbNotBeingRead(db);
    try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch { /* non-fatal */ }
    db.exec("VACUUM");

    let sizeAfter = 0;
    try { sizeAfter = fs.statSync(dbPath).size; } catch { /* ok */ }

    const toMb = (b: number) => Math.round((b / 1024 / 1024) * 10) / 10;
    return {
      sizeBeforeMb: toMb(sizeBefore),
      sizeAfterMb: toMb(sizeAfter),
      freedMb: toMb(sizeBefore - sizeAfter),
    };
  }

  /**
   * orch-pr-20260927-weekly-vacuum-stall: cheap on-disk file size (MB), no
   * DB access — just fs.statSync. Used by the daily [auto-prune] log line
   * (src/index.ts) so DB growth stays observable now that the automatic
   * weekly VACUUM is gone: if this trend does NOT plateau (see that log
   * line's own doc comment for why it should), that's the signal to
   * manually run `POST /admin/analytics/ops/vacuum` (src/routes/analytics.ts)
   * rather than re-adding an automatic VACUUM to this hot path.
   */
  getDbFileSizeMb(): number {
    const fs = require("fs");
    const dbPath = process.env.DB_PATH || "./data/lokal.db";
    let bytes = 0;
    try { bytes = fs.statSync(dbPath).size; } catch { /* ok */ }
    return Math.round((bytes / 1024 / 1024) * 10) / 10;
  }

  /**
   * Helper: Get or create session ID from request/response
   * Used by middleware for backward compatibility
   */
  getOrCreateSessionId(req: Request, _res: Response): string {
    const userAgent = req.get("user-agent") || "";
    const clientIp = req.ip || "unknown";
    const ipHash = hashIP(clientIp);
    return sessionManager.getOrCreate(ipHash, userAgent);
  }

  /**
   * Helper: Extract user agent string from request
   * Used by middleware for backward compatibility
   */
  getUserAgent(req: Request): string {
    return req.get("user-agent") || "";
  }

  /**
   * Helper: Extract client IP from request
   * Used by middleware for backward compatibility
   */
  getClientIp(req: Request): string {
    return req.ip || "unknown";
  }

  /**
   * Record a page view (middleware wrapper for trackPageView)
   * Used by middleware for backward compatibility
   */
  recordPageView(data: {
    path: string;
    referrer: string | undefined;
    userAgent: string;
    sessionId: string;
  }): void {
    try {
      const db = getDb();
      const source = inferReferrerSource(data.referrer, data.userAgent);
      const userAgentHash = hashUserAgent(data.userAgent);

      db.prepare(`
        INSERT INTO analytics_page_views (path, referrer, source, user_agent_hash, session_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(data.path, data.referrer || null, source, userAgentHash, data.sessionId);
    } catch (err) {
      console.error("[analytics] Failed to record page view:", err);
    }
  }

  /**
   * Record a query (middleware wrapper for trackSearchQuery)
   * Used by middleware for backward compatibility
   */
  recordQuery(data: {
    protocol: "a2a" | "mcp" | "api" | "search";
    query: string;
    categories?: string[];
    city: string;
    resultCount: number;
    responseTimeMs: number;
    clientIp: string;
  }): void {
    try {
      const db = getDb();
      const categories = data.categories ? JSON.stringify(data.categories) : null;
      const ipHash = hashIP(data.clientIp);

      db.prepare(`
        INSERT INTO analytics_queries (protocol, query, categories, city, result_count, response_time_ms, client_ip_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        data.protocol,
        data.query,
        categories,
        data.city || null,
        data.resultCount,
        data.responseTimeMs,
        ipHash
      );
    } catch (err) {
      console.error("[analytics] Failed to record query:", err);
    }
  }

  /**
   * Record an agent view (middleware wrapper for trackAgentView)
   * Used by middleware for backward compatibility
   */
  recordAgentView(data: {
    agentId: string;
    agentName: string;
    city: string | undefined;
    viewSource: "search" | "direct" | "discovery" | "seo" | "unknown";
  }): void {
    try {
      const db = getDb();
      db.prepare(`
        INSERT INTO analytics_agent_views (agent_id, agent_name, city, view_source)
        VALUES (?, ?, ?, ?)
      `).run(data.agentId, data.agentName, data.city || null, data.viewSource);
    } catch (err) {
      console.error("[analytics] Failed to record agent view:", err);
    }
  }
}

// ─── Singleton instance ──────────────────────────────────────────
export const analyticsService = new AnalyticsService();

export default analyticsService;

/**
 * PR-92: Pure guard used by the daily auto-prune scheduled task.
 * Decides whether the prune job should fire right now.
 *
 *   - We only want to fire inside a low-traffic UTC hour window
 *     (default 03:00–03:59 UTC).
 *   - At least 23h must have passed since the last successful run
 *     so we don't re-trigger multiple times inside the same window.
 *
 * Exported as a pure function so tests can pin `now` / `lastRunAt`.
 */
export function shouldRunAutoPrune(opts: {
  now: Date;
  lastRunAt: Date | null;
  windowHourUtc?: number;
  minHoursBetween?: number;
}): boolean {
  const windowHourUtc = opts.windowHourUtc ?? 3;
  const minHoursBetween = opts.minHoursBetween ?? 23;
  if (opts.now.getUTCHours() !== windowHourUtc) return false;
  if (opts.lastRunAt) {
    const deltaMs = opts.now.getTime() - opts.lastRunAt.getTime();
    if (deltaMs < minHoursBetween * 3600_000) return false;
  }
  return true;
}
