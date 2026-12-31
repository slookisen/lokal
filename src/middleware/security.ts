import baseRateLimit, { ipKeyGenerator, type Options as RateLimitOptions } from "express-rate-limit";
import { isTestmiljo } from "../testmiljo/guard";

// Testmiljø (src/testmiljo): every local request comes from 127.0.0.1, so a tester
// would hit the per-IP ceilings (10 owner logins an hour) within minutes. The
// limiters below are skipped there unless TESTMILJO_RATE_LIMITS=on. isTestmiljo()
// is false in production, so nothing changes there.
function testmiljoSkipsRateLimits(): boolean {
  return isTestmiljo() && process.env.TESTMILJO_RATE_LIMITS !== "on";
}
function rateLimit(options: Partial<RateLimitOptions>): ReturnType<typeof baseRateLimit> {
  const ownSkip = options.skip;
  return baseRateLimit({
    ...options,
    skip: (req, res) => testmiljoSkipsRateLimits() || (ownSkip ? ownSkip(req, res) : false),
  });
}
import helmet from "helmet";
import { Request, Response, NextFunction } from "express";

// ─── CORS ────────────────────────────────────────────────────
// Fix #8: Restrict to known origins instead of reflecting all.
// Allowed origins include our own surfaces PLUS the AI platforms that
// connect to /mcp over Streamable HTTP from a browser context
// (Claude.ai, ChatGPT). Without these, browser-initiated MCP
// connections fail CORS preflight.
export const corsOptions = {
  origin: [
    "https://rettfrabonden.com",
    "https://www.rettfrabonden.com",
    "https://lokal.fly.dev",
    "https://claude.ai",
    "https://www.claude.ai",
    "https://chatgpt.com",
    "https://chat.openai.com",
    ...(process.env.NODE_ENV !== "production" ? ["http://localhost:3000"] : []),
  ],
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-API-Key",
    "X-Admin-Key",
    "X-Claim-Token",
    // MCP Streamable HTTP (spec 2025-06-18) — session + version headers
    "Mcp-Session-Id",
    "Mcp-Protocol-Version",
    // MCP 2026-07-28 — a request names its method and tool in the headers too
    "Mcp-Method",
    "Mcp-Name",
    // SSE resumption for Streamable HTTP long-lived responses
    "Last-Event-ID",
  ],
  // Expose MCP headers so browser clients can read them from responses
  exposedHeaders: ["Mcp-Session-Id", "Mcp-Protocol-Version"],
};

// ─── Security headers (Helmet) ───────────────────────────────
// Fix #9: Enable CSP with sensible defaults
//
// dev-request 2026-06-25-platform-contact-surface, slice CSP: the /kontakt
// form on all three sites (rettfrabonden.com, opplevagent.no,
// finn-tannlege.com — one policy, set here for every host) loads Cloudflare
// Turnstile from https://challenges.cloudflare.com/turnstile/v0/api.js, and
// the widget runs in an iframe from that same origin. With script-src
// 'self' 'unsafe-inline' and frame-src 'none' the browser blocked both, no
// token was ever produced, and /api/contact (fail-closed) answered 403
// captcha_failed to every visitor. Cloudflare's CSP reference for Turnstile
// lists exactly this origin in script-src and frame-src.
//
// connect-src carries the same origin too: when a challenge fails, the
// Turnstile script reports the error with a fetch to
// https://challenges.cloudflare.com/cdn-cgi/challenge-platform/…, and prod's
// console showed connect-src 'self' https://rettfrabonden.com blocking it.
// Same origin, same pages and hosts as script-src / frame-src (one policy for
// every host); nothing else in connect-src changes.
const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

