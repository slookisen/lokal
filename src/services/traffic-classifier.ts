/**
 * traffic-classifier.ts — THE shared UA/session traffic classifier
 *
 * dev-request 2026-07-21-analytics-tre-boetter-mcp-logging-a2a-transparens,
 * slice A: before this module, THREE independently-drifting classifier lists
 * existed (parseUserAgent in analytics-service.ts, botPatterns/devPatterns/
 * scannerPatterns in routes/analytics.ts, BOT_PATTERNS/DEV_PATTERNS in
 * traffic-stats.ts). All read paths now classify through this ONE module so
 * the public strips, the admin dashboard and the summary endpoint can never
 * disagree about what a "human" is again.
 *
 * The write path (trackPageView etc.) is deliberately NOT touched — this is a
 * read-side classifier over the UA recovered from session_id, which is stored
 * as `${ipHash}:${fullRawUserAgent}` (analytics-service.ts SessionManager).
 *
 * Bucket semantics (Daniel-decided, 2026-07-21):
 *   human         real browsers (and anything not caught below)
 *   ai_search     HUMAN-INITIATED AI retrieval — a person asked ChatGPT/
 *                 Claude/Perplexity a question and the assistant fetched our
 *                 pages live. ONLY the `*-User` class of agents.
 *   ai_crawler    autonomous AI training/index crawlers (GPTBot, ClaudeBot, …)
 *   search_engine classic search-engine crawlers (Googlebot, bingbot, …)
 *   seo_bot       SEO/backlink-tooling crawlers (SemrushBot, AhrefsBot, …)
 *   social        link-preview fetchers (facebookexternalhit, Slackbot, …)
 *   dev           scripted HTTP clients (curl, python, axios, our own fleet)
 *   other_bot     generic bot/spider/crawl UAs not named above
 *   scanner       (classifySession only) vulnerability scanners — fake old
 *                 Chrome versions and/or wp-admin/.env-style probe paths
 *   scraper       (classifySession only) browser-looking session whose
 *                 request VELOCITY no human produces (isVelocityScraper):
 *                 >60 distinct pages in 10 minutes, >200 /produsent pages
 *                 in an hour, or a BURST of >=10 page views within 60 s
 */

export type TrafficCategory =
  | "human"
  | "ai_search"
  | "ai_crawler"
  | "search_engine"
  | "seo_bot"
  | "social"
  | "dev"
  | "other_bot";

export type SessionCategory = TrafficCategory | "scanner" | "scraper";

// ── Pattern lists ───────────────────────────────────────────────────────────
// ORDER MATTERS: classifyUA checks these lists top-to-bottom, and ai_search
// MUST be checked before ai_crawler (Claude-User must not be swallowed by a
// generic Claude/ClaudeBot check; Perplexity-User before PerplexityBot), and
// every named list before the generic bot/spider/crawl fallback.

/** Vendor bucket of an AI agent (aiAgents keys). */
export type AiAgentVendor = "chatgpt" | "claude" | "perplexity" | "google" | "other";

/**
 * Why the agent fetches: `user_fetch` = a person's request triggered it (the
 * `*-User` class, ai_search), `search_index` = building a search index,
 * `training` = collecting model-training data. user_fetch rows are the
 * ai_search group; every other row is ai_crawler.
 */
export type AiAgentPurpose = "user_fetch" | "search_index" | "training";

export interface AiAgentEntry {
  token: string;
  vendor: AiAgentVendor;
  purpose: AiAgentPurpose;
}

/**
 * ONE table for every known AI agent: it drives classification
 * (AI_SEARCH_PATTERNS / AI_CRAWLER_PATTERNS are derived below), the vendor
 * bucket (aiAssistantVendor / aiVendorBucket), the aiAgents split and the bot
 * display name (botNameForUA). A new AI bot is one row.
 *
 * ORDER MATTERS (same rules as the derived lists): user_fetch rows come first
 * so ai_search is checked before ai_crawler (Claude-User must not be swallowed
 * by a generic Claude/ClaudeBot check; Perplexity-User before PerplexityBot),
 * and the order within each purpose group is the order the lists had before.
 */