export const securityHeaders = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", TURNSTILE_ORIGIN],  // inline: SEO scripts; Turnstile: /kontakt
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", "https://rettfrabonden.com", TURNSTILE_ORIGIN],  // Turnstile: its error report on a failed challenge
      frameSrc: [TURNSTILE_ORIGIN],  // the Turnstile widget iframe; no other frame is allowed
      objectSrc: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,  // needed for cross-origin images
  crossOriginResourcePolicy: { policy: "cross-origin" },  // needed for MCP/A2A API access
});

// ─── Max request body size ───────────────────────────────────
export const MAX_REQUEST_SIZE = "1mb";

// ─── Input sanitization ──────────────────────────────────────
// Fix #10: Deep sanitization of nested objects/arrays
//
// dev-request 2026-10-17-integrasjonstest-oppfolging, slice I-L: the three
// strippers in stripOnce() used to run ONCE. Each of them deletes text, and a
// deletion can glue the two halves of a pattern back together — `javascript:`
// goes last, so `onjavascript:error=` came out as `onerror=` and
// `javajavascript:script:` as `javascript:`. sanitizeString() therefore
// repeats the SAME pass until the string stops changing. What a pass removes
// is deliberately NOT widened (a broader filter corrupted stored data, see the
// 2026-08-08 notes in stripOnce). Text the pass leaves alone still costs
// exactly one pass; text that loses something costs one extra pass to confirm
// it is stable. Escaping at output (escapeHtml / esc() on every surface) is
// the real defence; this filter is a second layer.
//
// Bound: only a nested (rebuilt) pattern needs more than two passes, so a
// string that is STILL changing after SANITIZE_MAX_PASSES passes is dropped
// ("") — fail-closed. Returning it would hand back a rebuilt pattern, and
// looping on would let one 1 MB body buy tens of thousands of passes. It is
// dropped silently, like everything else this filter strips: a body can hold
// any number of such strings, so a log line per string would be a log flood.
export const SANITIZE_MAX_PASSES = 10;

/**
 * Same result as `s.replace(/<[^>]*>/g, "")`, in linear time. A "<" can only
 * start a match if some ">" follows it, so the "<"s after the LAST ">" never
 * match, and the regex runs on the text up to and including that ">" only.
 * Unbounded, every one of those "<"s re-scans the rest of the string (main
 * before I-L: 200 000 "<" blocked the event loop for ~17 s), and the fixpoint
 * loop would pay that again on every pass.
 */
function stripTags(s: string): string {
  const end = s.lastIndexOf(">") + 1;
  if (end === 0) return s;
  return s.slice(0, end).replace(/<[^>]*>/g, "") + s.slice(end);
}

/** One pass of the three strippers. I-L changes how often it runs, not what it removes. */
function stripOnce(s: string): string {
  return stripTags(s)                  // strip HTML tags
    // dev-request 2026-08-08-crm-html-sanitizer-oedelegger-utgaaende-epost:
    // the inline-event-handler pattern used to be /on\w+\s*=/gi, which
    // matches INSIDE ordinary words that merely contain "on" before an "="
    // — Norwegian text is full of them, so `sesong=` silently became `ses`
    // and `stasjon=1` became `stasj1`. \b anchors the match to a word
    // START, which is the only position a real HTML attribute can occupy
    // (`<a onclick=…>`, ` onerror=…`); an event handler never begins
    // mid-word, so nothing that was caught for a security reason stops
    // being caught.
    .replace(/\bon\w+\s*=/gi, "")      // strip inline event handlers
    .replace(/javascript:/gi, "");     // strip javascript: URIs
  // The two numeric/hex HTML-entity strippers that used to sit here are
  // deliberately GONE (same dev-request). They removed `&#39;`/`&#x27;`
  // from every string in every request body — legitimate text harvested
  // from producer websites included — while defending nothing on their
  // own: an entity is inert until something renders it, and every surface
  // that renders user data escapes at output (escapeHtml/epEscape). What
  // they actually did was corrupt stored data.
}

/** stripOnce() until the string is stable; "" if it still changes on pass SANITIZE_MAX_PASSES. */
function sanitizeString(s: string): string {
  let current = s;
  for (let pass = 0; pass < SANITIZE_MAX_PASSES; pass++) {
    const next = stripOnce(current);
    if (next === current) return current;
    current = next;
  }
  return "";
}

function sanitizeValue(value: any): any {
  if (typeof value === "string") {
    return sanitizeString(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeValue);
  }
  if (value && typeof value === "object") {
    const sanitized: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      sanitized[key] = sanitizeValue(value[key]);
    }
    return sanitized;
  }
  return value;
}

// ─── HTML-bearing fields, exempt from tag-stripping ──────────
// dev-request 2026-08-08-crm-html-sanitizer-oedelegger-utgaaende-epost.
//
// A few admin-key-gated endpoints take a field whose CONTRACT is HTML —
// `bodyHtml` on the CRM compose/reply routes is an operator-authored email
// body. Running it through sanitizeValue() removes the tags but keeps their
// text content, so a <style> block arrives as visible CSS prose and <br>
// glues neighbouring lines together. That is exactly what a producer-facing
// test send looked like in a real inbox on 2026-08-08.
//
// The allowlist is defined SERVER-side and keyed on (path prefix, field
// name): a request can never ask to skip sanitization, only land on a route
// that already declares one of its own fields as HTML. Everything else on
// the very same request — subject, bodyText, contactName — is sanitized
// exactly as before. The routes named here are all behind the admin key.
// `path` matches exactly; `pathPrefix` is for parameterized routes (a thread
// id sits in the middle) and matches only on a "/" boundary — so
// "/admin/crm/composer-anything" never inherits "/admin/crm/compose"'s
// exemption by accident.
const HTML_BEARING_FIELDS: ReadonlyArray<
  { path?: string; pathPrefix?: string; fields: readonly string[] }
> = [
  { path: "/admin/crm/compose", fields: ["bodyHtml"] },
  { pathPrefix: "/admin/crm/threads/", fields: ["bodyHtml"] },
];

/** The HTML-bearing field names declared for this request's path, if any. */
function htmlBearingFieldsFor(path: string): readonly string[] | null {
  const normalized = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  for (const entry of HTML_BEARING_FIELDS) {
    if (entry.path && normalized === entry.path) return entry.fields;
    if (entry.pathPrefix && normalized.startsWith(entry.pathPrefix)) return entry.fields;
  }
  return null;
}

export function sanitizeInput(req: Request, _res: Response, next: NextFunction) {
  if (req.body && typeof req.body === "object") {
    // req.path is the path WITHIN the mounted router; req.originalUrl carries
    // the full mount path the allowlist is written against. Query string is
    // irrelevant here, so compare against the path portion only.
    const fullPath = (req.originalUrl || req.url || "").split("?")[0];
    const exempt = htmlBearingFieldsFor(fullPath);
    if (exempt && !Array.isArray(req.body)) {
      // Preserve the exempt fields verbatim, sanitize everything else.
      const preserved = new Map<string, unknown>();
      for (const field of exempt) {
        if (typeof (req.body as Record<string, unknown>)[field] === "string") {
          preserved.set(field, (req.body as Record<string, unknown>)[field]);
        }
      }
      req.body = sanitizeValue(req.body);
      for (const [field, original] of preserved) {
        (req.body as Record<string, unknown>)[field] = original;
      }
    } else {
      req.body = sanitizeValue(req.body);
    }
  }
  next();
}

// ─── Rate Limiter shared config ─────────────────────────────
// `trust proxy` is true (set by installClientIp, src/index.ts): Express
// trusts EVERY hop, so req.ip — the default key of every limiter here — is
// the LEFT-most X-Forwarded-For entry. Fly's proxy appends to a client-sent
// X-Forwarded-For instead of overwriting it, so that entry is only the real
// client once middleware/client-ip.ts has rewritten the header from
// Fly-Client-IP (mode `enforce`); in `legacy` and `shadow` a client can
// still choose its own key (dev-request 2026-10-16-klient-ip-fra-fly-client-ip).
// express-rate-limit's ERR_ERL_PERMISSIVE_TRUST_PROXY check is static — it
// fires on `trust proxy` === true whatever the header holds — so it stays
// disabled; the guard is client-ip.ts and its tests.
const sharedValidate = { trustProxy: false } as const;