export const AI_AGENT_REGISTRY: readonly AiAgentEntry[] = [
  // Human-initiated AI retrieval — ONLY the `*-User` class (ai_search).
  { token: "ChatGPT-User", vendor: "chatgpt", purpose: "user_fetch" },
  { token: "Claude-User", vendor: "claude", purpose: "user_fetch" },
  { token: "Claude-Web", vendor: "claude", purpose: "user_fetch" },
  { token: "Perplexity-User", vendor: "perplexity", purpose: "user_fetch" },
  { token: "DuckAssistBot", vendor: "other", purpose: "user_fetch" },
  // Autonomous AI crawlers (ai_crawler). Daniel explicitly: OAI-SearchBot,
  // Amazonbot and Bytespider are NOT human-initiated search — they belong here.
  { token: "GPTBot", vendor: "chatgpt", purpose: "training" },
  { token: "OAI-SearchBot", vendor: "chatgpt", purpose: "search_index" },
  // Claude-SearchBot is Anthropic's search INDEXER (like OAI-SearchBot above):
  // autonomous, not user-initiated, so ai_crawler, NOT ai_search. Claude-User /
  // Claude-Web are user_fetch rows above, which are checked first; neither of
  // those strings occurs in "Claude-SearchBot", so it cannot match them.
  { token: "Claude-SearchBot", vendor: "claude", purpose: "search_index" },
  { token: "ClaudeBot", vendor: "claude", purpose: "training" },
  { token: "anthropic-ai", vendor: "claude", purpose: "training" },
  { token: "PerplexityBot", vendor: "perplexity", purpose: "search_index" },
  { token: "Google-Extended", vendor: "google", purpose: "training" },
  { token: "GoogleOther", vendor: "google", purpose: "training" },
  // NOTE: no bare "Gemini" pattern — Google's AI crawlers use Google-Extended/GoogleOther,
  // and "Gemini" appears in real human UAs (e.g. Planet Computers Gemini PDA).
  { token: "Amazonbot", vendor: "other", purpose: "training" },
  { token: "Bytespider", vendor: "other", purpose: "training" },
  { token: "CCBot", vendor: "other", purpose: "training" },
  { token: "meta-externalagent", vendor: "other", purpose: "training" },
  // Meta-ExternalFetcher is a fetcher, but it has always been ai_crawler here;
  // a user_fetch purpose would move it to ai_search, so it is labelled as index.
  { token: "meta-external", vendor: "other", purpose: "search_index" },
  { token: "Applebot-Extended", vendor: "other", purpose: "training" },
  { token: "cohere-ai", vendor: "other", purpose: "training" },
  { token: "YouBot", vendor: "other", purpose: "search_index" },
  { token: "cloud-crawler", vendor: "other", purpose: "search_index" },
  { token: "NotHumanSearch", vendor: "other", purpose: "search_index" },
  // 2026-10-04 (view-stats honesty): AI/agent-index crawlers seen on prod
  // that previously fell into other_bot — or, for MCPCensus and
  // rokmcp-collector (no bot/spider/crawl substring), straight into human.
  { token: "ExaSearchBot", vendor: "other", purpose: "search_index" },
  { token: "Reflectionbot", vendor: "other", purpose: "search_index" },
  { token: "AgentFitBot", vendor: "other", purpose: "search_index" },
  { token: "AgenstryBot", vendor: "other", purpose: "search_index" },
  { token: "MCPCensus", vendor: "other", purpose: "search_index" },
  { token: "rokmcp-collector", vendor: "other", purpose: "search_index" },
  { token: "WellknownBot", vendor: "other", purpose: "search_index" },
];

/** Human-initiated AI retrieval — derived from AI_AGENT_REGISTRY (user_fetch rows). */
export const AI_SEARCH_PATTERNS: readonly string[] =
  AI_AGENT_REGISTRY.filter((e) => e.purpose === "user_fetch").map((e) => e.token);