// ─── Consumer-key rate-limit differentiation ────────────────
// dev-request 2026-07-13-agent-identity-usage-ledger, slice 1 (L4,
// Daniel-authorized 2026-07-20). middleware/consumer-identity.ts attaches
// `req.consumerKeyId` when a request presents a valid, active, voluntary
// X-API-Key; a caller WITHOUT one leaves it undefined. express-rate-limit
// v8's `max` accepts a per-request function (installed version: 8.3.2,
// confirmed via package.json), which is the simplest correct mechanism here
// — no second limiter instance/store needed.
//
// Regression-critical: for a request with no consumerKeyId, this function
// returns EXACTLY `anonymousMax` — the same static number the limiter used
// before this change existed. Nothing about the anonymous path's rate-limit
// behavior changes; a keyed caller simply gets a materially higher ceiling.
export function keyedMax(anonymousMax: number, keyedMax: number) {
  return (req: Request): number => (req.consumerKeyId ? keyedMax : anonymousMax);
}

// ─── Rate Limiters ───────────────────────────────────────────

// General API limiter — raised to 300/15min for enrichment runs (200 agents × ~2 req each)
//
// PR-106: `/api/tannlege/*` is excluded via the `skip` callback below.
// The dental vertical has its own dedicated `dentalLimiter` (1000/15min)
// to support 3 parallel dental-agent-enrichment workers (~36 PUTs/min
// sustained). Without this skip, the lower general limit would still
// gate tannlege requests because both limiters would chain.
export const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // dev-request 2026-07-13-agent-identity-usage-ledger: a caller presenting
  // a valid, voluntary X-API-Key gets 3x the anonymous ceiling (900 vs 300).
  // Anonymous callers (no consumerKeyId) still get exactly 300 — unchanged.
  max: keyedMax(300, 900),
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  skip: (req) => {
    const fullPath = (req.baseUrl || "") + (req.path || "");
    return fullPath.startsWith("/api/tannlege");
  },
  message: { success: false, error: "For mange forespørsler. Prøv igjen senere." },
});

// PR-106: Dedicated limiter for /api/tannlege/* (dental vertical).
// Sized to fit 3 parallel dental-agent-enrichment workers doing the
// per-field-PUT model (~12-15 PUTs/min each = ~36-45/min combined),
// plus headroom for the verifier, orchestrator, and manual probes.
// 1000 per 15 minutes ≈ 66/min sustained.
//
// The dental admin endpoints already require an `X-Admin-Key` header,
// so the limiter exists only as a defence-in-depth quota, not as the
// primary auth boundary. Increasing it does not weaken auth.
export const dentalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "For mange forespørsler mot tannlege-API. Prøv igjen senere." },
});

// JSON-RPC limiter (agents are chatty, so more generous)
export const jsonRpcLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // dev-request 2026-07-13-agent-identity-usage-ledger: same keyed/anonymous
  // differentiation as generalLimiter above — 600 vs 200 for A2A/MCP traffic.
  max: keyedMax(200, 600),
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "For mange A2A-forespørsler. Prøv igjen senere." },
});

// Registration limiter — allows 50 per hour for scheduled agent discovery
// Previously 5/hour → 20/hour → now 50/hour for batch onboarding runs
export const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "Registreringsgrense nådd. Maks 50 registreringer per time." },
});