/** Autonomous AI crawlers — derived from AI_AGENT_REGISTRY (all other rows, same order). */
export const AI_CRAWLER_PATTERNS: readonly string[] =
  AI_AGENT_REGISTRY.filter((e) => e.purpose !== "user_fetch").map((e) => e.token);

export const SEARCH_ENGINE_PATTERNS = [
  "Googlebot",
  "bingbot",
  "BingPreview",
  "Baiduspider",
  "YandexBot",
  "DuckDuckBot",
  "Applebot",
  "PetalBot",
  "SeekportBot",
  "MojeekBot",
] as const;

export const SEO_BOT_PATTERNS = [
  "SemrushBot",
  "AhrefsBot",
  "DataForSeoBot",
  "MJ12bot",
  "DotBot",
  "AwarioBot",
  "SERankingBacklinksBot",
  "serpstatbot",
  "BLEXBot",
  "ImagesiftBot",
  "Diffbot",
  "Dataprovider",
  "jscrawler",
  "Serpstat",
] as const;

export const SOCIAL_PATTERNS = [
  "facebookexternal",
  "Twitterbot",
  "LinkedInBot",
  "Slackbot",
  "WhatsApp",
  "TelegramBot",
] as const;

export const DEV_PATTERNS = [
  "curl/",
  "Python/",
  "Python-urllib",
  "aiohttp",
  "node-fetch",
  "axios/",
  "Go-http-client",
  "Lokal/",
  "Lokal-Enricher",
] as const;

/** Named bots with no bot/spider/crawl substring, caught by other_bot. */
export const OTHER_BOT_EXTRA_PATTERNS = ["Chiark"] as const;

/**
 * Vulnerability scanners fake plausible-but-stale Chrome versions. This is an
 * exact-version heuristic (mirrors routes/analytics.ts scannerPatterns) — a
 * real Chrome 138 UA never contains e.g. "Chrome/78.0".
 */
export const SCANNER_UA_PATTERNS = [
  "Chrome/78.0",
  "Chrome/89.0",
  "Chrome/95.0",
  "Chrome/58.0",
  "Chrome/102.0",
] as const;

/**
 * Probe paths scanners hammer. Callers with path data (routes/analytics.ts,
 * traffic-stats.ts) query these with LIKE '%pattern%' and pass the result
 * into classifySession({ scannerPaths: true }).
 */
export const SCANNER_PATH_PATTERNS = [
  "wp-admin",
  "wp-login",
  "xmlrpc",
  "wlwmanifest",
  ".env",
  ".git",
  "wp-includes",
] as const;

// ── Classification ──────────────────────────────────────────────────────────

function matchesAny(ua: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => ua.includes(p));
}

/**
 * Pure UA classification into the eight decided buckets.
 *
 * An EMPTY/missing UA is classified as other_bot, NOT human: no real browser
 * sends an empty User-Agent, so counting those as "ekte mennesker" would be
 * dishonest — exactly the kind of flattering-but-wrong number this module
 * exists to kill.
 */
export function classifyUA(userAgent: string): TrafficCategory {
  const ua = userAgent || "";
  if (!ua.trim()) return "other_bot";

  // ai_search BEFORE ai_crawler: Claude-User / Perplexity-User must not be
  // swallowed by the ClaudeBot / PerplexityBot family checks.
  if (matchesAny(ua, AI_SEARCH_PATTERNS)) return "ai_search";
  // ai_crawler BEFORE search_engine: Applebot-Extended must not fall into
  // the plain Applebot (search_engine) bucket.
  if (matchesAny(ua, AI_CRAWLER_PATTERNS)) return "ai_crawler";
  if (matchesAny(ua, SEARCH_ENGINE_PATTERNS)) return "search_engine";
  if (matchesAny(ua, SEO_BOT_PATTERNS)) return "seo_bot";
  if (matchesAny(ua, SOCIAL_PATTERNS)) return "social";
  if (matchesAny(ua, DEV_PATTERNS)) return "dev";
  // Generic fallback LAST: any bot/spider/crawl substring not caught by a
  // named list above, plus named oddballs (Chiark).
  if (
    ua.includes("bot") ||
    ua.includes("Bot") ||
    ua.includes("spider") ||
    ua.includes("crawl") ||
    matchesAny(ua, OTHER_BOT_EXTRA_PATTERNS)
  ) {
    return "other_bot";
  }
  return "human";
}

/**
 * Did a person cause this request? Browsers and the user_fetch AI agents: yes.
 * Everything else classifyUA names: no — including an empty UA (other_bot) and
 * scripted clients like curl (dev).
 */
export function isHumanInitiatedUA(userAgent: string): boolean {
  const category = classifyUA(userAgent);
  return category === "human" || category === "ai_search";
}

/**
 * Recover the raw UA from a session_id (`${ipHash}:${fullRawUserAgent}`).
 * UAs can themselves contain colons, so only the FIRST colon splits.
 * A session_id without a colon has no recoverable UA → "".
 */
export function uaFromSessionId(sessionId: string): string {
  return sessionId.includes(":") ? sessionId.split(":").slice(1).join(":") : "";
}

/** True if the UA matches the fake-stale-Chrome scanner heuristic. */
export function isScannerUA(userAgent: string): boolean {
  return matchesAny(userAgent || "", SCANNER_UA_PATTERNS);
}

/**
 * Vendor split of an AI UA (ai_search / ai_crawler) into the chatgpt /
 * claude / other buckets every AI-traffic breakdown reports. ONE definition,
 * shared by AnalyticsService.getSummary.agentTraffic and the per-agent
 * /api/agents/:id/stats aiBreakdown so the two can never disagree. Callers
 * must only pass UAs that already classified as AI.
 */
export function aiVendorBucket(userAgent: string): "chatgpt" | "claude" | "other" {
  const v = aiAssistantVendor(userAgent);
  return v === "perplexity" ? "other" : v;
}

/**
 * aiVendorBucket with Perplexity as a bucket of its own, for «Med i AI-svar»
 * (profile-ai-deliveries.ts). The AI-søk splits above keep their three buckets.
 */
export function aiAssistantVendor(userAgent: string): "chatgpt" | "claude" | "perplexity" | "other" {
  const ua = userAgent || "";
  const hit = aiAgentEntryOf(ua);
  if (hit) return hit.vendor === "google" ? "other" : hit.vendor;
  // Not a registry token (e.g. a bucketed stored row, or a vendor string we
  // have no row for): fall back to the vendor name anywhere in the UA.
  if (/GPTBot|ChatGPT|OAI-SearchBot/i.test(ua)) return "chatgpt";
  if (/Claude|anthropic/i.test(ua)) return "claude";
  if (/Perplexity/i.test(ua)) return "perplexity";
  return "other";
}

/** First registry row whose token occurs in the UA (registry order, like classifyUA). */
export function aiAgentEntryOf(userAgent: string): AiAgentEntry | null {
  const ua = userAgent || "";
  return AI_AGENT_REGISTRY.find((e) => ua.includes(e.token)) ?? null;
}

/**
 * ai-sok B5 (dev-request 2026-09-24-ai-sok-bli-svaret-rfb): SQL twin of
 * aiAgentEntryOf for the rollup. A CASE over `column` that yields the FIRST
 * registry token occurring in it (registry order, case-sensitive like
 * String.includes, via instr()), else NULL. Run against session_id
 * (`${ipHash}:${UA}`); the hash part is hex and cannot contain a token.
 * Tokens are fixed literals from AI_AGENT_REGISTRY; quotes are escaped anyway.
 */