// Gårdssalg self-registration limiter — dev-request 2026-11-01-opplevagent-
// drikkeprodusent-selvregistrering, Spec C («egen IP-grense på
// registreringen, som registrationLimiter, i tillegg til generalLimiter»).
// Same shape as registrationLimiter above, its own instance and counter, with
// a far lower ceiling: this is a public, human-only HTML form (no batch
// onboarding runs use it), and every accepted POST does a live Brreg lookup
// and may create a hidden provider row. Mounted on POST /for-tilbydere/registrer
// only (routes/gardssalg-self-register.ts), after generalLimiter.
export const gardssalgSelfRegisterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "For mange registreringer fra denne adressen. Prøv igjen om en time." },
});

// «Produsentløftet» P4 (A2A dev-request 2026-12-15-produsentloftet-p4-sjekk-
// og-lavere-terskel-inn). Two public surfaces for people, each with its own
// counter:
//  - aiSjekkLimiter: GET /api/marketplace/agents/:id/ai-sjekk, the card shown
//    by the check on /selger. A person checks a handful of names. The route is
//    under /api, so generalLimiter counts it too.
//  - profileRequestLimiter: the POST of «Vi lager profilen for deg» and «Tips
//    oss om en produsent» (both sites). Same ceiling as the gårdssalg
//    self-registration form above. The only limiter on those routes.
export const aiSjekkLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "For mange oppslag fra denne adressen. Prøv igjen om en time." },
});

/**
 * Shopping planner (POST /api/marketplace/catalog/shopping-plan): one answer can
 * use up to 8 driving routes of a monthly allowance shared with /reise. A person
 * plans a handful of lists; generalLimiter counts the route too.
 */
export const shoppingPlanLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "For mange handlelister fra denne adressen. Prøv igjen om en time." },
});

export const profileRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "For mange innsendinger fra denne adressen. Prøv igjen om en time." },
  // The forms are sent by people: the route sets res.locals.profileRequestLimitPage
  // so the refusal is a page in the form's language with a way back. Anything
  // else that meets the limit gets the JSON message as before.
  handler: (_req, res, _next, options) => {
    const page = (res.locals as { profileRequestLimitPage?: unknown }).profileRequestLimitPage;
    if (typeof page === "function") { (page as (status: number) => void)(options.statusCode); return; }
    res.status(options.statusCode).json(options.message);
  },
});

// «Veien dit» (A2A dev-request 2026-12-25-veien-dit-kart-paa-profilene, S2):
// the two POST …/veien-dit addresses share this counter (routes/veien-dit-api.ts),
// after generalLimiter. Each accepted request can be one Mapbox call, and the
// month has 80 000 (mapbox-budget.ts): at 30 an hour one address can use
// 22 320 in a month, never all of it. A code, not a text.
export const veienDitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { feil: "for_mange" },
});

// Consumer API-key issuance limiter — dev-request
// 2026-07-13-agent-identity-usage-ledger, slice 1. Same generous shape as
// registrationLimiter above (anti-spam on a free, self-service, unauthenticated
// POST endpoint), not the anonymous data-path — see routes/consumer-keys.ts.
export const consumerKeyIssuanceLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "For mange nøkkel-utstedelser. Maks 50 per time." },
});

// RFB claim-request limiter — decision 11=A (dev-request
// 2026-10-17-rfb-claim-verifisering-mot-kjent-kontakt): per IP on
// POST /api/marketplace/agents/:id/claim, mounted on that route
// (routes/marketplace.ts) and on …/claim/resend (K1, dev-request
// 2026-11-01-rfb-kravflyt-tal-eiere-fra-e-post). Every request counts — a code send and an
// admin-queue entry alike — so one IP can neither mail many producers nor
// flood the queue. The limits that must hold also while this IP key can be
// chosen by the client (see sharedValidate above) live in knowledge-service.ts
// requestClaim: 1 code per profile per 24 h, a platform-wide hourly cap on
// code sends, a few open admin-queue entries per profile and a platform-wide
// hourly cap on new queue entries (claimLimits).
export const rfbClaimRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "For mange eierkrav fra denne adressen. Prøv igjen om en time." },
});

// Search limiter
export const searchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "For mange søk. Prøv igjen senere." },
});

// Fix #6: Strict rate limiter for destructive admin endpoints
export const adminLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 500, // Raised from 100 — admin endpoints require X-Admin-Key anyway, need room for 200-agent enrichment runs
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  message: { success: false, error: "Admin rate limit nådd. Maks 100 admin-operasjoner per time." },
});

// ─── Cart wishes / submit limiter ────────────────────────────
// dev-request 2026-09-16-handleliste-med-produsentvalg-og-bestillingsflyt,
// Slice 1: the anonymous cart's wishes + submit endpoints can trigger a
// real outbound side effect (a seller-notification email for opt-in
// producers, and a contact-handoff message surfaced to the caller) from an
// unauthenticated, token-only POST — the same "open form → spam" shape
// registrationLimiter/consumerKeyIssuanceLimiter already defend against on
// their own endpoints, reused here rather than inventing a new mechanism.
// Keyed on IP + the caller's own cart capability token (buyer_ref) — not
// IP alone — so a single IP juggling many buyer_refs, or one buyer_ref
// hopping IPs (mobile networks), is still bounded on the OTHER dimension.
// ipKeyGenerator() (not raw req.ip) is required by express-rate-limit v8+
// for a custom keyGenerator to normalize IPv6 addresses safely — see its
// own runtime warning if this is skipped.
function cartBuyerRefKey(req: Request): string {
  const hdr = req.headers["x-cart-token"];
  const headerToken = Array.isArray(hdr) ? hdr[0] : hdr;
  const bodyRef = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>)["buyer_ref"] : undefined;
  const ref = headerToken || (typeof bodyRef === "string" ? bodyRef : "");
  return `${ipKeyGenerator(req.ip ?? "")}:${ref}`;
}

export const cartWishesLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: sharedValidate,
  keyGenerator: cartBuyerRefKey,
  message: { success: false, error: "For mange forespørsler. Prøv igjen om litt." },
});

// ─── AI-crawler allowlist ─────────────────────────────────────
// Cloudflare WAF rules may block unknown bots on finn-tannlege.com and
// other domains. This middleware runs before any rate-limiter and marks
// requests from known AI crawlers so downstream scrape-hardening can
// let them through. We only allow the safe, read-only paths:
// llms.txt, sitemap.xml, robots.txt, /.well-known/*, and the public
// SSR pages (GET with no sensitive parameters).
//
// PII-redaction and abusive-scraper blocking (anything NOT in this UA
// list) are unaffected — this is an explicit allowlist, not "allow all".

const AI_CRAWLER_UAS = [
  "gptbot",
  "oai-searchbot",
  "chatgpt-user",
  "perplexitybot",
  "claudebot",
  "anthropic-ai",
  "google-extended",
  "googlebot",
  "bingbot",
  "applebot",
];

// Paths that AI crawlers are always permitted to reach.
const AI_SAFE_PATHS = [
  "/llms.txt",
  "/llms-full.txt",
  "/sitemap.xml",
  "/robots.txt",
];

function isAiCrawler(ua: string): boolean {
  const lower = ua.toLowerCase();
  return AI_CRAWLER_UAS.some((bot) => lower.includes(bot));
}

function isAiSafePath(path: string): boolean {
  if (AI_SAFE_PATHS.includes(path)) return true;
  if (path.startsWith("/.well-known/")) return true;
  return false;
}

export function aiCrawlerAllowlist(req: Request, res: Response, next: NextFunction) {
  const ua = req.headers["user-agent"] || "";
  if (req.method === "GET" && isAiCrawler(ua) && isAiSafePath(req.path)) {
    // Signal to any downstream middleware / rate-limiter that this is a
    // trusted AI crawler on a read-only path — skip blocking.
    (req as any).isAiCrawler = true;
    res.setHeader("X-Robots-Tag", "all");
  }
  next();
}