export function aiAgentTokenCaseSql(column: string): string {
  const whens = AI_AGENT_REGISTRY.map((e) => {
    const lit = "'" + e.token.replace(/'/g, "''") + "'";
    return `WHEN instr(${column}, ${lit}) > 0 THEN ${lit}`;
  }).join(" ");
  return `CASE ${whens} ELSE NULL END`;
}

/** Registry row for a stored token (rollup rows store the token only). */
export function aiAgentEntryByToken(token: string): AiAgentEntry | null {
  return AI_AGENT_REGISTRY.find((e) => e.token === token) ?? null;
}

/** aiAgents: page views per vendor and purpose. Sums to aiVendors (google/perplexity/other fold into `other` there). */
export interface AiAgentCounts { user: number; search: number; training: number }
export type AiAgents = Record<AiAgentVendor, AiAgentCounts>;
export const AI_AGENT_VENDORS: readonly AiAgentVendor[] = ["chatgpt", "claude", "perplexity", "google", "other"];
const PURPOSE_FIELD: Record<AiAgentPurpose, keyof AiAgentCounts> = { user_fetch: "user", search_index: "search", training: "training" };

export function emptyAiAgents(): AiAgents {
  return Object.fromEntries(
    AI_AGENT_VENDORS.map((v) => [v, { user: 0, search: 0, training: 0 }]),
  ) as AiAgents;
}

/**
 * Add `views` of one AI UA to `agents`. `group` is the UA's traffic group and
 * only decides the purpose of a UA with no registry row (a bucketed stored
 * ai_search / ai_crawler class): ai_search → user, otherwise training.
 */
export function addAiAgentViews(agents: AiAgents, userAgent: string, group: "ai_search" | "ai_crawler", views: number): void {
  const hit = aiAgentEntryOf(userAgent);
  if (hit) {
    agents[hit.vendor][PURPOSE_FIELD[hit.purpose]] += views;
    return;
  }
  agents[aiAssistantVendor(userAgent)][group === "ai_search" ? "user" : "training"] += views;
}

/** Add one aiAgents block into another (history aggregation). Tolerates a missing/partial source (old stored rows). */
export function mergeAiAgents(into: AiAgents, from: Partial<Record<AiAgentVendor, Partial<AiAgentCounts>>> | null | undefined): void {
  if (!from) return;
  for (const v of AI_AGENT_VENDORS) {
    const f = from[v];
    if (!f) continue;
    into[v].user += f.user ?? 0;
    into[v].search += f.search ?? 0;
    into[v].training += f.training ?? 0;
  }
}

/** Regex source matching any registry token (for botNameForUA); tokens escaped, registry order. */
export const AI_AGENT_TOKEN_ALTERNATION = AI_AGENT_REGISTRY
  .map((e) => e.token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

// ── Velocity heuristic ──────────────────────────────────────────────────────
// A browser UA proves nothing: on 2026-10-03 one session with an ordinary
// desktop-Chrome UA fetched 1,570 /produsent pages in 7.5 minutes and was
// counted as 1,570 "human" profile views. No person reads pages that fast,
// so a session above EITHER threshold is a scraper, whatever its UA says.
// Thresholds are strict (">"), and deliberately generous to real visitors.
export const SCRAPER_UNIQUE_PAGES_PER_10_MIN = 60;
export const SCRAPER_PRODUSENT_PAGES_PER_HOUR = 200;
// Burst rule (2026-11-15): short machine bursts slipped under both rules
// above — 8 of the 30 top "human" sessions in prod made >=10 page views
// within 60 s, the largest 47 views over 44 pages in 1 second. A person
// clicking through pages does not reach 10 views in a minute. This one is
// inclusive (">="): SCRAPER_BURST_VIEWS views in any SCRAPER_BURST_WINDOW_MS.
// It counts VIEWS, not distinct pages (a reload loop is a machine too).
export const SCRAPER_BURST_VIEWS = 10;
export const SCRAPER_BURST_WINDOW_MS = 60_000;

/** Per-session request-velocity aggregates (see getSessionVelocity in analytics-service.ts). */
export interface SessionVelocity {
  /** Distinct paths the session requested within one 10-minute window. */
  uniquePagesIn10Min: number;
  /** Distinct /produsent/* paths the session requested within one 60-minute window. */
  produsentPagesInHour: number;
  /**
   * Most page views (not distinct pages) the session made within one
   * SCRAPER_BURST_WINDOW_MS window. Optional: callers that do not compute it
   * leave it out and the burst rule does not apply to them.
   */
  viewsIn60s?: number;
}

/** Pure velocity rule — usable wherever per-session aggregates exist. */
export function isVelocityScraper(v: SessionVelocity | null | undefined): boolean {
  if (!v) return false;
  return v.uniquePagesIn10Min > SCRAPER_UNIQUE_PAGES_PER_10_MIN
    || v.produsentPagesInHour > SCRAPER_PRODUSENT_PAGES_PER_HOUR
    || (v.viewsIn60s ?? 0) >= SCRAPER_BURST_VIEWS;
}

/**
 * Most entries of an ascending list of timestamps (ms) that fall within any
 * window of `windowMs` (inclusive at both ends). Two-pointer, O(n).
 */
export function maxViewsInWindow(sortedTs: readonly number[], windowMs: number = SCRAPER_BURST_WINDOW_MS): number {
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < sortedTs.length; hi++) {
    while (sortedTs[hi] - sortedTs[lo] > windowMs) lo++;
    if (hi - lo + 1 > best) best = hi - lo + 1;
  }
  return best;
}

// ── Client class stored at write time ───────────────────────────────────────
// dev-request 2026-10-13-statistikk-riktig-for-investorer, S1. A human
// session_id no longer carries the raw UA (it holds a device bucket and a
// hash, see sessionIdFor in analytics-service.ts), so classifying a stored row
// from its session_id alone cannot see a fake-stale-Chrome scanner UA any more.
// trackPageView therefore stores the class of the FULL UA in
// analytics_page_views.client_class; readers prefer it and fall back to the
// session_id for rows written before the column existed.

/** classifyUA's buckets plus 'scanner' (a fake-stale-Chrome UA). */
export type ClientClass = TrafficCategory | "scanner";

const CLIENT_CLASSES: readonly string[] = [
  "human", "ai_search", "ai_crawler", "search_engine", "seo_bot", "social", "dev", "other_bot", "scanner",
];

/** Class of a full User-Agent string, as stored at write time. */
export function clientClassForUA(userAgent: string): ClientClass {
  const category = classifyUA(userAgent);
  if (category === "human" && isScannerUA(userAgent)) return "scanner";
  return category;
}

/** True when a session_id's UA part is a browser's device bucket + hash (sessionIdFor), not a raw UA. */
function isBucketedSessionUa(ua: string): boolean {
  return /^(mobile|tablet|desktop):[0-9a-z]+$/i.test(ua);
}

/**
 * A stored row's client class. The write-time `client_class` is used when
 * valid for bucketed (human-looking) sessions, whose session_id no longer
 * carries the UA (or has none at all), and for the owner override `dev`. Bot sessions keep the raw
 * UA in session_id, so they are classified with today's rules: new patterns
 * (e.g. Claude-SearchBot) then apply retroactively to stored rows. Legacy rows
 * without a stored class also fall back to the session_id.
 */
export function storedClientClass(sessionId: string, clientClass: string | null | undefined): ClientClass {
  const ua = uaFromSessionId(sessionId || "");
  if (clientClass && CLIENT_CLASSES.includes(clientClass)) {
    if (clientClass === "dev" || !ua || isBucketedSessionUa(ua)) return clientClass as ClientClass;
  }
  return clientClassForUA(ua);
}

/**
 * Classify a session by its session_id. Callers that know the session hit
 * scanner probe paths (SCANNER_PATH_PATTERNS) pass { scannerPaths: true } to
 * fold it into 'scanner'; callers that have the session's velocity
 * aggregates pass { velocity } to fold a scraper into 'scraper'. Mirrors
 * routes/analytics.ts's precedence: a named bot/dev UA stays in its own
 * bucket; 'scanner'/'scraper' only claim sessions that would otherwise pass
 * as human.
 */
export function classifySession(
  sessionId: string,
  opts?: { scannerPaths?: boolean; velocity?: SessionVelocity | null }
): SessionCategory {
  const ua = uaFromSessionId(sessionId);
  const category = classifyUA(ua);
  if (category === "human" && (isScannerUA(ua) || opts?.scannerPaths)) {
    return "scanner";
  }
  if (category === "human" && isVelocityScraper(opts?.velocity)) {
    return "scraper";
  }
  return category;
}
