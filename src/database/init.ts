import Database from "better-sqlite3";
import path from "path";
import { ensureProfileTranslationsSchema } from "../services/profile-translations";
import { ensureClaimBannerClicksSchema } from "../services/claim-banner-clicks";
import { publicListableSql } from "../services/agent-visibility";
import { poolLinkFreshnessSql } from "../services/rfb-outreach-listing-pool";
import { ensureAgentsNameFts } from "../services/name-search-fts";
import { ensureOwnerReportSendsSchema } from "../services/owner-report-ledger";

// ─── Database Initialization ─────────────────────────────────
// SQLite is the right call for phase 1-3:
//   - Zero infrastructure (one file, no Docker, no cloud)
//   - 2000+ qps with joins (we need <100)
//   - Persistent — data survives restart (Gap 1 fixed)
//   - SQL is SQL — migration to PostgreSQL is schema 1:1
//
// The DB file lives at ./data/lokal.db relative to project root.
// In production, this path would be configurable via env.

// DB path: use env var, or ./data/lokal.db relative to project root.
// On Windows mounted filesystems, WAL mode may not work — we detect and fallback.
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "../../data/lokal.db");

let db: Database.Database;

// Test-only: inject an in-memory DB so unit tests can run without touching prod.
// Never call this from production code paths.
export function __setDbForTesting(injected: Database.Database): void {
  db = injected;
}

// Test-only: run the full production schema initialization (CREATE TABLE …,
// migrations, VIEWs) on an injected in-memory DB. `getDb()` only calls
// initSchema when the module-level `db` is null, so a test that injects its own
// DB via __setDbForTesting must call this to actually create the tables.
// Never call from production code.
// Test-only companion to __setDbForTesting: returns whatever handle the
// singleton currently holds (null if none has been opened/injected yet), so a
// suite that swaps in its own in-memory DB can put the previous one back when
// it finishes. Without this a swapping suite leaves the singleton pointing at
// its own throwaway DB for every block that runs after it.
// Never call from production code.
export function __peekDbForTesting(): Database.Database | null {
  return db;
}

export function __initSchemaForTesting(injected: Database.Database): void {
  initSchema(injected);
}

// Test-only: pin the singleton to a FRESH, schema-initialised in-memory DB for
// the duration of one test harness and hand back the restore. Composes the
// three seams above (peek → set → initSchema) into the one shape every
// harness that exercises a main-db-gated route needs — since dev-request
// 2026-09-02-experiences-skrivepause-catalog-hidden-og-rapportspraak every
// apply:true admin write route under /api/opplevelser reads
// `enrichment_write_pause` off THIS singleton (fail-closed), so a harness that
// runs after another block left the singleton on a closed throwaway handle
// would otherwise see 423s. The restore puts back whatever was there before
// (null → the next getDb() reopens the real file, i.e. the pristine state).
// Never call from production code.
export function __pinInMemoryDbForTesting(): () => void {
  const prev = db;
  const pinned = new Database(":memory:");
  pinned.pragma("journal_mode = DELETE");
  pinned.pragma("foreign_keys = OFF");
  initSchema(pinned);
  db = pinned;
  return () => {
    // Re-entrancy-safe: only put `prev` back if the singleton is STILL our
    // pinned handle. If another block pinned/injected after us (top-level
    // harness blocks in tests/test.ts run concurrently unless chained), a
    // blind `db = prev` would clobber their handle — and closing ours while
    // they hold it as THEIR `prev` would leave them restoring to a closed DB.
    // So when we are no longer current we neither restore nor close (an
    // in-memory handle leaking for the remainder of the process is harmless).
    if (db !== pinned) return;
    db = prev;
    try { pinned.close(); } catch { /* already closed */ }
  };
}

// Test-only: make getDb() ITSELF throw on its next invocations (until reset
// with null). Needed to prove a guard receives the ACCESSOR as a thunk rather
// than an eagerly-evaluated handle — a handle whose prepare() throws cannot
// tell the two apart, because by then getDb() has already returned. Never
// call from production code.
let dbAccessorFailureForTesting: Error | null = null;
export function __setDbAccessorFailureForTesting(err: Error | null): void {
  dbAccessorFailureForTesting = err;
}

export function getDb(): Database.Database {
  if (dbAccessorFailureForTesting) throw dbAccessorFailureForTesting;
  if (!db) {
    // Ensure data directory exists
    const dir = path.dirname(DB_PATH);
    const fs = require("fs");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    db = new Database(DB_PATH);

    // Performance tuning:
    // Try WAL mode first (best perf), fall back to DELETE if filesystem doesn't support it
    try {
      db.pragma("journal_mode = WAL");
      // Cap the -wal file left on disk after a checkpoint (64 MB).
      db.pragma("journal_size_limit = 67108864");
    } catch {
      console.log("⚠️  WAL mode not supported on this filesystem, using DELETE journal mode");
      db.pragma("journal_mode = DELETE");
    }
    db.pragma("synchronous = NORMAL");
    db.pragma("cache_size = -64000");
    db.pragma("foreign_keys = ON");

    initSchema(db);
  }
  return db;
}

// Shared content-depth predicate for the `outreach_ready_pool` VIEW (defined
// inside initSchema below) and every other query that must agree with it on
// what counts as "enough content to email a producer about their own
// profile" — dev-request 2026-09-02-rfb-pool-view-rich-vs-partial (Daniel
// option A, 2026-09-02). Mirrors computeKvalitetsGate's `content_threshold`
// (src/agents/lokal-agent-verifier.ts) — about>=80 OR products>=3 — verbatim;
// do not hand-edit one without the other. `k` must alias `agent_knowledge` in
// the query that interpolates this (matches the VIEW's own join alias).
// Consumed via template-literal interpolation, same convention as
// PUBLISH_GATE_SQL (src/services/experience-store.ts): admin-outreach-pool.ts
// imports and ANDs this into `funnelBase` so the stats funnel never drifts
// from the VIEW; lokal-agent-verifier.ts's `nowInPool` mirrors the identical
// boolean in JS via computeKvalitetsGate's own `content_threshold` output
// (same about/products inputs), rather than importing this SQL string.
//
// json_valid() GUARD (fix-up on PR #796, independent-reviewer finding):
// `agent_knowledge.products` has no JSON validation at the schema level (no
// CHECK constraint, no trigger) and is written by 100+ files, so a malformed
// value is realistic, not hypothetical. SQLite's json_array_length() throws
// a hard "malformed JSON" error on a non-JSON string, and — empirically
// verified against better-sqlite3 (12.8.0) / SQLite 3.51.3, not merely
// reasoned about — a bare `OR json_array_length(...)` does NOT reliably
// avoid that: SQLite's boolean short-circuiting is context-dependent, so the
// fix must specifically be validated in the WHERE-clause context this
// constant is actually used in (the outreach_ready_pool VIEW's WHERE, and
// funnelBase's WHERE in admin-outreach-pool.ts) — both AND ${POOL_CONTENT_
// THRESHOLD_SQL} into a WHERE clause, never a SELECT result-column list.
// Confirmed empirically there: `json_valid(COALESCE(k.products,'[]')) AND
// json_array_length(COALESCE(k.products,'[]')) >= 3`, filtered via WHERE,
// DOES short-circuit — json_array_length is never reached when json_valid
// is 0 — so a malformed row fails content_threshold safely (excluded, not a
// crash) and does not take the whole VIEW down for every other row. NOTE:
// this guard is WHERE-clause-safe specifically; if this constant is ever
// interpolated into a SELECT result-column expression instead (not a WHERE
// predicate), re-verify empirically first — result-column AND does not
// short-circuit the same way in this SQLite build.
export const POOL_CONTENT_THRESHOLD_SQL =
  "(length(COALESCE(k.about,'')) >= 80 OR (json_valid(COALESCE(k.products,'[]')) AND json_array_length(COALESCE(k.products,'[]')) >= 3))";

// Pure TS mirror of POOL_CONTENT_THRESHOLD_SQL above, for callers that check
// an already-fetched row in-process instead of interpolating raw SQL — e.g.
// coreEligibilityCheck's defense-in-depth re-verification in
// admin-outreach-candidates.ts (dev-request 2026-09-05-orch-pr-1-
// coreeligibility-partial), which re-checks a row's core eligibility without
// re-querying the VIEW. MUST stay logically equivalent to
// POOL_CONTENT_THRESHOLD_SQL — same thresholds (about>=80, products>=3) and
// the same "malformed products JSON => excluded, not a crash" behavior as the
// SQL's json_valid() guard (a JSON.parse failure here is treated as an empty
// products list, exactly like json_valid()=0 short-circuits the SQL's
// json_array_length() call). Do not hand-edit one without the other.
export function isContentQualified(row: {
  about?: string | null;
  products?: string | unknown[] | null;
}): boolean {
  const aboutLen = (row.about || "").length;
  if (aboutLen >= 80) return true;

  let products: unknown[] = [];
  if (Array.isArray(row.products)) {
    products = row.products;
  } else if (typeof row.products === "string" && row.products.length > 0) {
    try {
      const parsed = JSON.parse(row.products);
      if (Array.isArray(parsed)) products = parsed;
    } catch {
      products = []; // malformed JSON -> excluded, mirrors json_valid() guard
    }
  }
  return products.length >= 3;
}

// Own-platform-domain exclusion for the `outreach_ready_pool` VIEW (dev-
// request 2026-09-22-telefon-css-js-identifikator-falske-positiver, point 4)
// — a permanent WHERE-clause condition, not a one-off cleanup: an agent
// whose "homepage" is actually rettfrabonden.com itself (a data bug, never a
// real producer's own site — see admin-agents-url-write.ts's
// isPlatformOwnedHost / admin-domain-coherence.ts's OWN_PLATFORM_DOMAINS,
// the two existing WRITE-time guards for the same class of bug) must never
// be marketing-emailed as if it were a genuine third-party producer.
//
// `homepage_url` here is the SAME concept every other call site already
// computes — COALESCE(NULLIF(TRIM(k.website),''), NULLIF(TRIM(a.url),'')),
// e.g. admin-knowledge.ts / admin-homepage-provenance-cohort.ts /
// admin-pool-blocker-explain.ts / marketplace.ts's own
// `COALESCE(k.website, a.url) AS homepage_url` — `k`/`a` must alias
// `agent_knowledge`/`agents` in the query that interpolates this, same
// requirement as POOL_CONTENT_THRESHOLD_SQL above.
//
// A plain substring LIKE (not a hostname-boundary parse) is deliberate here:
// SQLite has no built-in URL parser and this codebase registers no REGEXP
// function (verified — no db.function() call anywhere in this file), so a
// precise host-only match would need a JS-side re-check anyway. A producer
// domain merely CONTAINING the literal string "rettfrabonden.com" (as
// opposed to a real subdomain/path of it, which this also correctly
// matches) is not a realistic false-positive this pool has ever seen, and
// would itself be suspicious enough to warrant manual review rather than
// automated outreach — so the small extra strictness this trades away is an
// acceptable, documented judgment call, same spirit as the other simple
// LIKE-based guards already in this file (e.g. the field_provenance
// homepage-marker checks a few hundred lines below).
export const POOL_OWN_PLATFORM_DOMAIN_EXCLUSION_SQL =
  "LOWER(COALESCE(NULLIF(TRIM(k.website), ''), NULLIF(TRIM(a.url), ''), '')) NOT LIKE '%rettfrabonden.com%'";

// Pure TS mirror of POOL_OWN_PLATFORM_DOMAIN_EXCLUSION_SQL above, for callers
// that check an already-fetched row in-process. MUST stay logically
// equivalent — do not hand-edit one without the other (same discipline as
// isContentQualified/POOL_CONTENT_THRESHOLD_SQL above).
export function isOwnPlatformHomepage(row: {
  website?: string | null;
  url?: string | null;
}): boolean {
  const homepageUrl = (row.website && row.website.trim()) || (row.url && row.url.trim()) || "";
  return homepageUrl.toLowerCase().includes("rettfrabonden.com");
}

// ─── Retail-shop gate for the `outreach_ready_pool` VIEW ─────────────────────
// dev-request 2026-10-01-rfb-butikker-i-outreach-poolen (Daniel live
// 2026-10-01). `agents.business_type` marks what kind of business a row is
// ('producer' | 'farm_shop' | 'retail_shop' | 'cafe'; NULL = unmarked =
// untouched by this gate, exactly like before). Only 'retail_shop' is gated:
// a producer's own farm shop ('farm_shop') and ordinary producers (NULL /
// 'producer') are NEVER affected. `agents.retail_focus` ('frukt_gront' |
// 'fisk' | 'kjott' | 'annet') says what a retail_shop sells.
//
// A retail_shop is outreach-eligible ONLY when BOTH hold:
//   (a) retail_focus IN ('frukt_gront', 'fisk', 'kjott'). Independent fish
//       shops ('fisk') and butchers ('kjott') were added by dev-request
//       2026-11-15-rfb-butikkregel-fisk-og-kjott (slice E1, Daniel-authorized);
//       'annet' stays OUT. Any further focus must be added here explicitly.
//   (b) the profile passes the quality gate: about >= 150 chars AND the `about`
//       field has a 'homepage' provenance record (own site), AND >= 3 products,
//       AND the about text describes the business as a shop (butikk /
//       kolonial / dagligvare).
//
// Named reasons (pool-blocker-explain): retail_shop_not_eligible (fails a),
// retail_profile_not_ready (passes a, fails b). `k`/`a` must alias
// agent_knowledge/agents. WHERE-clause use only; CASE guards make malformed
// JSON in field_provenance/products fail the gate safely (excluded, no crash).
export const RETAIL_SHOP_FOCUS_ALLOWED = ["frukt_gront", "fisk", "kjott"] as const;
export const RETAIL_SHOP_MIN_ABOUT_CHARS = 150;
export const RETAIL_SHOP_MIN_PRODUCTS = 3;
const RETAIL_SHOP_ABOUT_LIKE = [
  "%butikk%",
  "%kolonial%",
  "%dagligvare%",
];

export const POOL_RETAIL_SHOP_PROFILE_READY_SQL =
  `(length(COALESCE(k.about,'')) >= ${RETAIL_SHOP_MIN_ABOUT_CHARS}` +
  ` AND CASE WHEN json_valid(COALESCE(k.field_provenance,'{}')) THEN` +
  ` (COALESCE(json_extract(k.field_provenance,'$.about'),'') LIKE '%"source_type":"homepage"%'` +
  ` OR COALESCE(json_extract(k.field_provenance,'$.about'),'') LIKE '%"source":"homepage"%') ELSE 0 END` +
  ` AND CASE WHEN json_valid(COALESCE(k.products,'[]')) THEN json_array_length(COALESCE(k.products,'[]')) >= ${RETAIL_SHOP_MIN_PRODUCTS} ELSE 0 END` +
  ` AND (${RETAIL_SHOP_ABOUT_LIKE.map((l) => `LOWER(COALESCE(k.about,'')) LIKE '${l}'`).join(" OR ")}))`;

export const POOL_RETAIL_SHOP_GATE_SQL =
  `(COALESCE(a.business_type,'') != 'retail_shop'` +
  ` OR (COALESCE(a.retail_focus,'') IN (${RETAIL_SHOP_FOCUS_ALLOWED.map((f) => `'${f}'`).join(",")})` +
  ` AND ${POOL_RETAIL_SHOP_PROFILE_READY_SQL}))`;

// ─── outreach_ready_pool WHERE (shared) ──────────────────────────────────────
// dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-og-
// hanen, slice 4: the VIEW's WHERE clause, moved out of initSchema verbatim so
// the read-only listing preview (GET /admin/outreach-candidates/listing-
// source-preview) applies EXACTLY the same gates. `linkFreshnessSql` is the
// one part that varies: the VIEW passes poolLinkFreshnessSql() (the URL-probe
// clause, verbatim as before, unless RFB_OUTREACH_LISTING_SOURCE_ENABLED is
// "true" at boot); the preview passes listingPoolBranchSql(). The comments
// below are the VIEW's own. `a`/`k` alias agents/agent_knowledge.
export function outreachReadyPoolWhereSql(linkFreshnessSql: string): string {
  return `
        k.email IS NOT NULL
        AND k.email != ''
        AND a.umbrella_type IS NULL  /* Phase 5.11 A4.1: exclude umbrella agents from marketing outreach */
        /* dev-request 2026-09-09-outreach-profilkvalitet: a row could be
           'verified' with a fresh outreach-eligible URL probe and STILL have
           no actually-published /produsent/:slug page — nothing here checked
           that before. Reuses the SAME WO-17/role-gate predicate seo.ts's
           sitemap.xml generator and the /produsent/:slug route itself already
           enforce (routes/seo.ts's passesRoleGate + the is_active=1 filter
           marketplaceRegistry.getAgentBySlugIncludingUmbrellas applies)
           rather than inventing a new mechanism: is_active must be true, and
           — for a non-umbrella agent, which every row here already is per
           the umbrella_type filter above — either no role is set or it is
           explicitly 'producer', and the agent must not be sitting in
           first-line quarantine (is_vetted defaults to 1; NULL/1 both mean
           vetted, exactly as passesRoleGate treats it). A row failing any of
           these would 404 or render a "not found" page if a producer clicked
           through the outreach email. */
        AND a.is_active = 1
        AND (a.role IS NULL OR a.role = 'producer')
        AND (a.is_vetted IS NULL OR a.is_vetted = 1)
        /* dev-request 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt: the
           shared public-listability predicate (services/agent-visibility.ts) —
           the hidden test fixture is never an outreach target, and neither is
           a dental/experiences row that sits in agents (this is the RFB
           pool). catalog_hidden is added further down this function; SQLite
           resolves VIEW columns at query time, so the order is harmless. */
        AND ${publicListableSql("a", { ownerChoices: false })}
        AND k.verification_status = 'verified'
        AND k.enrichment_status IN ('rich','partial')
        AND ${POOL_CONTENT_THRESHOLD_SQL}
        /* dev-request 2026-09-22-telefon-css-js-identifikator-falske-positiver,
           point 4: an agent whose "homepage" is actually our OWN platform
           domain (rettfrabonden.com) is a data bug, never a real producer's
           site — never eligible for marketing outreach. See
           POOL_OWN_PLATFORM_DOMAIN_EXCLUSION_SQL's own comment above. */
        AND ${POOL_OWN_PLATFORM_DOMAIN_EXCLUSION_SQL}
        /* dev-request 2026-10-01-rfb-butikker-i-outreach-poolen: a row marked
           business_type='retail_shop' is out unless it is a fruit/veg, fish
           or meat shop (RETAIL_SHOP_FOCUS_ALLOWED) with an enriched,
           shop-describing profile. Producers and
           producer-run farm shops (business_type NULL/'producer'/'farm_shop')
           are untouched. See POOL_RETAIL_SHOP_GATE_SQL's comment above. */
        AND ${POOL_RETAIL_SHOP_GATE_SQL}
        AND 1=1  /* TODO Phase 5.10: AND a.removed_at IS NULL */
        /* PR-21 / WO-19 link freshness (URL probe), or — dev-request
           2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-og-hanen
           slice 4, only with RFB_OUTREACH_LISTING_SOURCE_ENABLED=true — the
           listing branch (services/rfb-outreach-listing-pool.ts). */
        AND ${linkFreshnessSql}
        /* P0-2026-07-11: email-keyed OR agent_id-keyed exclusion. Matching on
           recipient_email (the immutable address we emailed) makes suppression
           survive agent_id churn / duplicate producer rows — the same robust
           key the blocklist uses. agent_id kept for legacy rows lacking a
           recipient_email backfill. */
        AND NOT EXISTS (
          SELECT 1 FROM outreach_sent_log o
          /* Platform scope (dev-request 2026-07-27-crm-plattformadskillelse, steg 3
             precondition). This pool is the RFB outreach pool — its rows are agents
             in the RFB catalogue. An Opplevagent send resolves to the same producer
             by EMAIL, so without this line it would drop them out of RFB outreach
             for good: a silent under-send, where nothing errors and the producer
             simply stops being contacted.
             The 60-day cooldown in routes/crm.ts is deliberately NOT scoped this
             way — see the comment on outreach_sent_log.vertical_id. Suppressing a
             POOL is per-platform bookkeeping; not cold-mailing the same human twice
             is a courtesy that does not care which brand is on the envelope. */
          WHERE o.vertical_id = 'rfb'
            AND (o.agent_id = a.id
                 OR (o.recipient_email IS NOT NULL AND o.recipient_email = LOWER(k.email)))
        )
  `;
}

function provenanceHasHomepageSource(raw: unknown, field: string): boolean {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { return false; }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const val = (parsed as Record<string, unknown>)[field];
  let recs: unknown[] = [];
  if (Array.isArray(val)) recs = val;
  else if (val && typeof val === "object") {
    const w = (val as { sources?: unknown }).sources;
    recs = Array.isArray(w) ? w : [val];
  }
  return recs.some((r) => {
    if (!r || typeof r !== "object") return false;
    const o = r as Record<string, unknown>;
    return o.source_type === "homepage" || o.source === "homepage";
  });
}

/**
 * Pure TS mirror of POOL_RETAIL_SHOP_GATE_SQL, returning the NAMED blocker
 * (empty array = not blocked). MUST stay logically equivalent to the SQL — do
 * not hand-edit one without the other.
 */
export function retailShopPoolBlockers(row: {
  business_type?: string | null;
  retail_focus?: string | null;
  about?: string | null;
  products?: string | unknown[] | null;
  field_provenance?: string | null;
}): string[] {
  if ((row.business_type ?? "") !== "retail_shop") return [];
  if (!(RETAIL_SHOP_FOCUS_ALLOWED as readonly string[]).includes(row.retail_focus ?? "")) {
    return ["retail_shop_not_eligible"];
  }
  const about = row.about ?? "";
  let products: unknown[] = [];
  if (Array.isArray(row.products)) products = row.products;
  else if (typeof row.products === "string" && row.products.length > 0) {
    try {
      const p = JSON.parse(row.products);
      if (Array.isArray(p)) products = p;
    } catch { products = []; }
  }
  const lower = about.toLowerCase();
  const ready =
    about.length >= RETAIL_SHOP_MIN_ABOUT_CHARS &&
    provenanceHasHomepageSource(row.field_provenance ?? null, "about") &&
    products.length >= RETAIL_SHOP_MIN_PRODUCTS &&
    RETAIL_SHOP_ABOUT_LIKE.some((l) => lower.includes(l.replace(/%/g, "")));
  return ready ? [] : ["retail_profile_not_ready"];
}

// ─── Producer-profile view honesty (analytics_agent_views) ──────────────────
// humanAgentViewSql / LEGACY_AGENT_VIEW_SOURCE live in ./analytics-sql (a pure
// module the off-thread stats worker can import without this file) and are
// re-exported here unchanged for every existing importer.
export { humanAgentViewSql, LEGACY_AGENT_VIEW_SOURCE } from "./analytics-sql";

function initSchema(db: Database.Database): void {
  db.exec(`
    -- ════════════════════════════════════════════════════════════
    -- AGENTS: The core registry table
    -- Every producer, consumer, logistics agent lives here
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      provider TEXT NOT NULL,
      contact_email TEXT NOT NULL,
      url TEXT NOT NULL,
      version TEXT DEFAULT '1.0.0',
      role TEXT NOT NULL CHECK(role IN ('producer','consumer','logistics','quality','price-intel')),
      api_key TEXT UNIQUE NOT NULL,

      -- Location (nullable for non-geo agents)
      lat REAL,
      lng REAL,
      city TEXT,
      radius_km REAL,

      -- JSON arrays stored as TEXT (SQLite way)
      categories TEXT DEFAULT '[]',
      tags TEXT DEFAULT '[]',
      skills TEXT DEFAULT '[]',
      capabilities TEXT DEFAULT '{}',
      languages TEXT DEFAULT '["no"]',

      -- Trust & activity metrics
      trust_score REAL DEFAULT 0.5,
      is_active INTEGER DEFAULT 1,
      is_verified INTEGER DEFAULT 0,
      discovery_count INTEGER DEFAULT 0,
      interaction_count INTEGER DEFAULT 0,
      total_interactions INTEGER DEFAULT 0,
      avg_response_time_ms REAL,

      -- Timestamps
      created_at TEXT DEFAULT (datetime('now')),
      last_seen_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- LISTINGS: What's for sale right now
    -- The "live inventory" — timestamped, expiring, geo-located
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS listings (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      product_name TEXT NOT NULL,
      category TEXT,
      description TEXT,
      quantity REAL,
      unit TEXT,
      price_per_unit REAL,
      currency TEXT DEFAULT 'NOK',
      is_organic INTEGER DEFAULT 0,
      image_url TEXT,
      available_from TEXT DEFAULT (datetime('now')),
      expires_at TEXT,
      delivery_options TEXT DEFAULT '[]',

      -- Can override agent location (e.g. different pickup spot)
      lat REAL,
      lng REAL,

      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- TASKS: A2A task lifecycle (Gap 7 fix)
    -- submitted → working → input-required → completed → failed
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      consumer_agent_id TEXT,
      method TEXT NOT NULL,
      params TEXT,
      status TEXT DEFAULT 'submitted' CHECK(status IN ('submitted','working','input-required','completed','failed','canceled')),
      result TEXT,
      error TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- CHAIN_PRICES: Supermarket price comparison data
    -- "Your tomatoes are 22% cheaper than Rema 1000"
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS chain_prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_name TEXT NOT NULL,
      chain TEXT NOT NULL,
      price_per_unit REAL NOT NULL,
      unit TEXT DEFAULT 'kg',
      currency TEXT DEFAULT 'NOK',
      is_organic INTEGER DEFAULT 0,
      scraped_at TEXT DEFAULT (datetime('now')),
      UNIQUE(product_name, chain, is_organic)
    );

    -- ════════════════════════════════════════════════════════════
    -- INTERACTIONS: Every time an agent touches Lokal
    -- This is the foundation for analytics, billing, and trust
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS interactions (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK(type IN ('search','discover','register','view','message','transaction')),
      agent_id TEXT,                          -- who initiated (null = anonymous)
      query TEXT,                             -- what they asked for
      result_count INTEGER DEFAULT 0,        -- how many results returned
      matched_agent_ids TEXT DEFAULT '[]',    -- JSON array of matched agent IDs
      metadata TEXT DEFAULT '{}',            -- extra context (parsed query, filters, etc.)
      ip_hash TEXT,                           -- privacy-safe requester fingerprint
      duration_ms INTEGER,                   -- how long the request took
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- CONVERSATIONS: Agent-to-agent dialogue sessions
    -- Lokal is the operator — we broker the conversation
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      buyer_agent_id TEXT,                   -- who's looking to buy (or NULL for anonymous)
      seller_agent_id TEXT REFERENCES agents(id),
      status TEXT DEFAULT 'open' CHECK(status IN ('open','negotiating','accepted','completed','expired','cancelled')),
      query_text TEXT,                       -- original search that started this
      task_id TEXT REFERENCES tasks(id),     -- linked A2A task
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- MESSAGES: Individual messages within a conversation
    -- The "chat log" between buyer and seller agents
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_role TEXT NOT NULL CHECK(sender_role IN ('buyer','seller','system')),
      sender_agent_id TEXT,
      content TEXT NOT NULL,                 -- the actual message
      message_type TEXT DEFAULT 'text' CHECK(message_type IN ('text','offer','accept','reject','info')),
      metadata TEXT DEFAULT '{}',            -- price info, product details, etc.
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- AGENT_METRICS: Aggregated performance per agent
    -- Powers seller dashboards and social proof
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS agent_metrics (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      times_discovered INTEGER DEFAULT 0,    -- shown in search results
      times_contacted INTEGER DEFAULT 0,     -- conversation started
      times_chosen INTEGER DEFAULT 0,        -- deal completed
      total_revenue_nok REAL DEFAULT 0,      -- sum of completed transactions
      avg_response_time_ms REAL,
      repeat_buyer_count INTEGER DEFAULT 0,  -- unique buyers who came back
      last_interaction_at TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- AGENT_KNOWLEDGE: Enriched public info for each agent
    -- "Google My Business" for food agents — auto-populated from
    -- public sources, upgraded when sellers claim their agent.
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS agent_knowledge (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,

      -- Basic public info
      address TEXT,                        -- Street address
      postal_code TEXT,
      website TEXT,                         -- Official website
      phone TEXT,
      email TEXT,                           -- Public contact email

      -- Opening hours (JSON: [{day:"mon",open:"09:00",close:"17:00"},...])
      opening_hours TEXT DEFAULT '[]',

      -- What they sell (JSON: [{name:"Tomater",category:"vegetables",seasonal:true,months:[6,7,8,9]},...])
      products TEXT DEFAULT '[]',

      -- Rich description from public sources
      about TEXT,                           -- Long-form description
      specialties TEXT DEFAULT '[]',        -- JSON array: ["Økologiske grønnsaker", "Gårdsost"]
      certifications TEXT DEFAULT '[]',     -- JSON array: ["Debio", "Nyt Norge"]
      payment_methods TEXT DEFAULT '[]',    -- JSON array: ["Vipps", "Kontant", "Kort"]
      delivery_options TEXT DEFAULT '[]',   -- JSON array: ["Henting på gård", "REKO-ring"]

      -- Social proof from public sources
      google_rating REAL,                  -- Google Maps rating (1-5)
      google_review_count INTEGER,
      tripadvisor_rating REAL,
      external_reviews TEXT DEFAULT '[]',  -- JSON: [{source:"Google",text:"...",rating:5}]

      -- Images (JSON array of URLs — empty until seller uploads)
      images TEXT DEFAULT '[]',

      -- Data provenance
      data_source TEXT DEFAULT 'auto',     -- 'auto' | 'owner' | 'hybrid'
      auto_sources TEXT DEFAULT '[]',      -- JSON: ["google_maps","bondensmarked.no","rekonorge.no"]
      last_enriched_at TEXT,               -- When auto-enrichment last ran
      owner_updated_at TEXT,               -- When owner last made changes

      -- External links (JSON: [{label:"Facebook",url:"https://...",type:"facebook"},{label:"Neste marked",url:"...",type:"info"}])
      external_links TEXT DEFAULT '[]',

      -- Future: seller preferences (v2 — NL responses, target groups)
      preferences TEXT DEFAULT '{}',       -- JSON: reserved for seller customization

      -- homepage-content-refresh: when the refresh last ATTEMPTED this row (any
      -- outcome, apply runs only). Rotation key for the auto-select; NOT a
      -- "got new data" signal (updated_at stays untouched by it).
      homepage_content_checked_at TEXT,

      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- AGENT_CLAIMS: Seller ownership of their agent
    -- Flow: request → code to the farm's own e-mail → verified → owner,
    --       or request → pending_review (admin queue) → verified/rejected
    --       (decision 11=A, dev-request 2026-10-17-rfb-claim-verifisering-
    --       mot-kjent-kontakt; see knowledge-service.ts requestClaim)
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS agent_claims (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      claimant_name TEXT NOT NULL,
      claimant_email TEXT NOT NULL,
      claimant_phone TEXT,
      verification_method TEXT DEFAULT 'email',  -- 'email' | 'phone' | 'manual'
      verification_code TEXT,                     -- 6-digit code sent to verify
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','code_sent','verified','rejected','expired','pending_review','superseded','revoked')),
      claim_token TEXT,                           -- Token for managing agent after claim
      claim_token_expires_at TEXT,                -- Token expires 30 days after issue
      notes TEXT,                                 -- Admin notes
      source TEXT DEFAULT 'organic',              -- 'organic' | 'email-apr26' | 'test' | campaign tag
      created_at TEXT DEFAULT (datetime('now')),
      verified_at TEXT,
      expires_at TEXT,                            -- Code expiry: 24 h (rows from before 2026-10-17: 7 days)
      code_sent_to TEXT,                          -- The farm's own address the code went to (NULL: no code sent)
      failed_attempts INTEGER DEFAULT 0,          -- Wrong codes entered; the 5th expires the claim
      review_reason TEXT,                         -- Admin queue: 'no_known_email' | 'listed_email_wrong' | 'has_owner' | 'shared_address'
      claimant_email_typed TEXT,                  -- Audit: the address the claimant typed, kept when claimant_email becomes the owner's address
      recommendation TEXT,                        -- Claim domain rule (2026-10-27): 'domain_match_independent' | 'domain_code_sent' | 'free_mail_needs_extra' | 'has_owner' | 'needs_review' | 'shared_address' (2026-10-29: the code's address is the known e-mail of >1 RFB profile) | 'farm_email_free_mail' (2026-12-15: rule-1 code to a known farm address on a free-mail domain; badge withheld)
      claim_assessment TEXT,                      -- Owner-claim auto-assessment (2026-10-30, slice A, record-only): JSON from claim-assessment.ts; NULL = not assessed
      claim_assessment_at TEXT,                   -- When claim_assessment was written (ISO-8601)
      pre_grant_state TEXT,                       -- Owner-claim revoke (2026-10-30, slice C1): JSON snapshot of agents.is_verified/claimed_at/claimed_via + agent_knowledge.data_source taken just before grantClaimOwnership; NULL = granted before C1
      revoked_at TEXT,                            -- When an admin revoked this verified claim (POST /admin/agents/claim-revoke), ISO-8601
      revoke_note TEXT,                           -- The admin's note on the revoke
      request_more_at TEXT,                       -- Eierkrav B3a: when «Be om mer bekreftelse» was last sent to the claimant (ISO-8601; at most once per 24 h)
      request_more_via TEXT,                      -- Eierkrav B3a: 'action_link' | 'admin'
      request_more_note TEXT,                     -- Eierkrav B3a: the admin's optional note (never mailed)
      badge_declined_at TEXT,                     -- Withheld badge (slice 6): when an admin declined the «Verifisert» badge for this verified owner (POST /admin/agents/claim-review-reject on a badge_review entry), ISO-8601; ownership is kept
      badge_decline_note TEXT                     -- The admin's optional note on that decline
    );

    -- ════════════════════════════════════════════════════════════
    -- ANALYTICS: Human visitor tracking (privacy-first)
    -- Tracks page views with referrer source inference
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS analytics_page_views (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,                          -- /sok, /oslo, /produsent/xyz
      referrer TEXT,                               -- HTTP referrer (full URL)
      source TEXT DEFAULT 'unknown',               -- 'direct','organic','search','social','referral'
      user_agent_hash TEXT,                        -- Hashed UA (privacy-safe, no full UA)
      session_id TEXT,                             -- Cookies-based session tracking
      status_code INTEGER,                         -- HTTP status (200/301/404 etc) — null for legacy rows
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- ANALYTICS: AI agent queries (A2A, MCP, API, search)
    -- Every query by ChatGPT, Claude, or API clients
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS analytics_queries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      protocol TEXT NOT NULL,                      -- 'a2a', 'mcp', 'api', 'search'
      query TEXT NOT NULL,                         -- What they searched for
      categories TEXT,                             -- JSON array: ["vegetables","eggs"]
      city TEXT,                                   -- Geographic filter
      result_count INTEGER DEFAULT 0,              -- How many results returned
      response_time_ms INTEGER,                    -- Request latency
      agent_id TEXT,                               -- Which agent (ChatGPT, Claude, etc.)
      client_ip_hash TEXT,                         -- Hashed IP (privacy-safe)
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- ANALYTICS: Agent profile views (which producers are popular)
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS analytics_agent_views (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,                      -- Producer UUID
      agent_name TEXT NOT NULL,                    -- Producer name
      city TEXT,                                   -- Producer's city
      view_source TEXT DEFAULT 'unknown',          -- Referer-derived (agentViewSourceFor), pre-2026-10-04 rows: 'seo'
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- ANALYTICS: MCP/A2A/agent-card usage (dev-request 2026-07-21-analytics-
    -- tre-boetter-mcp-logging-a2a-transparens, Slice B) — "hvilke verktøy gir
    -- mest, og hvem bruker oss mest". One row per JSON-RPC request on
    -- POST /mcp or POST /a2a, and one row per GET /.well-known/agent-card.json
    -- fetch. Observational only — never blocks/fails the logged call.
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS analytics_mcp_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      protocol TEXT NOT NULL,                      -- 'mcp', 'a2a', 'agent_card'
      vertical_id TEXT NOT NULL DEFAULT 'rfb',      -- 'rfb', 'dental', 'experiences'
      tool_name TEXT,                               -- JSON-RPC method, or params.name for tools/call
      client_name TEXT,                             -- MCP initialize.clientInfo.name, else UA-derived
      client_version TEXT,                          -- MCP initialize.clientInfo.version, when available
      user_agent TEXT,                               -- raw UA (not hashed — needed for "hvem bruker oss")
      ip_hash TEXT,                                  -- privacy-safe hashed IP
      duration_ms INTEGER,                           -- request latency
      is_owner INTEGER DEFAULT 0,                    -- our own scheduled agents, excluded from client stats
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- PLATFORM_TRIGGERS: Inbound event ledger (webhooks + manual + GH Actions)
    -- Filled by POST /platform/triggers/:event_type
    -- Read by scheduled-agents that subscribe to specific event_types
    -- See ARCHITECTURE.md §3.3 + scheduled-agents/platform-trigger-router.md
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS platform_triggers (
      trigger_id TEXT PRIMARY KEY,                 -- ULID/UUID generated by us
      event_type TEXT NOT NULL,                    -- gmail.received | deploy.completed | ...
      idempotency_key TEXT NOT NULL UNIQUE,        -- caller-provided, prevents dup fires
      payload TEXT NOT NULL DEFAULT '{}',          -- arbitrary JSON
      source TEXT NOT NULL DEFAULT 'unknown',      -- gmail | github | manual | api | ...
      signature_verified INTEGER NOT NULL DEFAULT 0, -- 1 if HMAC validated
      received_at TEXT NOT NULL DEFAULT (datetime('now')),
      consumed_at TEXT,                            -- when an agent claimed it
      consumed_by TEXT,                            -- which agent run_id
      result TEXT                                  -- consumed agent's brief outcome note
    );

    CREATE INDEX IF NOT EXISTS idx_triggers_pending
        ON platform_triggers(event_type, received_at)
        WHERE consumed_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_triggers_received
        ON platform_triggers(received_at DESC);

    -- ════════════════════════════════════════════════════════════
    -- RUNS: Platform run-ledger (every scheduled-agent run lands here)
    -- Contract defined in src/types/run-envelope.ts (RunEnvelope)
    -- Read by platform-verifier (3-layer probes) and orchestrator
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY,                     -- run-YYYY-MM-DD-<agent>-<seq>-<vertical>
      vertical TEXT NOT NULL DEFAULT 'rfb',        -- rfb | tannlege | ...
      agent TEXT NOT NULL,                         -- marketing | customer-service | enrichment | ...
      trigger_source TEXT NOT NULL,                -- cron | webhook | signal | manual
      started_at TEXT NOT NULL,                    -- ISO 8601 UTC
      finished_at TEXT,                            -- ISO 8601 UTC; null if interrupted
      status TEXT NOT NULL,                        -- completed | failed | partial (agent's view)
      claims TEXT NOT NULL DEFAULT '[]',           -- JSON array of Claim
      evidence TEXT NOT NULL DEFAULT '[]',         -- JSON array of Evidence
      next_suggested TEXT,                         -- JSON array of agent names
      errors TEXT,                                 -- JSON array of {message,meta}
      notes TEXT,                                  -- prose summary <500 chars
      verifier_state TEXT NOT NULL DEFAULT 'pending', -- pending | verified | failed | skipped
      verifier_checked_at TEXT,                    -- ISO 8601 UTC; null until verifier touches it
      verifier_findings TEXT,                      -- JSON array of VerifierFinding
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- ════════════════════════════════════════════════════════════
    -- ORCHESTRATOR_LOCKS: session-level run-lock (orch-pr-20260724-wake-mutex)
    -- One row per agent name (e.g. 'platform-orchestrator') = current holder,
    -- if any. Server-side mutex closing the double-fire race: two independent
    -- Claude Code sessions have no other shared state to coordinate on, and
    -- the existing dev-request lease + fire-marker dedup don't catch a race
    -- where both sessions pass their initial checks before either commits
    -- anything to the dev-request queue. Deliberately a SEPARATE table from
    -- the "runs" table above — this is a transient session lock, not part
    -- of the permanent audit ledger, so the runs table/queries need zero
    -- changes.
    -- See src/services/run-ledger.ts (acquireLock/releaseLock) for the
    -- atomic INSERT...ON CONFLICT...DO UPDATE...WHERE pattern that uses it.
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS orchestrator_locks (
      agent TEXT PRIMARY KEY,                      -- e.g. 'platform-orchestrator'
      run_id TEXT NOT NULL,                        -- current holder's run_id
      started_at TEXT NOT NULL,                    -- caller-supplied metadata only (unvalidated) -- NOT the staleness clock, see acquireLock()
      locked_at TEXT NOT NULL DEFAULT (datetime('now')) -- server-stamped when this row was (re)written; the ONLY staleness clock
    );


    -- ════════════════════════════════════════════════════════════
    -- RETENTION: Daily rollup tables for DB size management
    -- page_view_daily: aggregated page-view counts per day×path×source×bot_type×vertical
    -- runs_daily_summary: aggregated run-ledger counts after raw pruning
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS page_view_daily (
      day TEXT NOT NULL,
      path TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'unknown',
      bot_type TEXT NOT NULL DEFAULT 'human',   -- human|chatgpt|claude|other_bot|dev|scanner
      vertical_id TEXT NOT NULL DEFAULT 'rfb',
      view_count INTEGER NOT NULL DEFAULT 0,
      session_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, path, source, bot_type, vertical_id)
    );
    CREATE INDEX IF NOT EXISTS idx_page_view_daily_day ON page_view_daily(day DESC);

    -- orch-pr-20260903-analytics-rollup-slice2: rollup coverage for the two
    -- analytics tables slice 1 had to stop deleting from (analytics_queries,
    -- analytics_agent_views), plus a true per-day distinct-session table.
    -- Same additive CREATE TABLE IF NOT EXISTS idiom as page_view_daily above:
    -- every write is an ON CONFLICT DO UPDATE additive upsert from
    -- retention-service.ts, so re-running a rollup batch never double-counts.
    --
    -- query_daily: aggregated agent/AI query counts per day×protocol×agent×vertical×city.
    -- response_time_ms_sum/_n are computed ONLY over rows with a non-NULL
    -- response_time_ms (avg = sum/n). A NULL latency is never coerced to 0 in
    -- either field — that would silently drag the reconstructed average down.
    CREATE TABLE IF NOT EXISTS query_daily (
      day TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'unknown',
      agent_id TEXT NOT NULL DEFAULT '',
      vertical_id TEXT NOT NULL DEFAULT 'rfb',
      city TEXT NOT NULL DEFAULT '',
      query_count INTEGER NOT NULL DEFAULT 0,
      result_count_sum INTEGER NOT NULL DEFAULT 0,
      response_time_ms_sum INTEGER NOT NULL DEFAULT 0,
      response_time_ms_n INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, protocol, agent_id, vertical_id, city)
    );
    CREATE INDEX IF NOT EXISTS idx_query_daily_day ON query_daily(day DESC);

    -- query_text_daily: what was actually searched for, per day×query×vertical.
    -- Kept separate from query_daily so the (high-cardinality) query text does
    -- not explode query_daily's primary key.
    CREATE TABLE IF NOT EXISTS query_text_daily (
      day TEXT NOT NULL,
      query TEXT NOT NULL,
      vertical_id TEXT NOT NULL DEFAULT 'rfb',
      query_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, query, vertical_id)
    );
    CREATE INDEX IF NOT EXISTS idx_query_text_daily_day ON query_text_daily(day DESC);

    -- agent_view_daily: aggregated producer-profile views per day×agent×source×city.
    -- The permanent half of views_count in admin-outreach-pool /
    -- admin-outreach-candidates (raw analytics_agent_views rows are pruned once
    -- rolled up here, so those routes must sum rollup + remaining raw).
    -- Permanent under normal retention pruning (retention-service.ts /
    -- runAutoPrune never delete a rollup row), but the explicit agent opt-out
    -- path — DELETE /admin/agents/:id in routes/marketplace.ts — DOES clear
    -- this table for that agent_id, in the same transaction as the raw
    -- analytics_agent_views delete: an opt-out is a deletion request, not a
    -- retention policy.
    CREATE TABLE IF NOT EXISTS agent_view_daily (
      day TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      view_source TEXT NOT NULL DEFAULT 'unknown',
      city TEXT NOT NULL DEFAULT '',
      view_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, agent_id, view_source, city)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_view_daily_day ON agent_view_daily(day DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_view_daily_agent ON agent_view_daily(agent_id);

    -- agent_ai_view_daily: the AI-assistant bucket next to agent_view_daily's
    -- human one — producer-profile views per day×agent fetched by an AI
    -- assistant for a person (analytics_agent_views.traffic_category =
    -- 'ai_search', not the owner), rolled up by retention-service.ts
    -- (rollupAndPruneAgentViews) before the raw rows are deleted after the
    -- retention window. Counts only: no city, source, session or IP. Kept in a
    -- table of its own so agent_view_daily stays people only for every reader.
    -- Same lifetime as agent_view_daily: never pruned, cleared for an agent_id
    -- by the opt-out path (DELETE /admin/agents/:id, routes/marketplace.ts).
    -- dev-request 2026-10-22-statistikk-samme-tall-12-mnd, S0.
    CREATE TABLE IF NOT EXISTS agent_ai_view_daily (
      day TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      view_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, agent_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_ai_view_daily_agent ON agent_ai_view_daily(agent_id);

    -- sessions_daily: TRUE distinct-session count per day×vertical×bot_type.
    -- Deliberately NOT derivable from page_view_daily: that table's
    -- session_count is per-PATH, so summing it overcounts any session that
    -- visited more than one path on the same day. Computed with
    -- COUNT(DISTINCT session_id) over the raw analytics_page_views rows in the
    -- same batch transaction that rolls up page_view_daily, before they are
    -- deleted.
    CREATE TABLE IF NOT EXISTS sessions_daily (
      day TEXT NOT NULL,
      vertical_id TEXT NOT NULL DEFAULT 'rfb',
      bot_type TEXT NOT NULL DEFAULT 'human',
      session_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, vertical_id, bot_type)
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_daily_day ON sessions_daily(day DESC);

    -- traffic_history: page views, visits, visitors and searches per UTC day,
    -- ISO week and month per site ('all', 'rfb', 'dental', 'experiences'),
    -- computed from analytics_page_views / analytics_queries / analytics_mcp_calls
    -- while their raw rows exist (services/traffic-history.ts) and kept after the
    -- raw rows are pruned. Aggregates only: no session ids, IP hashes or user
    -- agents. summary = JSON HistorySummary (services/traffic-history-compute.ts).
    -- dev-request 2026-10-13-statistikk-riktig-for-investorer, S3.
    CREATE TABLE IF NOT EXISTS traffic_history (
      period TEXT NOT NULL,          -- 'day' | 'week' | 'month'
      period_start TEXT NOT NULL,    -- 'YYYY-MM-DD' (UTC), inclusive
      period_end TEXT NOT NULL,      -- 'YYYY-MM-DD' (UTC), exclusive
      vertical TEXT NOT NULL,        -- 'all' | 'rfb' | 'dental' | 'experiences'
      version INTEGER NOT NULL,
      partial_from TEXT,             -- first stored raw day when after period_start
      summary TEXT NOT NULL,
      computed_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (period, period_start, vertical)
    );

    CREATE TABLE IF NOT EXISTS runs_daily_summary (
      day TEXT NOT NULL,
      vertical TEXT NOT NULL,
      agent TEXT NOT NULL,
      run_count INTEGER NOT NULL DEFAULT 0,
      completed_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      partial_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, vertical, agent)
    );

    -- ════════════════════════════════════════════════════════════
    -- INDEXES: Geo bounding-box + common lookups
    -- These make discovery fast without PostGIS
    -- ════════════════════════════════════════════════════════════
    CREATE INDEX IF NOT EXISTS idx_agents_geo ON agents(lat, lng) WHERE is_active = 1;
    CREATE INDEX IF NOT EXISTS idx_agents_role ON agents(role) WHERE is_active = 1;
    CREATE INDEX IF NOT EXISTS idx_agents_api_key ON agents(api_key);
    -- PR-93: speeds up GET /admin/agents (filters on last_seen_at + status)
    CREATE INDEX IF NOT EXISTS idx_agents_lastseen_active ON agents(last_seen_at, is_active);
    CREATE INDEX IF NOT EXISTS idx_listings_geo ON listings(lat, lng);
    CREATE INDEX IF NOT EXISTS idx_listings_agent ON listings(agent_id);
    CREATE INDEX IF NOT EXISTS idx_listings_category ON listings(category);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_consumer ON tasks(consumer_agent_id);

    -- Interaction indexes
    CREATE INDEX IF NOT EXISTS idx_interactions_type ON interactions(type);
    CREATE INDEX IF NOT EXISTS idx_interactions_agent ON interactions(agent_id);
    CREATE INDEX IF NOT EXISTS idx_interactions_created ON interactions(created_at);
    CREATE INDEX IF NOT EXISTS idx_conversations_buyer ON conversations(buyer_agent_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_seller ON conversations(seller_agent_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_status ON conversations(status);
    CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id);
    -- Run ledger indexes
    CREATE INDEX IF NOT EXISTS idx_runs_vertical_agent_started
        ON runs(vertical, agent, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_verifier_pending
        ON runs(verifier_state, started_at DESC)
        WHERE verifier_state IN ('pending', 'failed');
    CREATE INDEX IF NOT EXISTS idx_runs_status_finished
        ON runs(status, finished_at DESC);


    -- Knowledge & claims indexes
    CREATE INDEX IF NOT EXISTS idx_agent_claims_agent ON agent_claims(agent_id);
    CREATE INDEX IF NOT EXISTS idx_agent_claims_status ON agent_claims(status);
    CREATE INDEX IF NOT EXISTS idx_agent_claims_email ON agent_claims(claimant_email);

    -- ════════════════════════════════════════════════════════════
    -- MAGIC LINKS: Passwordless login tokens
    -- ════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS magic_links (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      used INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_magic_links_token ON magic_links(token);
    CREATE INDEX IF NOT EXISTS idx_magic_links_email ON magic_links(email);

    -- ─── agent_blocklist ─────────────────────────────────────
    -- "Do not re-add" list. When a producer asks to be removed
    -- (replies "fjern" to outreach, sends GDPR request, etc.) we
    -- delete their agent row AND record their identifying signals
    -- here, so the daily discovery agent doesn't just re-find them
    -- on lokalmat.no/Facebook the next morning and re-insert them.
    --
    -- identifier_type: 'website_domain' | 'email' (PR-14, literal) |
    --                  'name_normalized' | 'agent_id'
    -- LEGACY (purged on boot): 'email_domain' — see PR-14 migration below
    -- A single blocklist request typically inserts 2-3 rows
    -- (domain + normalized name) so we catch them whether the next
    -- discovery cycle finds them by name OR by website.
    CREATE TABLE IF NOT EXISTS agent_blocklist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identifier_type TEXT NOT NULL,
      identifier_value TEXT NOT NULL,
      reason TEXT,
      source_email TEXT,
      original_agent_id TEXT,
      original_agent_name TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(identifier_type, identifier_value)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_blocklist_type_value ON agent_blocklist(identifier_type, identifier_value);

    -- PR-14 (2026-05-10): migrate away from 'email_domain' identifier_type.
    -- Reason: blocking whole email domains produces too many false-positives
    -- for free-mail addresses (every gmail.com user gets blocked when any
    -- gmail-using agent is deleted). New entries store literal email
    -- addresses under identifier_type='email'. Existing 'email_domain' rows
    -- are purged here. Migration is idempotent — runs every boot and only
    -- removes rows that survived a prior boot.
    DELETE FROM agent_blocklist WHERE identifier_type = 'email_domain';

    -- ─── email_bounces (Phase 4.14 / WO #6) ────────────────────
    -- Resend reports bounces; we mirror them so marketing-comms can
    -- exclude bounced addresses and enrichment-agent can investigate
    -- alternative addresses for hard-bounce producers.
    CREATE TABLE IF NOT EXISTS email_bounces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      bounced_at TEXT NOT NULL,
      resend_email_id TEXT,
      bounce_type TEXT,
      reason TEXT,
      agent_id_at_send TEXT,
      batch_id TEXT,
      investigated INTEGER DEFAULT 0,
      investigated_at TEXT,
      investigation_outcome TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_email_bounces_email ON email_bounces(email);
    CREATE INDEX IF NOT EXISTS idx_email_bounces_investigated ON email_bounces(investigated, bounced_at);
    CREATE INDEX IF NOT EXISTS idx_email_bounces_bounced_at ON email_bounces(bounced_at);
    -- UNIQUE on (email, COALESCE(resend_email_id,'')) so retries are idempotent
    CREATE UNIQUE INDEX IF NOT EXISTS idx_email_bounces_dedup
      ON email_bounces(email, COALESCE(resend_email_id, ''));

    -- ─── resend_webhook_events (owner decision 2026-09-29 «Blacklist
    -- bounces») ───────────────────────────────────────────────────
    -- Idempotency ledger for POST /webhooks/resend (routes/resend-webhook.ts).
    -- One row per svix-id Resend delivered for an event we ACT on
    -- (email.bounced / email.complained / email.delivered); unrelated event
    -- types write nothing.
    -- Svix retries the same svix-id until it gets a 2xx, so a PRIMARY KEY on
    -- it turns a replay into a no-op. Holds the recipient address and the
    -- outcome only — never the payload (subject/body/from are not stored).
    -- dev-request 2026-11-29-resend-hendelsespuls (points 4, 11): the
    -- logged-only types email.delivery_delayed / email.failed /
    -- email.suppressed are recorded too (outcome 'event_logged'), and
    -- has_message_id says whether the event carried data.message_id
    -- (1/0; NULL on rows written before the column existed). A flag only —
    -- the id itself is not stored here.
    CREATE TABLE IF NOT EXISTS resend_webhook_events (
      svix_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      email TEXT,
      outcome TEXT NOT NULL,
      received_at TEXT NOT NULL DEFAULT (datetime('now')),
      has_message_id INTEGER
    );

    -- ─── email_delivery_events (eierkrav skive C2, 2026-11-06) ─────
    -- One row per Resend email.delivered event (routes/resend-webhook.ts →
    -- services/resend-webhook.ts), so a verifier can tell "delivered to the
    -- receiving MTA" from "only handed to Resend". svix_id UNIQUE = the same
    -- idempotency key as resend_webhook_events (a Svix retry is a no-op).
    -- crm_message_id: the OUTBOUND crm_messages row this delivery was
    -- attributed to by recipient + time (we send through Resend's SMTP relay
    -- and never learn Resend's email_id at send time), NULL when none fits.
    -- Plain TEXT, no FK: purely additive, never constrains crm_messages.
    -- Recipient address only — never subject/body/headers.
    CREATE TABLE IF NOT EXISTS email_delivery_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      svix_id TEXT NOT NULL UNIQUE,
      resend_email_id TEXT,
      email TEXT NOT NULL,
      delivered_at TEXT NOT NULL,
      crm_message_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_email_delivery_events_email ON email_delivery_events(email, delivered_at);
    CREATE INDEX IF NOT EXISTS idx_email_delivery_events_crm_message ON email_delivery_events(crm_message_id);

    -- ─── email_expired_holds (dev-request 2026-11-29-resend-hendelsespuls-
    -- og-dmarc-kilde-per-rad, point 8) ─────────────────────────────────
    -- One row per address whose mail Resend reported as a TRANSIENT bounce
    -- that expired undelivered («Message expired», e.g. after 840 minutes):
    -- the receiving side never took the mail, so the address is treated as
    -- dead. Written only by POST /webhooks/resend (services/resend-webhook.ts
    -- → services/expired-address-hold.ts). Read by the RFB outreach gate
    -- (computeOutreachCandidates) and the Opplevagent round selection
    -- (computeGardssalgOutreachSendEligibility + the candidates route) to keep
    -- the address out of the next round. Keyed on the normalized address, so
    -- a new address for the same producer is not held. NOT a suppression /
    -- blocklist row: email_bounces and agent_blocklist are untouched, and
    -- nothing else (ordering, notifications, profiles) reads this table.
    CREATE TABLE IF NOT EXISTS email_expired_holds (
      email TEXT PRIMARY KEY,
      first_expired_at TEXT NOT NULL,
      last_expired_at TEXT NOT NULL,
      expired_count INTEGER NOT NULL DEFAULT 1,
      last_svix_id TEXT,
      last_detail TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );


    -- Analytics indexes (for fast aggregation)
    CREATE INDEX IF NOT EXISTS idx_analytics_page_views_created ON analytics_page_views(created_at);
    CREATE INDEX IF NOT EXISTS idx_analytics_page_views_source ON analytics_page_views(source);
    CREATE INDEX IF NOT EXISTS idx_analytics_page_views_path ON analytics_page_views(path);
    CREATE INDEX IF NOT EXISTS idx_analytics_queries_created ON analytics_queries(created_at);
    CREATE INDEX IF NOT EXISTS idx_analytics_queries_protocol ON analytics_queries(protocol);
    CREATE INDEX IF NOT EXISTS idx_analytics_queries_agent ON analytics_queries(agent_id);
    CREATE INDEX IF NOT EXISTS idx_analytics_agent_views_created ON analytics_agent_views(created_at);
    CREATE INDEX IF NOT EXISTS idx_analytics_agent_views_agent ON analytics_agent_views(agent_id);
    CREATE INDEX IF NOT EXISTS idx_analytics_mcp_calls_created ON analytics_mcp_calls(created_at);
    CREATE INDEX IF NOT EXISTS idx_analytics_mcp_calls_tool_name ON analytics_mcp_calls(tool_name);
  `);

  // ─── agent_blocklist.linked_org_nr (dev-request 2026-09-03-rfb-
  // korrigering-navn-sted-kategorier, Mål 3) ──────────────────────
  // Incident: deleting "Moland Gård — Telemark" auto-blocklisted it by
  // identifier_type='name_normalized', which would also wrongly block a
  // future, different, real "Moland Gård" (a different org.nr) re-registering
  // under the exact same name string. This column lets a name_normalized row
  // record which org.nr it was actually about, so isBlocked() can tell "same
  // company, deleted on purpose" apart from "different company, same name"
  // when a candidate's org.nr is known. Set ONLY on identifier_type=
  // 'name_normalized' rows, and only when an org.nr was known at
  // blocklist-insert time (blocklist-service.ts add()); NULL otherwise —
  // including for every pre-existing row, and for every non-name_normalized
  // row type. Idempotent ALTER, same defensive try/catch pattern as the
  // agents.org_nr migration below (~line 3510).
  try {
    db.exec(`ALTER TABLE agent_blocklist ADD COLUMN linked_org_nr TEXT`);
  } catch { /* already exists — expected */ }

  // ─── email_bounces.lane_at_send (bounce attribution, 2026-10-04) ────────
  // Which outreach lane sent the mail that bounced: 'rfb' (the RFB daily job's
  // ledger or any RFB outreach_sent_log row) or 'opplevagent' (the gårdssalg
  // lane's experience_outreach_sent_log), else the sending vertical's id.
  // Filled by the Resend webhook (services/resend-webhook.ts,
  // resolveBounceSendAttribution) together with agent_id_at_send/batch_id,
  // which until now were always NULL there. NULL = no matching send found.
  // Additive, idempotent ALTER.
  try {
    db.exec(`ALTER TABLE email_bounces ADD COLUMN lane_at_send TEXT`);
  } catch { /* already exists — expected */ }

  // ════════════════════════════════════════════════════════════
  // CRM: contacts, threads, messages, actions, outbox
  // Inbox-CRM for customer-service workflow.
  // Producer threads link to agents.id; vendor/marketing threads
  // are stand-alone contacts.
  // ════════════════════════════════════════════════════════════
  db.exec(`
    CREATE TABLE IF NOT EXISTS crm_contacts (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK(type IN ('producer','marketing','vendor','unknown')),
      agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      email TEXT NOT NULL,
      name TEXT,
      domain TEXT,
      organization TEXT,
      notes TEXT,
      status TEXT DEFAULT 'active' CHECK(status IN ('active','blocked','archived')),
      first_seen_at TEXT DEFAULT (datetime('now')),
      last_seen_at TEXT DEFAULT (datetime('now')),
      metadata TEXT DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_crm_contacts_email ON crm_contacts(email);
    CREATE INDEX IF NOT EXISTS idx_crm_contacts_type ON crm_contacts(type);
    CREATE INDEX IF NOT EXISTS idx_crm_contacts_agent ON crm_contacts(agent_id);
    CREATE INDEX IF NOT EXISTS idx_crm_contacts_domain ON crm_contacts(domain);
    -- NOTE: there is deliberately NO unique index on crm_contacts(email) here.
    -- Uniqueness is UNIQUE(email, vertical_id) and is created further down this
    -- file, right after the ALTER TABLE loop that adds vertical_id (the column
    -- does not exist yet at this point, which is why it cannot be created here).
    --
    -- REVIEW B1 — do NOT re-add a UNIQUE(email) index here as a "safe interim".
    -- An earlier draft of this change did exactly that and it was a CRASH LOOP,
    -- reproduced: initSchema() runs on EVERY boot, so the DROP further down fired
    -- every boot too, which meant this line stopped being a no-op from boot 2
    -- onwards and genuinely rebuilt the index — against data that by then legally
    -- contained two contacts sharing an email. SQLite validates on CREATE, so it
    -- threw, out of initSchema(), out of getDb(), and index.ts calls getDb() at
    -- module top level — the process never reaches app.listen(). The branch
    -- reverted itself once per boot.
    --
    -- The gap this leaves is one synchronous initSchema() pass on a fresh DB,
    -- before any connection can write. Nothing can insert a duplicate in it.

    -- ─── crm_untriaged — the bucket for mail we CANNOT route ──────────
    --
    -- dev-request 2026-07-27-crm-plattformadskillelse, steg 4:
    --   «Ukjent/tvetydig signal → egen «utriaged»-bøtte for Daniel, ALDRI en gjetning.»
    --
    -- Deliberately NOT a vertical. vertical_id is NOT NULL with a closed union
    -- everywhere else, and adding an 'unknown' member would have been the easy
    -- move — but then every read that filters by platform has to decide what to
    -- do with it, and a BUG that writes 'unknown' becomes indistinguishable from
    -- a genuine untriaged item. Keeping it out of the union means the type system
    -- still guarantees every row in the CRM proper belongs to a real platform.
    --
    -- Why a table at all: without one, an unroutable thread cannot enter the CRM
    -- (POST /ingest rejects a missing vertical, correctly), so the agent's only
    -- option is to drop it. That is the silent failure this dev-request exists to
    -- stop — the mail disappears and nothing anywhere says so. This makes the
    -- undecidable case VISIBLE and countable instead.
    --
    -- Rows leave only by an explicit human assignment, which promotes them into
    -- the real CRM through the normal ingest path. Nothing here is ever guessed
    -- into a platform.
    CREATE TABLE IF NOT EXISTS crm_untriaged (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL UNIQUE,      -- Gmail threadId, so re-parking is idempotent
      from_email TEXT NOT NULL,
      subject TEXT,
      snippet TEXT,
      -- WHY we could not route it, in the agent's own words. Free text on purpose:
      -- the useful content is the signal it actually saw, and a closed enum here
      -- would push the agent to pick the nearest wrong label.
      reason TEXT NOT NULL,
      -- The raw routing evidence (delivered-to, wrapper From, Received chain…).
      -- Kept so a human can re-decide without going back to Gmail.
      signals TEXT NOT NULL DEFAULT '{}',
      raw_payload TEXT NOT NULL DEFAULT '{}',   -- the full ingest body, replayed on assign
      created_at TEXT DEFAULT (datetime('now')),
      resolved_at TEXT,
      resolved_vertical TEXT,                    -- set on assignment; NULL while open
      resolved_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_crm_untriaged_open ON crm_untriaged(resolved_at, created_at);

    -- ─── crm_retro_tagging_audit — steg 5's reversibility ─────────────
    --
    -- dev-request 2026-07-27-crm-plattformadskillelse, steg 5:
    --   «Audit + reverserbart per rad/batch. ALDRI en blind UPDATE på historikk.»
    --
    -- One row per thread MOVED, written BEFORE the update inside the same
    -- transaction. from_contact_id is the load-bearing column: steg 2 made
    -- contacts unique per (email, vertical_id), so a revert that restored only
    -- vertical_id would leave the thread pointing at the other platform's
    -- contact — half-reverted, which is worse than not reverted because it
    -- looks done.
    --
    -- message_ids is captured rather than re-derived at revert time: a message
    -- ingested after the batch must NOT be dragged back by an undo, and
    -- re-querying by thread_id at revert time would do exactly that.
    CREATE TABLE IF NOT EXISTS crm_retro_tagging_audit (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      from_vertical TEXT NOT NULL,
      to_vertical TEXT NOT NULL,
      from_contact_id TEXT NOT NULL,
      to_contact_id TEXT NOT NULL,
      tier TEXT NOT NULL,
      evidence TEXT NOT NULL,
      message_ids TEXT NOT NULL DEFAULT '[]',
      applied_by TEXT NOT NULL,
      applied_at TEXT DEFAULT (datetime('now')),
      reverted_at TEXT,
      UNIQUE(batch_id, thread_id)
    );
    CREATE INDEX IF NOT EXISTS idx_crm_retro_batch ON crm_retro_tagging_audit(batch_id);
    CREATE INDEX IF NOT EXISTS idx_crm_retro_thread ON crm_retro_tagging_audit(thread_id);

    CREATE TABLE IF NOT EXISTS crm_threads (
      id TEXT PRIMARY KEY,
      contact_id TEXT NOT NULL REFERENCES crm_contacts(id) ON DELETE CASCADE,
      subject TEXT,
      status TEXT DEFAULT 'new' CHECK(status IN ('new','in_progress','awaiting_review','awaiting_confirmation','awaiting_grace','done','archived')),
      assigned_to TEXT DEFAULT 'unassigned' CHECK(assigned_to IN ('unassigned','claude','daniel')),
      category TEXT CHECK(category IN ('innkommende','system','marketing','leverandor','unknown')),
      severity TEXT DEFAULT 'normal' CHECK(severity IN ('p0','p1','p2','normal')),
      message_count INTEGER DEFAULT 0,
      last_message_at TEXT,
      last_inbound_at TEXT,
      last_outbound_at TEXT,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_crm_threads_contact ON crm_threads(contact_id);
    CREATE INDEX IF NOT EXISTS idx_crm_threads_status ON crm_threads(status);
    CREATE INDEX IF NOT EXISTS idx_crm_threads_category ON crm_threads(category);
    CREATE INDEX IF NOT EXISTS idx_crm_threads_last_message ON crm_threads(last_message_at);

    CREATE TABLE IF NOT EXISTS crm_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES crm_threads(id) ON DELETE CASCADE,
      direction TEXT NOT NULL CHECK(direction IN ('in','out')),
      from_email TEXT NOT NULL,
      to_emails TEXT,
      cc_emails TEXT,
      subject TEXT,
      body_text TEXT,
      body_html TEXT,
      snippet TEXT,
      sent_at TEXT,
      received_at TEXT DEFAULT (datetime('now')),
      raw_metadata TEXT DEFAULT '{}',
      delivery_status TEXT NOT NULL DEFAULT 'sent'
        CHECK(delivery_status IN ('sent','queued','draft_in_gmail','failed'))
    );
    CREATE INDEX IF NOT EXISTS idx_crm_messages_thread ON crm_messages(thread_id);
    CREATE INDEX IF NOT EXISTS idx_crm_messages_sent_at ON crm_messages(sent_at);

    CREATE TABLE IF NOT EXISTS crm_actions (
      id TEXT PRIMARY KEY,
      thread_id TEXT REFERENCES crm_threads(id) ON DELETE CASCADE,
      contact_id TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
      type TEXT NOT NULL,
      actor TEXT NOT NULL CHECK(actor IN ('claude','daniel','system')),
      payload TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_crm_actions_thread ON crm_actions(thread_id);
    CREATE INDEX IF NOT EXISTS idx_crm_actions_contact ON crm_actions(contact_id);
    CREATE INDEX IF NOT EXISTS idx_crm_actions_created ON crm_actions(created_at);

    CREATE TABLE IF NOT EXISTS crm_outbox (
      id TEXT PRIMARY KEY,
      thread_id TEXT REFERENCES crm_threads(id) ON DELETE SET NULL,
      contact_id TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
      intent TEXT NOT NULL CHECK(intent IN ('gmail_draft','resend_send')),
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','processing','completed','failed','superseded')),
      to_emails TEXT NOT NULL,
      cc_emails TEXT,
      subject TEXT NOT NULL,
      body_text TEXT NOT NULL,
      body_html TEXT,
      reply_to_message_id TEXT,
      result_id TEXT,
      error TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      processed_at TEXT,
      created_by TEXT NOT NULL CHECK(created_by IN ('claude','daniel'))
    );
    CREATE INDEX IF NOT EXISTS idx_crm_outbox_status ON crm_outbox(status);
    CREATE INDEX IF NOT EXISTS idx_crm_outbox_intent ON crm_outbox(intent);

    -- ─── producer_observations ───────────────────────────────
    -- Cache for LLM-generated personal observations used in v2
    -- outreach mailene.  One row per producer; reused across follow-up
    -- mails so we don't re-spend $ on the same observation.
    CREATE TABLE IF NOT EXISTS producer_observations (
      producer_id INTEGER PRIMARY KEY,
      observation TEXT NOT NULL,
      generated_at TEXT NOT NULL DEFAULT (datetime('now')),
      used_in_batches TEXT DEFAULT ''  -- comma-separated batch IDs (e16,e17,...)
    );
  `);


  // ─── Safe migrations for existing databases ─────────────────

  // crm_messages.delivery_status — added 2026-05-01 to fix a bug where outbound
  // messages were marked as sent immediately on compose, even when the actual
  // Resend send failed or the email was just queued as a Gmail draft.  Default
  // 'sent' keeps existing rows truthful (they were inbound or actually sent).
  try {
    db.exec("ALTER TABLE crm_messages ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'sent' CHECK(delivery_status IN ('sent','queued','draft_in_gmail','failed'))");
  } catch (e) {
    // column already exists — fine
  }

  // crm_messages.provider_message_id — dev-request
  // 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 10 («Riktig ID»).
  // Resend / Amazon SES rewrites the Message-ID on the wire: the recipient sees
  // `<0102…@eu-west-1.amazonses.com>`, not the nodemailer id we keep. This is that
  // recipient-visible id of an OUTBOUND message, learnt from Resend's webhook
  // (services/provider-message-id.ts) and stored normalised (trimmed, no <>,
  // lower-case). NULL = not known yet; threading then uses our own id as before.
  try {
    db.exec("ALTER TABLE crm_messages ADD COLUMN provider_message_id TEXT");
  } catch (e) {
    // column already exists — fine
  }
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_crm_messages_provider_message_id ON crm_messages(provider_message_id) WHERE provider_message_id IS NOT NULL",
    );
  } catch (err) {
    console.error("Migration idx_crm_messages_provider_message_id failed:", err);
  }

  // resend_webhook_events.has_message_id — dev-request
  // 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 4. Nullable:
  // rows from before the column read as «unknown» in the admin summary.
  try {
    db.exec("ALTER TABLE resend_webhook_events ADD COLUMN has_message_id INTEGER");
  } catch (e) {
    // column already exists — fine
  }

  // crm_outbox.crm_message_id — added dev-request
  // 2026-08-09-cs-rutine-to-plattformer-og-tradhistorikk (post-review bugfix).
  // Before this column, /outbox/:id/result resolved "the" crm_messages row
  // for an outbox item via getLatestOutboundMessageId(threadId) — "most
  // recent outbound message on this thread". That was safe when only a
  // brand-new thread ever got a single 'queued' message at a time, but
  // recordOutboundReply() (this same dev-request) also leaves 'queued' rows
  // for replies on EXISTING threads, so a thread can now have several
  // outstanding queued replies — and "most recent" can name the wrong one
  // when results come back out of order. Explicitly linking the outbox row
  // to the message it produced (set by recordOutboundReply's outboxId
  // param) removes the ambiguity. NULL on existing/legacy rows is fine —
  // crmService.getLatestOutboundMessageId() remains the fallback for those.
  try {
    db.exec("ALTER TABLE crm_outbox ADD COLUMN crm_message_id TEXT REFERENCES crm_messages(id) ON DELETE SET NULL");
  } catch (e) {
    // column already exists — fine
  }

  // crm_outbox.status CHECK widened to include 'superseded' — dev-request
  // 2026-08-25-cs-outbox-result-mangler-superseded-status. Before this, an
  // outbox row resolved via a different channel than the row itself (e.g. a
  // gmail_draft row whose case actually closed via resend_send/resend_smtp)
  // had to be force-fit into 'completed' with a foreign resultId, collapsing
  // "this row did the work" and "this row was moot, something else did" into
  // one status. SQLite can't ALTER a CHECK in place, so widen via the same
  // rebuild-table pattern as the PR-58/PR-64 agent_affiliations migrations
  // above — idempotent: only runs when the current CHECK doesn't already
  // include 'superseded'.
  //
  // vertical_id (post-review fix): the Phase 4.6a loop further below adds
  // vertical_id to crm_outbox via ALTER — on every real prod DB by the time
  // this migration ships, that column already carries real per-vertical
  // values ('dental', 'experiences', ...), NOT just 'rfb'. A rebuild whose
  // column list omits it would drop the column entirely; the Phase 4.6a
  // ALTER would then re-add it fresh with DEFAULT 'rfb' for every row,
  // silently reclassifying every existing non-rfb outbox row — the exact
  // failure mode `crm-vertical.test.ts` was written to guard against
  // (dev-request 2026-07-27-crm-plattformadskillelse-opplevagent). Guard
  // with its own ALTER first (idempotent, mirrors crm_message_id above) so
  // the column is guaranteed present before the rebuild reads it, then carry
  // it through explicitly in both the new table and the copy.
  try {
    db.exec("ALTER TABLE crm_outbox ADD COLUMN vertical_id TEXT NOT NULL DEFAULT 'rfb'");
  } catch (e) {
    // column already exists — fine (expected: Phase 4.6a already added it)
  }
  try {
    const schemaRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='crm_outbox'"
    ).get() as { sql: string } | undefined;
    const needsRebuild = schemaRow && !/'superseded'/.test(schemaRow.sql);
    if (needsRebuild) {
      const tx = db.transaction(() => {
        db.exec(`
          CREATE TABLE crm_outbox__superseded_new (
            id TEXT PRIMARY KEY,
            thread_id TEXT REFERENCES crm_threads(id) ON DELETE SET NULL,
            contact_id TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
            intent TEXT NOT NULL CHECK(intent IN ('gmail_draft','resend_send')),
            status TEXT DEFAULT 'pending' CHECK(status IN ('pending','processing','completed','failed','superseded')),
            to_emails TEXT NOT NULL,
            cc_emails TEXT,
            subject TEXT NOT NULL,
            body_text TEXT NOT NULL,
            body_html TEXT,
            reply_to_message_id TEXT,
            result_id TEXT,
            error TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            processed_at TEXT,
            created_by TEXT NOT NULL CHECK(created_by IN ('claude','daniel')),
            crm_message_id TEXT REFERENCES crm_messages(id) ON DELETE SET NULL,
            vertical_id TEXT NOT NULL DEFAULT 'rfb'
          )
        `);
        db.exec(`
          INSERT INTO crm_outbox__superseded_new
            (id, thread_id, contact_id, intent, status, to_emails, cc_emails,
             subject, body_text, body_html, reply_to_message_id, result_id,
             error, created_at, processed_at, created_by, crm_message_id, vertical_id)
          SELECT id, thread_id, contact_id, intent, status, to_emails, cc_emails,
                 subject, body_text, body_html, reply_to_message_id, result_id,
                 error, created_at, processed_at, created_by, crm_message_id, vertical_id
          FROM crm_outbox
        `);
        db.exec(`DROP TABLE crm_outbox`);
        db.exec(`ALTER TABLE crm_outbox__superseded_new RENAME TO crm_outbox`);
        // Indexes were dropped with the old table — recreate them now so
        // the same boot doesn't leave them missing.
        db.exec(`CREATE INDEX IF NOT EXISTS idx_crm_outbox_status ON crm_outbox(status)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_crm_outbox_intent ON crm_outbox(intent)`);
      });
      tx();
      console.log("[init][cs-outbox-superseded] crm_outbox.status CHECK widened to include 'superseded'");
    }
  } catch (e) {
    console.warn("[init][cs-outbox-superseded] status-CHECK widening skipped:", e instanceof Error ? e.message : String(e));
  }

  // crm_threads.status CHECK widened to include 'awaiting_confirmation' and
  // 'awaiting_grace' — dev-request 2026-09-14-crm-thread-status-enum-mangler-
  // b3-opt-out-verdier. The B3 opt-out flow (scheduled-agents/rfb-customer-
  // service.md line 664/670) has always prescribed these two thread
  // statuses, but the CHECK constraint here (and the route-level Zod enum
  // in routes/crm.ts, fixed in the same PR) never accepted them — B3 always
  // fell back to 'awaiting_review'. Same rebuild-table pattern as the
  // crm_outbox migration above (SQLite can't ALTER a CHECK in place);
  // idempotent — only runs when the current CHECK doesn't already include
  // 'awaiting_grace'. crm_threads is a PARENT table (crm_messages/
  // crm_actions ON DELETE CASCADE, crm_outbox ON DELETE SET NULL all
  // reference it).
  //
  // CORRECTION (post-review, this same PR): an earlier version of this
  // comment claimed "DROP TABLE never triggers FK action processing in
  // SQLite (that only happens for DELETE/UPDATE/INSERT)" and skipped
  // disabling the `foreign_keys` pragma on that basis. That claim is WRONG
  // and was caught by an independent reviewer with a live repro against
  // this exact migration: `getDb()` (this file, ~line 108) sets
  // `foreign_keys = ON` before ever calling initSchema(), and with
  // foreign_keys ON, SQLite's DROP TABLE on a table that is the target of
  // other tables' FK constraints DOES perform an implicit cascade — every
  // crm_messages/crm_actions row pointing at a dropped crm_threads row was
  // being deleted (ON DELETE CASCADE) and every crm_outbox row nulled out
  // (ON DELETE SET NULL) the moment `DROP TABLE crm_threads` ran below,
  // silently wiping CRM message/action history on the first boot against
  // any real existing database. Fix: `foreign_keys` is pragma'd OFF for the
  // duration of the rebuild transaction and back ON immediately after
  // (SQLite refuses to toggle this pragma mid-transaction, so both calls
  // sit outside `tx()`, guarded by try/finally so a mid-rebuild exception
  // can never leave the connection running with FK enforcement off).
  //
  // vertical_id (same near-miss the crm_outbox migration above already
  // flagged for itself): this file's own CREATE TABLE for crm_threads
  // (~line 930) predates Phase 4.6a and does NOT list vertical_id — that
  // column only exists on any real/current database via the Phase 4.6a
  // ALTER loop further below, which by now carries real per-vertical
  // values ('dental', 'experiences', ...), not just 'rfb'. A rebuild whose
  // column list omitted it would DROP the column entirely; the Phase 4.6a
  // loop's `ADD COLUMN ... DEFAULT 'rfb'` would then re-add it fresh and
  // silently reclassify every existing non-rfb thread as 'rfb'. Guard with
  // its own ALTER first (idempotent, mirrors crm_outbox's vertical_id guard
  // above) so the column is guaranteed present before the rebuild reads it,
  // then carry it through explicitly in both the new table and the copy.
  try {
    db.exec("ALTER TABLE crm_threads ADD COLUMN vertical_id TEXT NOT NULL DEFAULT 'rfb'");
  } catch (e) {
    // column already exists — fine (expected: Phase 4.6a already added it)
  }
  try {
    const schemaRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='crm_threads'"
    ).get() as { sql: string } | undefined;
    const needsRebuild = schemaRow && !/'awaiting_grace'/.test(schemaRow.sql);
    if (needsRebuild) {
      // foreign_keys OFF for the rebuild — see the CORRECTION comment
      // above. Both pragma calls sit OUTSIDE tx() on purpose: SQLite is a
      // documented no-op if you try to toggle `foreign_keys` while a
      // transaction is active, so doing this inside `db.transaction()`
      // would silently fail to protect anything.
      db.pragma("foreign_keys = OFF");
      const tx = db.transaction(() => {
        // Three crm_messages triggers reference crm_threads by name in
        // their bodies (trg_update_thread_outbound_at,
        // trg_log_cold_outreach_to_sent_log_v2,
        // trg_log_cold_outreach_on_send_confirm_v2, all defined further
        // below in this file). On any DB that already booted once before —
        // exactly the case this migration exists for — those triggers
        // already exist, and `ALTER TABLE ... RENAME TO crm_threads` fails
        // ("no such table: main.crm_threads") while crm_threads is
        // momentarily absent between the DROP and the RENAME below, because
        // SQLite re-validates every schema object that references the
        // renamed table as part of processing the RENAME itself. Drop them
        // first; each is unconditionally recreated later in this same
        // initSchema() boot pass (DROP TRIGGER IF EXISTS + CREATE TRIGGER,
        // or CREATE TRIGGER IF NOT EXISTS), so no gap survives past this
        // one boot, and the drop is idempotent (IF EXISTS) on a DB where
        // they don't exist yet (a fresh install skips this branch entirely
        // via the CHECK-already-widened needsRebuild guard, so IF EXISTS is
        // pure insurance here).
        db.exec(`DROP TRIGGER IF EXISTS trg_update_thread_outbound_at`);
        db.exec(`DROP TRIGGER IF EXISTS trg_log_cold_outreach_to_sent_log_v2`);
        db.exec(`DROP TRIGGER IF EXISTS trg_log_cold_outreach_on_send_confirm_v2`);
        db.exec(`
          CREATE TABLE crm_threads__b3_status_new (
            id TEXT PRIMARY KEY,
            contact_id TEXT NOT NULL REFERENCES crm_contacts(id) ON DELETE CASCADE,
            subject TEXT,
            status TEXT DEFAULT 'new' CHECK(status IN ('new','in_progress','awaiting_review','awaiting_confirmation','awaiting_grace','done','archived')),
            assigned_to TEXT DEFAULT 'unassigned' CHECK(assigned_to IN ('unassigned','claude','daniel')),
            category TEXT CHECK(category IN ('innkommende','system','marketing','leverandor','unknown')),
            severity TEXT DEFAULT 'normal' CHECK(severity IN ('p0','p1','p2','normal')),
            message_count INTEGER DEFAULT 0,
            last_message_at TEXT,
            last_inbound_at TEXT,
            last_outbound_at TEXT,
            notes TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            updated_at TEXT DEFAULT (datetime('now')),
            vertical_id TEXT NOT NULL DEFAULT 'rfb'
          )
        `);
        db.exec(`
          INSERT INTO crm_threads__b3_status_new
            (id, contact_id, subject, status, assigned_to, category, severity,
             message_count, last_message_at, last_inbound_at, last_outbound_at,
             notes, created_at, updated_at, vertical_id)
          SELECT id, contact_id, subject, status, assigned_to, category, severity,
                 message_count, last_message_at, last_inbound_at, last_outbound_at,
                 notes, created_at, updated_at, vertical_id
          FROM crm_threads
        `);
        db.exec(`DROP TABLE crm_threads`);
        db.exec(`ALTER TABLE crm_threads__b3_status_new RENAME TO crm_threads`);
        // Indexes were dropped with the old table — recreate them now so
        // the same boot doesn't leave them missing.
        db.exec(`CREATE INDEX IF NOT EXISTS idx_crm_threads_contact ON crm_threads(contact_id)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_crm_threads_status ON crm_threads(status)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_crm_threads_category ON crm_threads(category)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_crm_threads_last_message ON crm_threads(last_message_at)`);
      });
      try {
        tx();
        console.log("[init][crm-thread-status-b3] crm_threads.status CHECK widened to include 'awaiting_confirmation'/'awaiting_grace'");
      } finally {
        // Always restore, even if tx() threw mid-rebuild — a connection
        // left running with FK enforcement off would silently accept
        // dangling references on every write for the rest of this process.
        db.pragma("foreign_keys = ON");
      }
    }
  } catch (e) {
    console.warn("[init][crm-thread-status-b3] status-CHECK widening skipped:", e instanceof Error ? e.message : String(e));
  }

  // SQLite doesn't support ADD COLUMN IF NOT EXISTS, so we catch
  // the "duplicate column" error and ignore it.
  try {
    db.exec(`ALTER TABLE agent_claims ADD COLUMN claim_token_expires_at TEXT`);
  } catch {
    // Column already exists — expected after first migration
  }

  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN external_links TEXT DEFAULT '[]'`);
  } catch {
    // Column already exists
  }

  try {
    db.exec(`ALTER TABLE agent_claims ADD COLUMN source TEXT DEFAULT 'organic'`);
  } catch {
    // Column already exists — expected after first migration
  }

  // ─── agent_claims: the claim rule of decision 11=A ──────────────────────
  // dev-request 2026-10-17-rfb-claim-verifisering-mot-kjent-kontakt. Four
  // additive columns (the farm address the code went to, wrong-code count,
  // admin-queue reason, the typed address kept for audit once the claim is
  // bound to the owner's address) and two new statuses: 'pending_review'
  // (the admin queue) and 'superseded' (a code replaced by a newer one; such
  // rows used to be DELETEd). Existing rows are not changed: the columns
  // start NULL/0 and the status rebuild below copies every row as it is.
  for (const col of ["code_sent_to TEXT", "failed_attempts INTEGER DEFAULT 0", "review_reason TEXT", "claimant_email_typed TEXT"]) {
    try {
      db.exec(`ALTER TABLE agent_claims ADD COLUMN ${col}`);
    } catch {
      // Column already exists — expected after first migration
    }
  }
  // dev-request 2026-10-27-rfb-eierkrav-domeneregel-og-cs-sjekkliste: the rule
  // a claim matched (knowledge-service.ts assessClaimDomain). Additive and
  // idempotent; existing rows keep NULL.
  try {
    db.exec(`ALTER TABLE agent_claims ADD COLUMN recommendation TEXT`);
  } catch {
    // Column already exists — expected after first migration
  }
  // dev-request 2026-11-01-rfb-kravflyt-tal-eiere-fra-e-post (K1): «Send
  // koden på nytt» — how often the same code was sent again, and when (the
  // platform cap counts resends). Additive and idempotent; existing rows
  // start at 0/NULL. A rollback leaves them in place.
  for (const col of ["resend_count INTEGER DEFAULT 0", "resent_at TEXT"]) {
    try {
      db.exec(`ALTER TABLE agent_claims ADD COLUMN ${col}`);
    } catch {
      // Column already exists — expected after first migration
    }
  }
  // dev-request 2026-10-30-rfb-eierkrav-automatisk-vurdering-og-ettklikk,
  // slice A (record-only): the stored owner-claim auto-assessment (JSON,
  // services/claim-assessment.ts) and when it was written. Written only with
  // CLAIM_AUTO_ASSESSMENT_ENABLED === "true". Additive and idempotent;
  // existing rows keep NULL. A rollback leaves them in place.
  for (const col of ["claim_assessment TEXT", "claim_assessment_at TEXT"]) {
    try {
      db.exec(`ALTER TABLE agent_claims ADD COLUMN ${col}`);
    } catch {
      // Column already exists — expected after first migration
    }
  }
  // SQLite cannot ALTER a CHECK, so widening the status list rebuilds the
  // table (same pattern as crm_threads above). The new table is the stored
  // CREATE text with only the CHECK clause swapped, so every column — also
  // ones added later by ALTER, such as vertical_id — keeps its definition and
  // order, and INSERT … SELECT * copies the rows unchanged. Its indexes are
  // read from sqlite_master and recreated. Nothing references agent_claims by
  // FK, trigger or view. If the stored text does not hold the exact old CHECK,
  // nothing is rebuilt: the new statuses then fail at write time (the claim is
  // refused), never silently.
  try {
    const OLD_CLAIM_STATUS_CHECK = "CHECK(status IN ('pending','code_sent','verified','rejected','expired'))";
    const NEW_CLAIM_STATUS_CHECK = "CHECK(status IN ('pending','code_sent','verified','rejected','expired','pending_review','superseded'))";
    const claimsRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_claims'"
    ).get() as { sql: string } | undefined;
    if (claimsRow && !/'pending_review'/.test(claimsRow.sql)) {
      const createNew = claimsRow.sql.replace(/^CREATE TABLE\s+"?agent_claims"?/, "CREATE TABLE agent_claims__claim11a_new");
      if (createNew === claimsRow.sql || !createNew.includes(OLD_CLAIM_STATUS_CHECK)) {
        console.warn("[init][agent-claims-11a] status CHECK not in the expected form — rebuild skipped");
      } else {
        const indexSql = (db.prepare(
          "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='agent_claims' AND sql IS NOT NULL"
        ).all() as Array<{ sql: string }>).map((r) => r.sql);
        // OFF so a row whose agent is gone is copied too, not refused; set
        // outside the transaction (a no-op inside one) and restored as it was.
        const fkWasOn = db.pragma("foreign_keys", { simple: true }) === 1;
        db.pragma("foreign_keys = OFF");
        try {
          db.transaction(() => {
            db.exec(createNew.replace(OLD_CLAIM_STATUS_CHECK, NEW_CLAIM_STATUS_CHECK));
            db.exec(`INSERT INTO agent_claims__claim11a_new SELECT * FROM agent_claims`);
            db.exec(`DROP TABLE agent_claims`);
            db.exec(`ALTER TABLE agent_claims__claim11a_new RENAME TO agent_claims`);
            for (const sql of indexSql) db.exec(sql);
          })();
          console.log("[init][agent-claims-11a] agent_claims.status CHECK widened to include 'pending_review'/'superseded'");
        } finally {
          if (fkWasOn) db.pragma("foreign_keys = ON");
        }
      }
    }
  } catch (e) {
    console.warn("[init][agent-claims-11a] status-CHECK widening skipped:", e instanceof Error ? e.message : String(e));
  }

  // dev-request 2026-10-30-rfb-eierkrav-automatisk-vurdering-og-ettklikk,
  // slice C1 (admin claim-revoke): the pre-grant snapshot that a revoke
  // restores the profile from, and the revoke stamp. Additive and idempotent;
  // existing rows keep NULL (a revoke of such a claim restores only partly,
  // knowledge-service.ts revokeClaimOwnership). A rollback leaves them in place.
  for (const col of ["pre_grant_state TEXT", "revoked_at TEXT", "revoke_note TEXT"]) {
    try {
      db.exec(`ALTER TABLE agent_claims ADD COLUMN ${col}`);
    } catch {
      // Column already exists — expected after first migration
    }
  }
  // Eierkrav B3a («Be om mer bekreftelse», services/claim-request-more.ts):
  // when the request was last sent, by which path, and the admin's note.
  // Additive and idempotent; existing rows keep NULL. A rollback leaves them
  // in place.
  for (const col of ["request_more_at TEXT", "request_more_via TEXT", "request_more_note TEXT"]) {
    try {
      db.exec(`ALTER TABLE agent_claims ADD COLUMN ${col}`);
    } catch {
      // Column already exists — expected after first migration
    }
  }
  // Withheld badge, decline (dev-request 2026-11-06-rfb-krav-for-portal-og-
  // okter-ved-eierskifte, finding merke-vurdering-uten-avslag): when an admin
  // declined the «Verifisert» badge for a verified owner whose badge was
  // withheld, and the note. The owner keeps the profile; the entry leaves the
  // admin queue. Additive and idempotent; existing rows keep NULL. A rollback
  // leaves them in place.
  for (const col of ["badge_declined_at TEXT", "badge_decline_note TEXT"]) {
    try {
      db.exec(`ALTER TABLE agent_claims ADD COLUMN ${col}`);
    } catch {
      // Column already exists — expected after first migration
    }
  }
  // Slice C1: the status 'revoked'. Same rebuild as the 11=A widening above
  // (stored CREATE text with only the CHECK swapped, rows copied unchanged,
  // indexes recreated). Runs after it, so it only ever sees the 11=A CHECK. If
  // the stored text does not hold that exact CHECK, nothing is rebuilt and a
  // revoke fails at write time (its transaction rolls back), never silently.
  try {
    const OLD_CLAIM_STATUS_CHECK = "CHECK(status IN ('pending','code_sent','verified','rejected','expired','pending_review','superseded'))";
    const NEW_CLAIM_STATUS_CHECK = "CHECK(status IN ('pending','code_sent','verified','rejected','expired','pending_review','superseded','revoked'))";
    const claimsRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_claims'"
    ).get() as { sql: string } | undefined;
    if (claimsRow && !/'revoked'/.test(claimsRow.sql)) {
      const createNew = claimsRow.sql.replace(/^CREATE TABLE\s+"?agent_claims"?/, "CREATE TABLE agent_claims__revoke_new");
      if (createNew === claimsRow.sql || !createNew.includes(OLD_CLAIM_STATUS_CHECK)) {
        console.warn("[init][agent-claims-revoke] status CHECK not in the expected form — rebuild skipped");
      } else {
        const indexSql = (db.prepare(
          "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='agent_claims' AND sql IS NOT NULL"
        ).all() as Array<{ sql: string }>).map((r) => r.sql);
        const fkWasOn = db.pragma("foreign_keys", { simple: true }) === 1;
        db.pragma("foreign_keys = OFF");
        try {
          db.transaction(() => {
            db.exec(createNew.replace(OLD_CLAIM_STATUS_CHECK, NEW_CLAIM_STATUS_CHECK));
            db.exec(`INSERT INTO agent_claims__revoke_new SELECT * FROM agent_claims`);
            db.exec(`DROP TABLE agent_claims`);
            db.exec(`ALTER TABLE agent_claims__revoke_new RENAME TO agent_claims`);
            for (const sql of indexSql) db.exec(sql);
          })();
          console.log("[init][agent-claims-revoke] agent_claims.status CHECK widened to include 'revoked'");
        } finally {
          if (fkWasOn) db.pragma("foreign_keys = ON");
        }
      }
    }
  } catch (e) {
    console.warn("[init][agent-claims-revoke] status-CHECK widening skipped:", e instanceof Error ? e.message : String(e));
  }

  // ─── Tier 2: Add seasonality, delivery_radius, min_order_value ──
  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN seasonality TEXT DEFAULT '[]'`);
  } catch {
    // Column already exists
  }
  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN delivery_radius REAL`);
  } catch {
    // Column already exists
  }
  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN min_order_value REAL`);
  } catch {
    // Column already exists
  }

  // ─── Tier 3: A2A protocol versioning fields ─────────────────
  try {
    db.exec(`ALTER TABLE agents ADD COLUMN schema_version TEXT DEFAULT 'urn:a2a:1.0'`);
  } catch {
    // Column already exists
  }
  try {
    db.exec(`ALTER TABLE agents ADD COLUMN agent_version INTEGER DEFAULT 1`);
  } catch {
    // Column already exists
  }

  // ─── Phase 4.13 / WO #5: claim tracking columns ─────────────
  // claimed_by_user_id, claimed_at, claimed_via — populated when the
  // agent's owner takes ownership of the listing. Backfill not needed:
  // existing rows are pre-claim (or admin-manual), and that semantic
  // is captured by NULL claimed_via.
  try {
    db.exec(`ALTER TABLE agents ADD COLUMN claimed_by_user_id TEXT`);
  } catch {
    // Column already exists
  }
  try {
    db.exec(`ALTER TABLE agents ADD COLUMN claimed_at TEXT`);
  } catch {
    // Column already exists
  }
  try {
    db.exec(`ALTER TABLE agents ADD COLUMN claimed_via TEXT`);
  } catch {
    // Column already exists
  }

  // ─── admin-agents-duplicate-merge: merged_into ──────────────
  // Set to the survivor agent's id when this row is deactivated by
  // POST /admin/agents/duplicate-merge (dev-request duplicate-merge lever).
  // NULL means "not merged away". Combined with is_active = 0 on the same
  // write, this is what marks a row as a resolved duplicate rather than a
  // regular deactivation. Idempotent ALTER, same pattern as
  // claimed_by_user_id/claimed_at/claimed_via directly above.
  try {
    db.exec(`ALTER TABLE agents ADD COLUMN merged_into TEXT`);
  } catch {
    // Column already exists
  }

  // ─── Add is_owner column to analytics tables ─────────────────
  // Allows filtering out owner/developer traffic in dashboard
  for (const table of ["analytics_page_views", "analytics_queries", "analytics_agent_views"]) {
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN is_owner INTEGER DEFAULT 0`);
    } catch {
      // Column already exists
    }
  }

  // ─── traffic_category on analytics_agent_views (2026-10-04) ──
  // Nullable, additive: NULL marks a legacy row written before trackAgentView
  // classified its traffic (see humanAgentViewSql at the top of this file).
  // Metadata-only ALTER — no backfill, no index (readers already narrow by
  // agent_id / created_at).
  try {
    db.exec(`ALTER TABLE analytics_agent_views ADD COLUMN traffic_category TEXT`);
  } catch {
    // Column already exists
  }

  // ─── Add status_code to page_views ───────────────────────────
  // Lets us measure what AI bots actually hit — 200 vs 301 vs 404 —
  // so the fuzzy-redirect fix's effect is visible in analytics.
  try {
    db.exec(`ALTER TABLE analytics_page_views ADD COLUMN status_code INTEGER`);
  } catch {
    // Column already exists
  }

  // ─── client_class on page views (2026-10-13) ──────────────────
  // dev-request 2026-10-13-statistikk-riktig-for-investorer, S1: the class of
  // the full User-Agent at write time (traffic-classifier.ts clientClassForUA).
  // Nullable, additive, metadata-only ALTER; NULL marks a row written before
  // the column, which readers classify from its session_id as before.
  try {
    db.exec(`ALTER TABLE analytics_page_views ADD COLUMN client_class TEXT`);
  } catch {
    // Column already exists
  }

  // dev-request 2026-10-13-statistikk-riktig-for-investorer, S2: the same
  // write-time client class on search rows (NULL = row written before).
  try {
    db.exec(`ALTER TABLE analytics_queries ADD COLUMN client_class TEXT`);
  } catch {
    // Column already exists
  }
  // …and the HTTP status of each MCP/A2A call, so a rejected call (429 from a
  // rate limiter, 4xx/5xx) is not counted as a search (NULL = row written before).
  try {
    db.exec(`ALTER TABLE analytics_mcp_calls ADD COLUMN status_code INTEGER`);
  } catch {
    // Column already exists
  }
  // …and, for A2A requests, whether the request counts as an AI lookup: an
  // external caller (not spam, a probe or our own traffic) that got data back,
  // under the per-IP cap (1), else 0 — as the A2A routers decide. NULL = not an
  // A2A request, or written before 2026-10-14. «AI-søk» counts only 1
  // (dev-request 2026-10-13-statistikk-riktig-for-investorer, S7).
  try {
    db.exec(`ALTER TABLE analytics_mcp_calls ADD COLUMN countable INTEGER`);
  } catch {
    // Column already exists
  }

  // ─── B4 (dev-request 2026-09-24-ai-sok-bli-svaret-rfb): inbound UTM ──
  // Nullable, additive columns. Plain ALTER TABLE ADD COLUMN is a
  // metadata-only change in SQLite (no table rewrite, safe on ~1.3M rows).
  // Deliberately NO index and NO backfill (either would scan the table).
  for (const col of ["utm_source", "utm_medium", "utm_campaign"]) {
    try {
      db.exec(`ALTER TABLE analytics_page_views ADD COLUMN ${col} TEXT`);
    } catch {
      // Column already exists
    }
  }

  // ─── Add source column to conversations ──────────────────────
  // Tracks where a conversation originated: a2a, mcp, web, api
  try {
    db.exec(`ALTER TABLE conversations ADD COLUMN source TEXT DEFAULT 'api'`);
  } catch {
    // Column already exists
  }

  // ─── Add is_internal column to conversations ─────────────────
  // (rfb-samtaler dev-request 2026-07-04, item 3) Flags a conversation as OUR
  // OWN internal traffic — verifier probes, loop-dispatcher/fleet runs, health
  // checks, owner/admin/CI requests — so the public /samtaler counters can
  // report EXTERNAL traffic only. The write-time classifier lives in
  // conversation-service.ts (isInternalTraffic).
  //
  // Safety (data-model touch, deliberately conservative):
  //   • ADDITIVE only, NOT NULL DEFAULT 0 → every existing row reads as
  //     external (0) until an explicit backfill flips a clearly-internal one.
  //     No column is dropped or renamed, no row is rewritten by this migration.
  //   • Idempotent — guarded on "duplicate column name" so re-runs are no-ops.
  //   • Single-revert rollback — reverting the code makes getSourceStats() count
  //     every row again (totals reappear); this column can stay harmlessly, or
  //     be reset via conversationService.resetInternalFlags().
  try {
    db.exec(`ALTER TABLE conversations ADD COLUMN is_internal INTEGER NOT NULL DEFAULT 0`);
  } catch (e: any) {
    if (!String(e?.message || '').includes('duplicate column name')) throw e;
    // Column already exists — idempotent, safe to ignore
  }

  // ─── Add traffic_class to conversations (a2a spam guard, 2026-10-04) ──
  // 'external' | 'probe' | 'spam' — what services/a2a-traffic-classifier.ts
  // decided about the traffic that created the row. Internal-ness keeps its
  // ONE home in is_internal above. Public counters/lists read the shared
  // COUNTABLE_CONV_SQL predicate (is_internal=0 AND traffic_class='external').
  // Same safety idiom as is_internal: additive, NOT NULL DEFAULT 'external'
  // (every existing row stays publicly counted until the explicit admin
  // backfill POST /admin/conversations/traffic-class-backfill moves it),
  // idempotent on "duplicate column name". traffic_class_backfilled_at marks
  // the rows that backfill changed, so its {reset:true} reverts exactly those.
  try {
    db.exec(`ALTER TABLE conversations ADD COLUMN traffic_class TEXT NOT NULL DEFAULT 'external'`);
  } catch (e: any) {
    if (!String(e?.message || '').includes('duplicate column name')) throw e;
    // Column already exists — idempotent, safe to ignore
  }
  try {
    db.exec(`ALTER TABLE conversations ADD COLUMN traffic_class_backfilled_at TEXT`);
  } catch (e: any) {
    if (!String(e?.message || '').includes('duplicate column name')) throw e;
    // Column already exists — idempotent, safe to ignore
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_conversations_seller_traffic ON conversations(seller_agent_id, traffic_class)`);

  // ─── M1 (Phase 5.4a): magic_links.used_at ───────────────────
  // Tracks WHEN a magic-link token was actually used (clicked & redeemed).
  // Backfill for already-used rows: copy created_at as best-available estimate.
  try {
    db.exec(`ALTER TABLE magic_links ADD COLUMN used_at TEXT`);
  } catch (e: any) {
    if (!String(e?.message || '').includes('duplicate column name')) throw e;
    // Column already exists — idempotent, safe to ignore
  }
  try {
    db.exec(`UPDATE magic_links SET used_at = created_at WHERE used = 1 AND used_at IS NULL`);
  } catch (e) {
    // backfill is best-effort
  }


  // ─── Phase 4.6a — vertical_id column on per-vertical tables ───
  // Multi-vertical groundwork: every per-tenant row belongs to exactly
  // one vertical. Default 'rfb' on existing rows means RFB is unaffected.
  // Phase 4.6b will start filtering queries by vertical_id; until then
  // this column is dormant data.
  //
  // SQLite supports NOT NULL DEFAULT on ALTER TABLE — existing rows
  // backfill automatically. Note: we don't add the column in CREATE TABLE
  // because that requires editing 22 multi-line statements with embedded
  // CHECK/DEFAULT clauses (regex-prone). The ALTER block below runs every
  // boot and is idempotent (try/catch on duplicate-column).
  for (const table of [
    "agents",
    "agent_blocklist",
    "agent_claims",
    "agent_knowledge",
    "agent_metrics",
    "analytics_agent_views",
    "analytics_page_views",
    "analytics_queries",
    "chain_prices",
    "conversations",
    "crm_actions",
    "crm_contacts",
    "crm_messages",
    "crm_outbox",
    "crm_threads",
    "interactions",
    "listings",
    "magic_links",
    "messages",
    "platform_triggers",
    "producer_observations",
    "tasks",
  ]) {
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN vertical_id TEXT NOT NULL DEFAULT 'rfb'`);
    } catch {
      // Column already exists — expected after first migration
    }
  }

  // Index for the hottest table (agents). Other tables get indexes
  // when Phase 4.6b starts filtering on them.
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_vertical_id ON agents(vertical_id)`);
  } catch {
    // Index already exists
  }

  // ─── crm_contacts uniqueness: (email) → (email, vertical_id) ──
  //
  // dev-requests/2026-07-27-crm-plattformadskillelse-opplevagent.md, steg 2.
  // Daniels valg A, ordrett: «gå for adskilte kontakter.» One person who is a
  // customer on BOTH rettfrabonden.com and opplevagent.no must be two separate
  // contacts — not one shared row whose thread history mixes the platforms.
  // The old UNIQUE(email) made that impossible to even represent: the second
  // platform's INSERT would fail outright.
  //
  // Safe on live data by construction. Every existing row is vertical_id='rfb'
  // (nothing wrote the column until this PR), so the composite index holds on
  // exactly the same row set the single-column one did — it cannot fail on
  // existing data, and there is nothing to de-duplicate first.
  //
  // The two statements run in ONE TRANSACTION, so there is no window between
  // them at all — SQLite has fully transactional DDL. The first version argued
  // for a careful ordering instead (CREATE before DROP, so a crash in between
  // leaves the table more constrained rather than less), but an ordering
  // argument is only as good as the next person who reorders the lines, and a
  // mutation swapping them was undetectable by any test: "what happens if the
  // process dies between two synchronous statements" is not observable from a
  // test process. BEGIN/COMMIT makes the hazard structurally impossible rather
  // than merely documented, which is the better of the two.
  //
  // Idempotent ACROSS BOOTS, not merely across DB states — REVIEW B1. This runs
  // on every single boot, so the pair below has to be a no-op on boot 2, 3, 4…
  // It is, now that nothing re-creates the single-column index earlier in this
  // file (see the note in the crm_contacts DDL block). The first draft did
  // re-create it, and the result was a crash loop the moment one legitimate
  // cross-vertical contact existed. Reproduced before fixing:
  //     boot 1  → OK, two contacts sharing an email on two platforms
  //     boot 2  → THREW: UNIQUE constraint failed: crm_contacts.email
  //
  // NOT freely reversible any more, and that is worth stating plainly: a plain
  // `git revert` of this change restores the UNIQUE(email) index, which will
  // fail to build against exactly the data steg 2 exists to allow — the same
  // crash, arrived at deliberately. Reverting safely means de-duplicating
  // crm_contacts first (keep the 'rfb' row, re-point its threads), THEN
  // reverting. Do not treat this as a one-command rollback.
  try {
    db.exec(`
      BEGIN;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_contacts_email_vertical_unique ON crm_contacts(email, vertical_id);
        DROP INDEX IF EXISTS idx_crm_contacts_email_unique;
      COMMIT;
    `);
  } catch {
    // Already migrated, or the CREATE failed on genuinely duplicate data. Either
    // way the transaction rolls back, so the table is never left half-migrated.
    try { db.exec(`ROLLBACK`); } catch { /* no transaction open — nothing to undo */ }
  }

  // ─── CRM steg 6 — crm_contacts.provider_id (kontakt ↔ opplevagent-produsent) ───
  //
  // dev-requests/2026-07-27-crm-plattformadskillelse-opplevagent.md, steg 6 / funn 6.
  //
  // Option (a) from the spec: a nullable `provider_id` column NEXT TO `agent_id`,
  // not option (b)'s generic (vertical_id, entity_id) pair replacing both. The
  // pair would rewrite every read site that joins on agent_id — listContacts,
  // getContactDetail, the marketing pool VIEW, and the PR-38 outreach_sent_log
  // auto-record trigger whose `agent_id IS NOT NULL` guard is load-bearing for
  // suppression — for zero functional gain over two well-guarded columns.
  //
  // provider_id points at experience_providers.id in experiences.db — a DIFFERENT
  // database file, so it can never be a REFERENCES clause. Row existence is
  // enforced in code (crm-service validates against the experiences DB before
  // writing); what the schema CAN enforce is the spec's invariant «en kontakt kan
  // aldri peke på en entitet i feil vertical», via the triggers below: agent_id
  // only on rfb contacts, provider_id only on experiences contacts.
  // COALESCE(vertical_id,'rfb') matches how every reader treats a legacy NULL.
  try {
    db.exec(`ALTER TABLE crm_contacts ADD COLUMN provider_id TEXT`);
  } catch {
    // Column already exists — expected after first migration
  }
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_crm_contacts_provider ON crm_contacts(provider_id)`);
  } catch {
    // Index already exists
  }

  // ─── crm_contacts.retention_last_{inbound,outbound}_at (slettefrist slice A) ───
  // dev-request 2026-10-12-slettefrist-korrespondanse-og-oversettelser, slice A
  // (services/privacy-retention.ts). The nightly 24-month retention job deletes
  // a contact's old threads/messages but KEEPS the crm_contacts row (status,
  // agent_id, provider_id are suppression memory). Before deleting the
  // messages it records here the latest inbound time (COALESCE(sent_at,
  // received_at)) and the latest outbound sent_at of the deleted messages, so
  // every lifetime «has ever replied» / «was ever contacted» reader gives the
  // same answer after the cleanup as before (AC1). NULL = nothing deleted.
  // Additive, idempotent ALTERs; no index (only read joined via the contact).
  for (const col of ["retention_last_inbound_at", "retention_last_outbound_at"]) {
    try {
      db.exec(`ALTER TABLE crm_contacts ADD COLUMN ${col} TEXT`);
    } catch {
      // Column already exists — expected after first migration
    }
  }

  // Healing sweep, BEFORE the triggers exist: classifyEmail() used to match every
  // vertical's contacts against the RFB `agents` table, so an experiences contact
  // whose email happened to match an RFB producer got agent_id pointing at the
  // wrong vertical's entity. Clear those links (the contact row itself stays).
  // Runs every boot; 0 rows affected after the first pass. Each cleared row is
  // logged to crm_actions so the un-linking shows in the contact's history
  // rather than happening silently.
  try {
    const crossLinked = db
      .prepare(
        `SELECT id, email, agent_id, COALESCE(vertical_id,'rfb') AS vertical_id FROM crm_contacts
          WHERE agent_id IS NOT NULL AND COALESCE(vertical_id,'rfb') != 'rfb'`,
      )
      .all() as Array<{ id: string; email: string; agent_id: string; vertical_id: string }>;
    if (crossLinked.length > 0) {
      const clear = db.prepare(`UPDATE crm_contacts SET agent_id = NULL WHERE id = ?`);
      const logIt = db.prepare(
        `INSERT INTO crm_actions (id, contact_id, type, actor, payload)
         VALUES (lower(hex(randomblob(16))), ?, 'crm_cross_vertical_agent_link_cleared', 'system', ?)`,
      );
      for (const row of crossLinked) {
        clear.run(row.id);
        logIt.run(
          row.id,
          JSON.stringify({
            email: row.email,
            cleared_agent_id: row.agent_id,
            contact_vertical: row.vertical_id,
            reason: "steg 6: agent_id må aldri peke på tvers av vertical (funn 6)",
          }),
        );
      }
      console.log(
        `[migration] steg 6: cleared ${crossLinked.length} cross-vertical agent_id link(s) on crm_contacts`,
      );
    }
  } catch (e) {
    console.error(`[migration] steg 6 cross-vertical healing sweep failed:`, e);
  }

  // The vertical-safety triggers. DROP+CREATE every boot so a future edit to the
  // trigger body actually lands (CREATE TRIGGER IF NOT EXISTS would silently keep
  // the old body forever).
  try {
    db.exec(`
      DROP TRIGGER IF EXISTS trg_crm_contacts_agent_vertical_ins;
      CREATE TRIGGER trg_crm_contacts_agent_vertical_ins
      BEFORE INSERT ON crm_contacts
      WHEN NEW.agent_id IS NOT NULL AND COALESCE(NEW.vertical_id,'rfb') != 'rfb'
      BEGIN
        SELECT RAISE(ABORT, 'crm_contact_agent_id_wrong_vertical');
      END;

      DROP TRIGGER IF EXISTS trg_crm_contacts_agent_vertical_upd;
      CREATE TRIGGER trg_crm_contacts_agent_vertical_upd
      BEFORE UPDATE ON crm_contacts
      WHEN NEW.agent_id IS NOT NULL AND COALESCE(NEW.vertical_id,'rfb') != 'rfb'
      BEGIN
        SELECT RAISE(ABORT, 'crm_contact_agent_id_wrong_vertical');
      END;

      DROP TRIGGER IF EXISTS trg_crm_contacts_provider_vertical_ins;
      CREATE TRIGGER trg_crm_contacts_provider_vertical_ins
      BEFORE INSERT ON crm_contacts
      WHEN NEW.provider_id IS NOT NULL AND COALESCE(NEW.vertical_id,'rfb') != 'experiences'
      BEGIN
        SELECT RAISE(ABORT, 'crm_contact_provider_id_wrong_vertical');
      END;

      DROP TRIGGER IF EXISTS trg_crm_contacts_provider_vertical_upd;
      CREATE TRIGGER trg_crm_contacts_provider_vertical_upd
      BEFORE UPDATE ON crm_contacts
      WHEN NEW.provider_id IS NOT NULL AND COALESCE(NEW.vertical_id,'rfb') != 'experiences'
      BEGIN
        SELECT RAISE(ABORT, 'crm_contact_provider_id_wrong_vertical');
      END;
    `);
  } catch (e) {
    console.error(`[migration] steg 6 vertical-safety triggers failed:`, e);
  }

  // Dashboards filter analytics by vertical_id (rfb vs dental) — index the
  // analytics tables so the per-vertical WHERE clauses stay cheap.
  for (const [idx, tbl] of [
    ["idx_analytics_page_views_vertical", "analytics_page_views"],
    ["idx_analytics_queries_vertical", "analytics_queries"],
    ["idx_analytics_agent_views_vertical", "analytics_agent_views"],
  ]) {
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS ${idx} ON ${tbl}(vertical_id, created_at)`);
    } catch {
      // Index already exists
    }
  }

  // ─── Backfill: dental page views misattributed as 'rfb' ───────
  // finn-tannlege.com went live 2026-06-04, but the analytics middleware
  // didn't stamp vertical_id until the vertical-split PR — so every dental
  // page view between launch and deploy sits with the default 'rfb'.
  // Best-effort re-tag: these path prefixes are served ONLY by the dental
  // SEO router (dental-seo.ts) and can't be rfb traffic. Shared paths
  // ("/", "/sok", "/om", sitemap/robots/llms) are ambiguous without the
  // Host header and intentionally stay as-is.
  // Migration-flagged: runs once, safe on fresh DBs (0 rows updated).
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))`);
    const alreadyRan = db.prepare("SELECT 1 FROM migrations WHERE name = 'backfill_dental_vertical_v1'").get();
    if (!alreadyRan) {
      const result = db.prepare(`
        UPDATE analytics_page_views
        SET vertical_id = 'dental'
        WHERE vertical_id = 'rfb'
          AND (
            path LIKE '/klinikk/%'
            OR path LIKE '/fylke/%'
            OR path LIKE '/spesialitet/%'
            OR path LIKE '/sted/%'
            OR path = '/hvordan-det-fungerer'
            OR path LIKE '/api/tannlege%'
          )
      `).run();
      db.prepare("INSERT INTO migrations (name) VALUES ('backfill_dental_vertical_v1')").run();
      if (result.changes > 0) {
        console.log(`\u{1F9F9} Migration backfill_dental_vertical_v1: re-tagged ${result.changes} page view(s) as dental`);
      }
    }
  } catch (err) {
    console.error("Migration backfill_dental_vertical_v1 failed:", err);
  }


  // ─── Phase 4.9a — agent_knowledge.curated_fields ──────────────
  // Customer-curated content protection: when CS-agent applies a
  // customer-requested change (about-text, opening hours, contact info),
  // the field is locked here. Enrichment-agent must check curated_fields
  // before PUT and skip locked fields — otherwise customer's preferred
  // text gets overwritten on next crawl.
  //
  // Schema: JSON object, keyed by field name.
  //   {
  //     "about": {"locked_at": "ISO", "by": "rfb-customer-service",
  //               "thread_id": "<gmail-thread>", "request_summary": "..."},
  //     "opening_hours": {...}
  //   }
  // Empty {} = no locks (default for all existing rows).
  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN curated_fields TEXT NOT NULL DEFAULT '{}'`);
  } catch {
    // Column already exists — expected after first migration
  }


  // ─── orch-pr-87 — agent_knowledge.sweep_round + sweep_processed_at ─
  // Systematic-sweep observability (PHASE5: full-sweep design,
  // 2026-05-23). `sweep_processed_at` is set on every verifier write
  // (see applyVerifierOutcome in lokal-agent-verifier.ts). `sweep_round`
  // is reserved for app-layer computation (current v1 leaves the column
  // at its default of 0; the useful signal today is the min/max of
  // sweep_processed_at, exposed via getSweepStatus() and the
  // GET /admin/verifier/sweep-status endpoint).
  //
  // Both ALTERs are wrapped in try/catch — idempotent across re-runs.
  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN sweep_round INTEGER NOT NULL DEFAULT 0`);
  } catch {
    // Column already exists — expected after first migration
  }
  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN sweep_processed_at TEXT`);
  } catch {
    // Column already exists — expected after first migration
  }


  // ─── Phase 4.10c-2 Steg 1 — DB-trigger: auto-update last_outbound_at ─
  // Whenever a crm_messages row is INSERTed with direction='out' AND
  // delivery_status='sent', set the parent thread's last_outbound_at if
  // either it's NULL or the new sent_at is newer. Closes the duplicate-send
  // bug where the agent never knew an outbound had already been sent.
  //
  // Idempotent: CREATE TRIGGER IF NOT EXISTS — safe to re-run on every boot.
  // Catches every write path including manual scripts, future agents,
  // Resend-webhooks if/when added — not just the composeNewThread path.
  //
  // Origin: orchestrator work-order #2 (run-2026-05-03T1940-platform-orchestrator-rfb).
  try {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_update_thread_outbound_at
        AFTER INSERT ON crm_messages
        FOR EACH ROW
        WHEN NEW.direction = 'out' AND NEW.delivery_status = 'sent'
        BEGIN
          UPDATE crm_threads
          SET last_outbound_at = NEW.sent_at,
              updated_at = datetime('now')
          WHERE id = NEW.thread_id
            AND (last_outbound_at IS NULL OR last_outbound_at < NEW.sent_at);
        END
    `);
  } catch (err) {
    console.error("Migration trg_update_thread_outbound_at failed:", err);
  }

  // ─── Idempotent backfill: same migration block as the trigger ────
  // Catch threads that were created before the trigger landed, OR that
  // were INSERTed with delivery_status='sent' via paths not covered by
  // composeNewThread (which already sets last_outbound_at synchronously).
  // Safe re-run: WHERE filter ensures only NULL→MAX(sent_at) updates.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))`);
    const alreadyRan = db.prepare("SELECT 1 FROM migrations WHERE name = 'backfill_last_outbound_at_v1'").get();
    if (!alreadyRan) {
      const result = db.prepare(`
        UPDATE crm_threads
        SET last_outbound_at = (
              SELECT MAX(sent_at)
              FROM crm_messages
              WHERE crm_messages.thread_id = crm_threads.id
                AND direction = 'out'
                AND delivery_status = 'sent'
            ),
            updated_at = datetime('now')
        WHERE last_outbound_at IS NULL
          AND EXISTS (
            SELECT 1 FROM crm_messages
            WHERE crm_messages.thread_id = crm_threads.id
              AND direction = 'out'
              AND delivery_status = 'sent'
          )
      `).run();
      db.prepare("INSERT INTO migrations (name) VALUES ('backfill_last_outbound_at_v1')").run();
      if (result.changes > 0) {
        console.log(`🧹 Migration backfill_last_outbound_at_v1: updated ${result.changes} thread(s)`);
      }
    }
  } catch (err) {
    console.error("Migration backfill_last_outbound_at_v1 failed:", err);
  }

  // ─── dev-request 2026-08-09-cs-rutine-to-plattformer-og-tradhistorikk,
  // skive 1.2 — backfill crm_outbox 'completed' rows into crm_messages ──────
  //
  // PROBLEM: POST /threads/:id/send has always queued a crm_outbox row,
  // sent (or drafted) the message, and logged a crm_actions row — but never
  // wrote a crm_messages row. So every reply sent through that route before
  // this fix is invisible in the thread's own message history: message_count
  // never grew, the thread looked unanswered, and a human or the CS-agent
  // reading the thread could not tell it had already been answered.
  //
  // FIX (forward-looking): crmService.recordOutboundReply(), called from the
  // route now, closes this for every NEW send. This block is the backward
  // half — it promotes every EXISTING crm_outbox row with status='completed'
  // into the crm_messages row it always should have produced, using the
  // outcome recorded on the outbox row itself (intent='resend_send' ->
  // delivery_status='sent'; intent='gmail_draft' -> 'draft_in_gmail', since
  // "completed" for a gmail_draft means the CS-agent created the draft, not
  // that Daniel actually sent it — see the sibling /outbox/:id/result
  // handler, which makes the exact same distinction).
  //
  // IDEMPOTENT: the backfilled row's id is deterministic —
  // 'msg-backfill-<outboxId>' — and the INSERT is OR IGNORE, so re-running
  // this block (even outside the migrations-table gate below) can never
  // double-insert. Only outbox rows with a live thread_id are eligible
  // (thread_id is nullable on crm_outbox but NOT NULL on crm_messages).
  //
  // After the insert, recompute the denormalized thread rollups
  // (message_count / last_message_at / last_inbound_at / last_outbound_at)
  // for every affected thread — the AFTER INSERT trigger above only touches
  // last_outbound_at, and only for delivery_status='sent' rows.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))`);
    const alreadyRanOutboxBackfill = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'backfill_outbox_completed_to_crm_messages_v1'"
    ).get();
    if (!alreadyRanOutboxBackfill) {
      const outboxBackfillResult = db.prepare(`
        INSERT OR IGNORE INTO crm_messages
          (id, thread_id, direction, from_email, to_emails, cc_emails, subject, body_text, body_html, snippet,
           sent_at, received_at, raw_metadata, delivery_status, vertical_id)
        SELECT
          'msg-backfill-' || o.id,
          o.thread_id,
          'out',
          'kontakt@rettfrabonden.com',
          o.to_emails,
          COALESCE(o.cc_emails, '[]'),
          o.subject,
          o.body_text,
          o.body_html,
          SUBSTR(COALESCE(o.body_text, ''), 1, 200),
          CASE WHEN o.intent = 'resend_send' THEN COALESCE(o.processed_at, o.created_at) ELSE NULL END,
          COALESCE(o.processed_at, o.created_at),
          json_object('source', 'backfill-outbox-to-crm-messages-v1', 'outboxId', o.id, 'intent', o.intent, 'createdBy', o.created_by),
          CASE WHEN o.intent = 'resend_send' THEN 'sent' ELSE 'draft_in_gmail' END,
          COALESCE(o.vertical_id, 'rfb')
        FROM crm_outbox o
        WHERE o.status = 'completed'
          AND o.thread_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM crm_messages m WHERE m.id = 'msg-backfill-' || o.id
          )
          -- Belt-and-suspenders against double-counting a send this migration
          -- never needed to touch: this gate is only meant for outbox rows
          -- that predate crmService.recordOutboundReply() (which now writes a
          -- LIVE crm_messages row synchronously at send time, going forward).
          -- In production the migrations-table gate above means this whole
          -- block runs exactly once, at the first boot after deploy, before
          -- any new send can happen — so this can never fire there. It matters
          -- for a DB that is migrated more than once in its lifetime (e.g. a
          -- test harness re-booting schema on a live DB): without it, an
          -- already-recorded live send would get a SECOND, redundant
          -- crm_messages row here and double-count message_count.
          AND NOT EXISTS (
            SELECT 1 FROM crm_messages m2
            WHERE m2.thread_id = o.thread_id AND m2.direction = 'out'
              AND m2.subject = o.subject AND m2.body_text = o.body_text
          )
      `).run();

      if (outboxBackfillResult.changes > 0) {
        const recompute = db.prepare(`
          UPDATE crm_threads
          SET message_count = (SELECT COUNT(*) FROM crm_messages WHERE crm_messages.thread_id = crm_threads.id),
              last_message_at = (SELECT MAX(sent_at) FROM crm_messages WHERE crm_messages.thread_id = crm_threads.id),
              last_inbound_at = (SELECT MAX(sent_at) FROM crm_messages WHERE crm_messages.thread_id = crm_threads.id AND direction = 'in'),
              last_outbound_at = (SELECT MAX(sent_at) FROM crm_messages WHERE crm_messages.thread_id = crm_threads.id AND direction = 'out' AND delivery_status = 'sent'),
              updated_at = datetime('now')
          WHERE id IN (
            SELECT DISTINCT thread_id FROM crm_outbox WHERE status = 'completed' AND thread_id IS NOT NULL
          )
        `).run();
        console.log(`🧹 Migration backfill_outbox_completed_to_crm_messages_v1: inserted ${outboxBackfillResult.changes} crm_messages row(s), recomputed rollups on ${recompute.changes} thread(s)`);
      }

      db.prepare("INSERT INTO migrations (name) VALUES ('backfill_outbox_completed_to_crm_messages_v1')").run();
    }
  } catch (err) {
    console.error("Migration backfill_outbox_completed_to_crm_messages_v1 failed:", err);
  }


  // ─── One-time cleanup: reset all test verifications ──────────
  // No real sellers have claimed yet — all is_verified=1 entries
  // are from development/testing. Reset them to 0 and clean claims.
  // Uses a migration flag so this only runs once.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))`);
    const alreadyRan = db.prepare("SELECT 1 FROM migrations WHERE name = 'reset_test_verifications_v1'").get();
    if (!alreadyRan) {
      const resetCount = db.prepare("UPDATE agents SET is_verified = 0 WHERE is_verified = 1").run().changes;
      db.prepare("DELETE FROM agent_claims").run();
      db.prepare("INSERT INTO migrations (name) VALUES ('reset_test_verifications_v1')").run();
      if (resetCount > 0) {
        console.log(`🧹 Migration: reset ${resetCount} test verifications and cleared all claims`);
      }
    }
  } catch (err) {
    console.error("Migration reset_test_verifications failed:", err);
  }

  // ─── Phase 5.1 — verify-first schema (WO #7, 2026-05-05) ─────
  // Adds the columns that lokal-agent-verifier (WO #8, future) will
  // populate. All seven columns get safe defaults so the existing
  // 1416 agents start as `unverified`/`thin` and the marketing
  // pipeline keeps reading from the legacy uncontacted-pool until
  // WO #9 switches it to outreach_ready_pool.
  //
  // Reference: PHASE5-DATA-QUALITY-PLAN.md §3.1
  for (const stmt of [
    `ALTER TABLE agent_knowledge ADD COLUMN field_provenance TEXT NOT NULL DEFAULT '{}'`,
    `ALTER TABLE agent_knowledge ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unverified'`,
    `ALTER TABLE agent_knowledge ADD COLUMN enrichment_status TEXT NOT NULL DEFAULT 'thin'`,
    `ALTER TABLE agent_knowledge ADD COLUMN outreach_eligible_at TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN last_verified_at TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN last_http_check_at TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN last_http_status INTEGER`,
    // ─── PR-21 / WO-19 (2026-05-10): link-freshness probe ───
    // url_last_probed: ISO timestamp of the last HEAD/GET probe of agent.url
    // url_last_status: HTTP status returned (0 = network failure / abort).
    // Together with the outreach_ready_pool VIEW these enforce a 30d freshness
    // window so marketing never emails an agent whose homepage 4xx/5xx's.
    `ALTER TABLE agent_knowledge ADD COLUMN url_last_probed TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN url_last_status INTEGER`,
  ]) {
    try {
      db.exec(stmt);
    } catch {
      // Column already exists — expected after first migration
    }
  }

  // ─── dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction ──
  // homepage_fetch_attempts: consecutive homepage-provenance-batch fetch
  //   failures for this agent (any successful fetch resets it to 0).
  // homepage_unreachable_since: set when attempts reaches 3 — parks the agent
  //   out of the batch auto-select until 30 days have passed, so each run
  //   stops re-fetching the same dead/aggregator URLs.
  for (const stmt of [
    `ALTER TABLE agent_knowledge ADD COLUMN homepage_fetch_attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE agent_knowledge ADD COLUMN homepage_unreachable_since TEXT`,
    // dev-request 2026-10-10-rfb-homepage-refresh-kategorinavn-som-produkter:
    // see the CREATE TABLE comment — rotation key for the content-refresh auto-select.
    `ALTER TABLE agent_knowledge ADD COLUMN homepage_content_checked_at TEXT`,
  ]) {
    try {
      db.exec(stmt);
    } catch {
      // Column already exists — expected after first migration
    }
  }

  // ─── dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction
  // (item 3) — domain-coherence reconciliation parking ──────────────────────
  // domain_reconciliation_checked_at: ISO timestamp of the last
  //   /admin/verifier/domain-coherence-sweep apply-mode pass that looked at
  //   this agent and did NOT auto-fix it (coherent / manual_review_needed /
  //   circular_scramble_candidate outcome).
  // domain_reconciliation_outcome: 'no_action_needed' | 'manual_review_needed'
  //   | 'circular_scramble_candidate' — what the sweep decided, for
  //   observability/debugging.
  // domain_reconciliation_reason_snapshot: the agent_knowledge.
  //   verification_review_reason value AT the time of the check, so the
  //   backoff-exclusion query can tell "still the same problem" (skip) apart
  //   from "something new happened since" (don't permanently silence —
  //   re-surface even inside the 30-day window).
  for (const stmt of [
    `ALTER TABLE agent_knowledge ADD COLUMN domain_reconciliation_checked_at TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN domain_reconciliation_outcome TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN domain_reconciliation_reason_snapshot TEXT`,
  ]) {
    try {
      db.exec(stmt);
    } catch {
      // Column already exists — expected after first migration
    }
  }

  // ─── dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction
  // (item 6 follow-up) — pending_verify no-progress parking ────────────────
  // pending_verify_no_progress_count: increments every time a re-verification
  //   of a `pending_verify` agent (via the bulk sweep in
  //   src/services/verifier-sweep.ts / applyVerifierOutcome) resolves BACK to
  //   `pending_verify` — i.e. the gate re-fails for the same structural reason
  //   (deriveVerificationStatus's `!passes` branch) and no new data (email,
  //   Brreg fix, etc.) was acquired. Any outcome OTHER than `pending_verify`
  //   (verified / review_required / data_insufficient — real progress) fully
  //   resets this to 0.
  // pending_verify_parked_since: stamped once pending_verify_no_progress_count
  //   reaches 3 consecutive no-progress outcomes — parks the agent out of
  //   pickPendingVerifyBatch's auto-select for 30 days, same shape as
  //   PR #248's homepage_fetch_attempts/homepage_unreachable_since idiom in
  //   marketplace.ts and the domain_reconciliation_checked_at idiom in
  //   lokal-agent-verifier.ts's pickReviewQueueBatch — this stops the bulk
  //   sweep from burning wall-clock/compute re-probing website/Brreg
  //   reachability on a cohort (a real ~817-row prod tail) that is proven
  //   unresolvable by re-verification alone because it's missing data the
  //   sweep has no way to acquire (e.g. a missing email). Reset to NULL the
  //   moment real progress happens (any non-pending_verify outcome).
  for (const stmt of [
    `ALTER TABLE agent_knowledge ADD COLUMN pending_verify_no_progress_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE agent_knowledge ADD COLUMN pending_verify_parked_since TEXT`,
  ]) {
    try {
      db.exec(stmt);
    } catch {
      // Column already exists — expected after first migration
    }
  }

  // ─── dev-request 2026-10-27-parkering-released-reparked-tellere — append-only
  // event log for pending_verify parking releases/re-parks, read by
  // GET /admin/outreach-ready-pool/stats (24h / prev-24h counters). Written
  // only by applyVerifierOutcome and the pending-verify-unpark lever; purely
  // observational, no gate reads it.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_verify_parking_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('released','reparked')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_pv_parking_events_kind_created
        ON pending_verify_parking_events(kind, created_at);
    `);
  } catch {
    // best-effort
  }

  // ─── dev-request 2026-11-11-verifier-ny-verifisering-og-delta-ledd (slice B)
  // — append-only log of "this verifier run set this agent to verified". One
  // row per verified outcome, written only by applyVerifierOutcome
  // (lokal-agent-verifier.ts), keyed on the run's runStartedAt. Read by
  // GET /admin/verifier/claim-counts?kind=agents_verified (delta mode) so the
  // per-run agents_verified claim is probed against what the run actually
  // did, not against agent_knowledge's CURRENT status/last_verified_at, which
  // later runs overwrite. Purely observational, no gate reads it.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS verifier_verified_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        run_started_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_verifier_verified_events_run
        ON verifier_verified_events(run_started_at);
    `);
  } catch {
    // best-effort
  }

  // ─── dev-request 2026-10-26-lokal-agent-verifier-snapshot-drift-toleranse
  // (slice 4) — append-only log of every change to an agent's queue
  // membership inputs: agent_knowledge.verification_status and
  // agents.is_active (the snapshot claim-count query counts
  // `a.is_active = 1 AND k.verification_status = <X>`). Read by
  // GET /admin/verifier/claim-counts?mode=snapshot&drift_since=<ISO> to return
  // `drift_bound`: how many distinct agents entered or left a queue since the
  // lokal-agent-verifier read its snapshot claim, so platform-verifier's probe
  // (10-12 h later) can tell real queue movement from a wrong claim.
  //
  // WHY triggers, not agent_knowledge.updated_at: several write sites change
  // verification_status without touching updated_at (e.g. the parking
  // UPDATEs in lokal-agent-verifier.ts, admin-agents-terminal-repark.ts,
  // admin-phone-context-gate-retro-scan.ts, the review_required boot
  // migration), agents.is_active has no timestamp at all, and updated_at is
  // bumped by unrelated enrichment writes, so it is neither complete nor
  // queue-specific. Triggers see every write path, including future ones.
  // One knowledge row per agent (agent_id is the PK), so each agent moves a
  // queue count by at most 1 net — counting distinct agents is a sound bound.
  // No INSERT OR REPLACE on agent_knowledge/agents exists in src (REPLACE
  // would skip the DELETE trigger since recursive_triggers is off).
  // Purely observational, no gate reads it. DROP+CREATE every boot so a
  // future edit to a trigger body actually lands.
  //
  // Slice 5: claim-counts also rebuilds the exact queue count as of read_at
  // (count_at_read) from the earliest event per agent after read_at, so each
  // event's OLD side must be the agent's real prior state. trg_aqse_agents_del
  // is therefore BEFORE DELETE: with foreign_keys = ON the agent_knowledge row
  // is removed by ON DELETE CASCADE before any AFTER DELETE trigger on agents
  // runs (so an AFTER trigger logged nothing), and the cascaded
  // trg_aqse_knowledge_del sees no agents row (old_active NULL). Likewise an
  // agents row that did not exist before (INSERT, or the new id of an id
  // change) logs old_status NULL: that (agent, knowledge) pair was not counted.
  //
  // ROLLBACK (review N3): reverting this code does NOT remove the triggers —
  // they are stored in the SQLite file and keep writing to
  // agent_queue_state_events. Dropping that table while they exist makes every
  // INSERT/UPDATE/DELETE on agents/agent_knowledge fail with "no such table".
  // A rollback must first run
  //   DROP TRIGGER IF EXISTS trg_aqse_knowledge_ins;
  //   DROP TRIGGER IF EXISTS trg_aqse_knowledge_upd;
  //   DROP TRIGGER IF EXISTS trg_aqse_knowledge_del;
  //   DROP TRIGGER IF EXISTS trg_aqse_agents_ins;
  //   DROP TRIGGER IF EXISTS trg_aqse_agents_upd;
  //   DROP TRIGGER IF EXISTS trg_aqse_agents_del;
  // and only then DROP TABLE agent_queue_state_events.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_queue_state_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        old_status TEXT,
        new_status TEXT,
        old_active INTEGER,
        new_active INTEGER,
        changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_agent_queue_state_events_changed
        ON agent_queue_state_events(changed_at);

      DROP TRIGGER IF EXISTS trg_aqse_knowledge_ins;
      CREATE TRIGGER trg_aqse_knowledge_ins
      AFTER INSERT ON agent_knowledge
      BEGIN
        INSERT INTO agent_queue_state_events (agent_id, old_status, new_status, old_active, new_active)
        VALUES (NEW.agent_id, NULL, NEW.verification_status,
                (SELECT is_active FROM agents WHERE id = NEW.agent_id),
                (SELECT is_active FROM agents WHERE id = NEW.agent_id));
      END;

      DROP TRIGGER IF EXISTS trg_aqse_knowledge_upd;
      CREATE TRIGGER trg_aqse_knowledge_upd
      AFTER UPDATE OF verification_status, agent_id ON agent_knowledge
      WHEN OLD.verification_status IS NOT NEW.verification_status OR OLD.agent_id IS NOT NEW.agent_id
      BEGIN
        INSERT INTO agent_queue_state_events (agent_id, old_status, new_status, old_active, new_active)
        VALUES (OLD.agent_id, OLD.verification_status,
                CASE WHEN OLD.agent_id IS NEW.agent_id THEN NEW.verification_status END,
                (SELECT is_active FROM agents WHERE id = OLD.agent_id),
                (SELECT is_active FROM agents WHERE id = OLD.agent_id));
        INSERT INTO agent_queue_state_events (agent_id, old_status, new_status, old_active, new_active)
        SELECT NEW.agent_id, NULL, NEW.verification_status,
               (SELECT is_active FROM agents WHERE id = NEW.agent_id),
               (SELECT is_active FROM agents WHERE id = NEW.agent_id)
         WHERE OLD.agent_id IS NOT NEW.agent_id;
      END;

      DROP TRIGGER IF EXISTS trg_aqse_knowledge_del;
      CREATE TRIGGER trg_aqse_knowledge_del
      AFTER DELETE ON agent_knowledge
      BEGIN
        INSERT INTO agent_queue_state_events (agent_id, old_status, new_status, old_active, new_active)
        VALUES (OLD.agent_id, OLD.verification_status, NULL,
                (SELECT is_active FROM agents WHERE id = OLD.agent_id),
                (SELECT is_active FROM agents WHERE id = OLD.agent_id));
      END;

      DROP TRIGGER IF EXISTS trg_aqse_agents_ins;
      CREATE TRIGGER trg_aqse_agents_ins
      AFTER INSERT ON agents
      BEGIN
        INSERT INTO agent_queue_state_events (agent_id, old_status, new_status, old_active, new_active)
        SELECT NEW.id, NULL, k.verification_status, NULL, NEW.is_active
          FROM agent_knowledge k WHERE k.agent_id = NEW.id;
      END;

      DROP TRIGGER IF EXISTS trg_aqse_agents_upd;
      CREATE TRIGGER trg_aqse_agents_upd
      AFTER UPDATE OF is_active, id ON agents
      WHEN OLD.is_active IS NOT NEW.is_active OR OLD.id IS NOT NEW.id
      BEGIN
        INSERT INTO agent_queue_state_events (agent_id, old_status, new_status, old_active, new_active)
        SELECT OLD.id, k.verification_status, k.verification_status, OLD.is_active,
               CASE WHEN OLD.id IS NEW.id THEN NEW.is_active END
          FROM agent_knowledge k WHERE k.agent_id = OLD.id;
        INSERT INTO agent_queue_state_events (agent_id, old_status, new_status, old_active, new_active)
        SELECT NEW.id, NULL, k.verification_status, NULL, NEW.is_active
          FROM agent_knowledge k WHERE k.agent_id = NEW.id AND OLD.id IS NOT NEW.id;
      END;

      DROP TRIGGER IF EXISTS trg_aqse_agents_del;
      CREATE TRIGGER trg_aqse_agents_del
      BEFORE DELETE ON agents
      BEGIN
        INSERT INTO agent_queue_state_events (agent_id, old_status, new_status, old_active, new_active)
        SELECT OLD.id, k.verification_status, k.verification_status, OLD.is_active, NULL
          FROM agent_knowledge k WHERE k.agent_id = OLD.id;
      END;
    `);
  } catch (e) {
    console.error(`[migration] agent_queue_state_events log/triggers failed:`, e);
  }
  // Retention (slice 5): keep 14 days (DRIFT_LOG_RETENTION_DAYS in
  // admin-verifier-claim-counts.ts; a drift_since older than that returns
  // null). Raw string compare in changed_at's own format, so the index is used.
  try {
    db.prepare(
      `DELETE FROM agent_queue_state_events
        WHERE changed_at < strftime('%Y-%m-%d %H:%M:%f', 'now', '-14 days')`,
    ).run();
  } catch (e) {
    console.error(`[migration] agent_queue_state_events prune failed:`, e);
  }

  // ─── dev-request 2026-09-01-rfb-pending-verify-unpark-lever (Daniel Alternativ B,
  // 2026-09-02) — dedikert ferskhetskolonne for unpark-leverens filter, FRIKOBLET fra
  // agent_knowledge.updated_at (som 3 reviewrunder viste IKKE er et pålitelig
  // plattformbredt "fikk ny data"-signal — se dev-requestens egen byggelogg). Stemples
  // KUN av et eksplisitt kuratert sett skrivesteder (se admin-agents-contact-email-write.ts,
  // admin-agents-url-write.ts, admin-rfb-contact-extraction.ts, admin-agents.ts,
  // search-enrich-sweep.ts, og de to genuine-write-grenene i marketplace.ts's
  // google-rating-batch/homepage-provenance-batch), aldri generisk. Backfill for
  // pre-eksisterende rader lever LENGER NED i denne filen, RETT ETTER
  // agent_knowledge_audit-tabellen opprettes (se kommentaren der) — ikke her — fordi
  // backfillen leser FRA agent_knowledge_audit, som ikke finnes ennå på dette punktet i
  // en fersk databases første initSchema-kjøring.
  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN data_enriched_at TEXT`);
  } catch {
    // Kolonne finnes alt
  }

  // ─── dev-request 2026-07-19-enrichment-selector-rotasjon-no-yield-backoff ──
  // POST /admin/homepage-provenance-batch's default auto-select ordered by
  // k.updated_at ASC, but its two "nothing useful came out of this fetch"
  // early-return paths (fetch succeeded, ownership guard rejected the page /
  // fetch succeeded but no contact fields were extractable) never wrote
  // ANYTHING to agent_knowledge — not even updated_at. An agent that landed in
  // that gap sorted as "least recently touched" FOREVER and got reselected on
  // every single call (CONFIRMED: 3 consecutive calls with limit:15 returned
  // the identical processed=13, enriched=0 batch — zero universe coverage).
  // last_enrichment_attempt_at / last_enrichment_outcome are stamped on EVERY
  // agent for which a homepage fetch was actually attempted (all outcomes),
  // and the selector now orders by last_enrichment_attempt_at ASC (NULLs —
  // never attempted — first) instead of updated_at, guaranteeing full-universe
  // rotation before any repeat. no_yield_streak adds a softer, separate
  // backoff on top of that rotation: 3 consecutive no-yield outcomes (fetched
  // fine, nothing extractable) rest the agent for NO_YIELD_BACKOFF_DAYS days
  // (env-configurable, default 14) so a page that structurally never yields
  // anything doesn't keep burning a network round-trip every run. This is
  // fully independent of, and additive alongside, the existing
  // homepage_fetch_attempts / homepage_unreachable_since 3-strikes / 30-day
  // fetch-FAILURE parking mechanism above — that mechanism is untouched.
  // last_enrichment_outcome values: 'enriched' | 'no_yield' | 'fetch_failed' |
  // 'wrong_entity' (the existing website-ownership-guard rejection branch —
  // homepage fetched fine but the page doesn't mention the producer).
  // 'locked' is part of the outcome vocabulary for other enrichment handlers
  // (e.g. the curated-fields gate in homepage-content-refresh) but has no
  // reachable branch in THIS handler, so it is never written here.
  for (const stmt of [
    `ALTER TABLE agent_knowledge ADD COLUMN last_enrichment_attempt_at TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN last_enrichment_outcome TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN no_yield_streak INTEGER NOT NULL DEFAULT 0`,
    // dev-request 2026-07-19-enrichment-selector-rotasjon-no-yield-backoff
    // (follow-up slice, orch-pr-wrongentity): mirrors no_yield_streak above but
    // for the website-ownership-guard rejection branch ('wrong_entity' — page
    // fetched fine but doesn't mention the producer) specifically. A wrong-site
    // mismatch essentially never resolves itself, so this cohort needs its own
    // independent backoff or it gets reselected forever once the rest of the
    // universe rests. Independent of no_yield_streak — only an 'enriched'
    // outcome resets either streak.
    `ALTER TABLE agent_knowledge ADD COLUMN wrong_entity_streak INTEGER NOT NULL DEFAULT 0`,
  ]) {
    try {
      db.exec(stmt);
    } catch {
      // Column already exists — expected after first migration
    }
  }

  // outreach_sent_log — Phase 5 ledger of WHAT we have actually sent
  // through the verify-first pipeline. Empty initially; the WO #9
  // marketing-pool-switch will start writing rows here. CRM threads
  // are NOT backfilled in here on purpose — they belong to the legacy
  // uncontacted-pool and have their own dedupe (last_outbound_at).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS outreach_sent_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        sent_at TEXT NOT NULL DEFAULT (datetime('now')),
        channel TEXT NOT NULL DEFAULT 'email',
        message_id TEXT,
        notes TEXT
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_outreach_sent_log_agent ON outreach_sent_log(agent_id)`);
    // ─── P0-2026-07-11: recipient_email — email-keyed suppression column ──────
    // The agent_id key is fragile: the same producer can hold multiple/churning
    // agent_id rows (duplicate producers, re-registration), so an agent_id-only
    // NOT EXISTS gate leaks a re-send whenever the send-time agent_id differs
    // from the pool-time agent_id (confirmed live: Beiarmat, send-time producer
    // 38476f5d… vs current agent 94af0bec…). recipient_email is the immutable
    // key we actually emailed; suppression matches on it the same normalized way
    // isBlocked() matches the blocklist. Idempotent ALTER (column-guard).
    const oslCols = db.prepare(`PRAGMA table_info(outreach_sent_log)`).all() as Array<{ name: string }>;
    if (!oslCols.some((c) => c.name === "recipient_email")) {
      db.exec(`ALTER TABLE outreach_sent_log ADD COLUMN recipient_email TEXT`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_outreach_sent_log_recipient_email ON outreach_sent_log(recipient_email)`);
    // Which platform the send belonged to. The table serves TWO purposes that the
    // original schema conflated, and they want opposite scopes:
    //   • the 60-day cold-outreach cooldown (routes/crm.ts) is keyed on the
    //     recipient EMAIL and must stay CROSS-PLATFORM — mailing the same human
    //     as "Rett fra Bonden" on Monday and "Opplevagent" on Wednesday is spam
    //     however clean our data model is.
    //   • the outreach_ready_pool exclusion is keyed on the RFB agent and must be
    //     RFB-ONLY — an Opplevagent send must never drop a producer out of RFB
    //     outreach.
    // Without this column the two cannot be told apart, and any fix for one
    // breaks the other. (Measured: guarding the WRITE fixed the pool and silently
    // deleted the cooldown for every non-rfb vertical — review B2.)
    if (!oslCols.some((c) => c.name === "vertical_id")) {
      db.exec(`ALTER TABLE outreach_sent_log ADD COLUMN vertical_id TEXT NOT NULL DEFAULT 'rfb'`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_outreach_sent_log_vertical ON outreach_sent_log(vertical_id)`);
  } catch (err) {
    console.error("Migration outreach_sent_log failed:", err);
  }

  // ─── PR-38: auto-record marketing sends to outreach_sent_log ─────────────
  //
  // PROBLEM: outreach_sent_log had no live-path writer. The marketing agent
  // calls /admin/crm/ingest after each Resend send (category:"innkommende",
  // threadId:"marketing-batch-eN-<producerId>"). That INSERT fires into
  // crm_messages with delivery_status='sent' (the column default). Without
  // this trigger the outreach_ready_pool VIEW's NOT EXISTS gate never sees the
  // send, so the same producer leaks back into the pool on the next batch.
  //
  // DESIGN NOTE (v2, P0-2026-07-11): the original trigger identified marketing
  // sends ONLY by the threadId prefix "marketing-batch-%". That discriminator
  // silently broke when the marketing agent's phase-2 send loop switched to
  // POST /admin/crm/compose (marketing-comms-agent-email-verification-addendum),
  // which creates compose-<uuid> threads. Those sends never matched the prefix
  // → never landed in outreach_sent_log → the outreach_ready_pool VIEW never
  // excluded them → the same producer was re-sent every morning (Beiarmat 3
  // days in a row; 91 recipients ≥2 days, July 2026).
  //
  // FIX: discriminate on SHAPE, not thread-id format. A cold outreach is an
  // out/sent message on a thread with NO inbound message. That captures BOTH
  // marketing-batch-* (Resend/ingest) AND compose-* (compose UI/agent) cold
  // outreach, while excluding CS replies (which always sit on a thread that has
  // an inbound). We also record recipient_email (LOWER(cc.email)) so the pool
  // gate can suppress by the immutable email key even when agent_id churns.
  //
  // agent_id stays NOT NULL: resolve it best-effort (cc.agent_id, else the
  // agent_knowledge.email match used by the v2 reclassify migration below). If
  // no agent resolves, the recipient is not in our catalog / pool anyway, so
  // skipping the row is safe.
  //
  // Idempotent: DROP old + CREATE IF NOT EXISTS. Dedup guard: NOT EXISTS on
  // message_id. Origin: orchestrator PR-38 (2026-06-21); v2 P0 fix 2026-07-11.
  try {
    db.exec(`DROP TRIGGER IF EXISTS trg_log_marketing_send_to_outreach_sent_log`);
    // The v2 triggers are DROPped before being recreated, not merely guarded by
    // IF NOT EXISTS. Without the drop, editing the body below has NO EFFECT on
    // any database that already carries the trigger — i.e. on production — and
    // the change would look applied while the old definition kept running. That
    // is exactly how a migration can pass review and do nothing.
    db.exec(`DROP TRIGGER IF EXISTS trg_log_cold_outreach_to_sent_log_v2`);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_log_cold_outreach_to_sent_log_v2
        AFTER INSERT ON crm_messages
        FOR EACH ROW
        WHEN NEW.direction = 'out' AND NEW.delivery_status = 'sent'
        BEGIN
          INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, message_id, notes, vertical_id)
          SELECT
            COALESCE(
              cc.agent_id,
              (SELECT a.id FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
                WHERE LOWER(k.email) = LOWER(cc.email) AND a.is_active = 1 LIMIT 1)
            ),
            LOWER(cc.email),
            COALESCE(NEW.sent_at, datetime('now')),
            'email',
            NEW.id,
            'auto:cold_outreach_v2',
            NEW.vertical_id
          FROM crm_threads ct
          JOIN crm_contacts cc ON cc.id = ct.contact_id
          WHERE ct.id = NEW.thread_id
            AND cc.email IS NOT NULL AND cc.email != ''
            AND COALESCE(
              cc.agent_id,
              (SELECT a.id FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
                WHERE LOWER(k.email) = LOWER(cc.email) AND a.is_active = 1 LIMIT 1)
            ) IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM crm_messages m2
              WHERE m2.thread_id = NEW.thread_id AND m2.direction = 'in'
            )
            AND NOT EXISTS (
              SELECT 1 FROM outreach_sent_log o WHERE o.message_id = NEW.id
            );
        END
    `);
  } catch (err) {
    console.error("Migration trg_log_cold_outreach_to_sent_log_v2 failed:", err);
  }

  // ─── v2b (P0-2026-07-11): also record on the queued→sent CONFIRM path ─────
  //
  // CRITICAL companion to the AFTER INSERT trigger above. The marketing agent's
  // phase-2 loop sends via POST /admin/crm/compose, which inserts the crm_message
  // as delivery_status='queued' and only flips it to 'sent' via a LATER UPDATE
  // (updateMessageDeliveryStatus) once Resend confirms. An AFTER INSERT trigger
  // with WHEN NEW.delivery_status='sent' therefore NEVER fires for compose sends
  // — the row is 'queued' at insert time. Without this AFTER UPDATE trigger the
  // v2 fix would only close historical sends (via the backfill) while every
  // FUTURE compose send would still leak. The marketing-batch/ingest path inserts
  // directly as 'sent' (AFTER INSERT covers it); this covers the compose path.
  //
  // Fires only on the transition INTO 'sent' (OLD.delivery_status != 'sent') so a
  // no-op UPDATE can't re-run it; the message_id dedup guard makes a double-fire
  // across both triggers a no-op anyway.
  try {
    db.exec(`DROP TRIGGER IF EXISTS trg_log_cold_outreach_on_send_confirm_v2`);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_log_cold_outreach_on_send_confirm_v2
        AFTER UPDATE OF delivery_status ON crm_messages
        FOR EACH ROW
        WHEN NEW.direction = 'out'
          AND NEW.delivery_status = 'sent'
          AND (OLD.delivery_status IS NULL OR OLD.delivery_status != 'sent')
        BEGIN
          INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, message_id, notes, vertical_id)
          SELECT
            COALESCE(
              cc.agent_id,
              (SELECT a.id FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
                WHERE LOWER(k.email) = LOWER(cc.email) AND a.is_active = 1 LIMIT 1)
            ),
            LOWER(cc.email),
            COALESCE(NEW.sent_at, datetime('now')),
            'email',
            NEW.id,
            'auto:cold_outreach_confirm_v2',
            NEW.vertical_id
          FROM crm_threads ct
          JOIN crm_contacts cc ON cc.id = ct.contact_id
          WHERE ct.id = NEW.thread_id
            AND cc.email IS NOT NULL AND cc.email != ''
            AND COALESCE(
              cc.agent_id,
              (SELECT a.id FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
                WHERE LOWER(k.email) = LOWER(cc.email) AND a.is_active = 1 LIMIT 1)
            ) IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM crm_messages m2
              WHERE m2.thread_id = NEW.thread_id AND m2.direction = 'in'
            )
            AND NOT EXISTS (
              SELECT 1 FROM outreach_sent_log o WHERE o.message_id = NEW.id
            );
        END
    `);
  } catch (err) {
    console.error("Migration trg_log_cold_outreach_on_send_confirm_v2 failed:", err);
  }

  // ─── PR-38: backfill existing marketing sends into outreach_sent_log ─────
  //
  // One-time idempotent backfill: find every crm_messages row that is an
  // out/sent message on a marketing-batch thread whose agent_id is resolvable
  // and is NOT yet in outreach_sent_log, and insert it.
  //
  // "marketing-batch-" threadId prefix is the canonical discriminator (see
  // trigger comment above). We log each row count so the boot log shows
  // whether legacy sends were picked up.
  //
  // Guarded by the migrations table — runs exactly once per DB file.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))`);
    const alreadyRanBackfill = db.prepare("SELECT 1 FROM migrations WHERE name = 'backfill_marketing_sends_to_sent_log_v1'").get();
    if (!alreadyRanBackfill) {
      const backfillResult = db.prepare(`
        INSERT INTO outreach_sent_log (agent_id, sent_at, channel, message_id, notes)
        SELECT cc.agent_id,
               COALESCE(m.sent_at, datetime('now')),
               'email',
               m.id,
               'backfill:marketing_crm_send_v1'
        FROM crm_messages m
        JOIN crm_threads ct ON ct.id = m.thread_id
        JOIN crm_contacts cc ON cc.id = ct.contact_id
        WHERE m.direction = 'out'
          AND m.delivery_status = 'sent'
          AND ct.id LIKE 'marketing-batch-%'
          AND cc.agent_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM outreach_sent_log o WHERE o.message_id = m.id
          )
      `).run();
      db.prepare("INSERT INTO migrations (name) VALUES ('backfill_marketing_sends_to_sent_log_v1')").run();
      if (backfillResult.changes > 0) {
        console.log(`[PR-38] Migration backfill_marketing_sends_to_sent_log_v1: inserted ${backfillResult.changes} row(s) into outreach_sent_log`);
      }
    }
  } catch (err) {
    console.error("Migration backfill_marketing_sends_to_sent_log_v1 failed:", err);
  }

  // ─── v2: reclassify contacts via agent_knowledge.email + backfill sent log ─
  //
  // PROBLEM: classifyEmail() only matched agents.contact_email. Marketing's
  // real outreach recipient is agent_knowledge.email, which is frequently a
  // different (often personal) address. Contacts stuck at type='unknown' with
  // agent_id IS NULL never satisfy the PR-38 trigger's agent_id IS NOT NULL
  // guard, so their sends never landed in outreach_sent_log and they kept
  // reappearing in the outreach_ready_pool candidate list (confirmed live:
  // Olestølen Mikroysteri, agent_id 53c171e2-3b18-4486-bd82-5d7c9938c789,
  // recontacted 3 consecutive days 2026-07-01..2026-07-03 despite already
  // having been sent to on 2026-07-01).
  //
  // Step 1: reclassify existing unknown/unlinked crm_contacts by matching
  // their email against agent_knowledge.email (exact match only — see
  // classifyEmail() 1b for why domain-matching this column would be wrong).
  // Step 2: re-run the PR-38-style backfill so any marketing sends that were
  // stuck behind the unresolved agent_id now get logged into
  // outreach_sent_log, retroactively suppressing those producers from the
  // pool.
  //
  // Guarded by the migrations table — runs exactly once per DB file.
  try {
    const alreadyRanReclassify = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'reclassify_contacts_and_backfill_sent_log_v2_agent_knowledge_email'"
    ).get();
    if (!alreadyRanReclassify) {
      const reclassifyResult = db.prepare(`
        UPDATE crm_contacts
        SET type = 'producer',
            agent_id = (
              SELECT a.id
              FROM agent_knowledge k
              JOIN agents a ON a.id = k.agent_id
              WHERE LOWER(k.email) = crm_contacts.email
                AND a.is_active = 1
              LIMIT 1
            )
        WHERE type = 'unknown'
          AND agent_id IS NULL
          AND EXISTS (
            SELECT 1
            FROM agent_knowledge k
            JOIN agents a ON a.id = k.agent_id
            WHERE LOWER(k.email) = crm_contacts.email
              AND a.is_active = 1
          )
      `).run();
      if (reclassifyResult.changes > 0) {
        console.log(`[v2] Migration reclassify_contacts_and_backfill_sent_log_v2_agent_knowledge_email: reclassified ${reclassifyResult.changes} crm_contacts row(s) to producer via agent_knowledge.email`);
      }

      const backfillKnowledgeResult = db.prepare(`
        INSERT INTO outreach_sent_log (agent_id, sent_at, channel, message_id, notes)
        SELECT cc.agent_id,
               COALESCE(m.sent_at, datetime('now')),
               'email',
               m.id,
               'backfill:marketing_crm_send_agent_knowledge_email_v1'
        FROM crm_messages m
        JOIN crm_threads ct ON ct.id = m.thread_id
        JOIN crm_contacts cc ON cc.id = ct.contact_id
        WHERE m.direction = 'out'
          AND m.delivery_status = 'sent'
          AND ct.id LIKE 'marketing-batch-%'
          AND cc.agent_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM outreach_sent_log o WHERE o.message_id = m.id
          )
      `).run();
      if (backfillKnowledgeResult.changes > 0) {
        console.log(`[v2] Migration reclassify_contacts_and_backfill_sent_log_v2_agent_knowledge_email: inserted ${backfillKnowledgeResult.changes} row(s) into outreach_sent_log`);
      }

      db.prepare("INSERT INTO migrations (name) VALUES ('reclassify_contacts_and_backfill_sent_log_v2_agent_knowledge_email')").run();
    }
  } catch (err) {
    console.error("Migration reclassify_contacts_and_backfill_sent_log_v2_agent_knowledge_email failed:", err);
  }

  // ─── v3 (P0-2026-07-11): backfill recipient_email + missing compose- sends ──
  //
  // Two idempotent steps, guarded by the migrations table:
  //   Step 1 — populate recipient_email on existing outreach_sent_log rows
  //            (the ~363 legacy marketing-batch rows have it NULL) from the
  //            crm_message they reference; fall back to agent_knowledge.email.
  //   Step 2 — retroactively log every historical COLD outreach (out/sent on a
  //            no-inbound thread) that is NOT yet in outreach_sent_log — this is
  //            the ~127 July compose-<uuid> sends that leaked past the old
  //            marketing-batch-% trigger. Same shape-discriminator + email key
  //            as the v2 trigger above, so the pool VIEW excludes them at once.
  try {
    const alreadyRanV3 = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'backfill_recipient_email_and_compose_cold_sends_v3'"
    ).get();
    if (!alreadyRanV3) {
      // Step 1a: recipient_email from the referenced crm_message's contact.
      const emailFromMsg = db.prepare(`
        UPDATE outreach_sent_log
        SET recipient_email = (
          SELECT LOWER(cc.email)
          FROM crm_messages m
          JOIN crm_threads ct ON ct.id = m.thread_id
          JOIN crm_contacts cc ON cc.id = ct.contact_id
          WHERE m.id = outreach_sent_log.message_id
            AND cc.email IS NOT NULL AND cc.email != ''
        )
        WHERE recipient_email IS NULL AND message_id IS NOT NULL
      `).run();
      // Step 1b: fallback via agent_knowledge.email for rows still NULL.
      const emailFromKnowledge = db.prepare(`
        UPDATE outreach_sent_log
        SET recipient_email = (
          SELECT LOWER(k.email) FROM agent_knowledge k
          WHERE k.agent_id = outreach_sent_log.agent_id
            AND k.email IS NOT NULL AND k.email != ''
          LIMIT 1
        )
        WHERE recipient_email IS NULL
      `).run();
      // Step 2: backfill missing cold outreach (compose-* etc.) by shape.
      const composeBackfill = db.prepare(`
        INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, message_id, notes, vertical_id)
        SELECT
          COALESCE(
            cc.agent_id,
            (SELECT a.id FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
              WHERE LOWER(k.email) = LOWER(cc.email) AND a.is_active = 1 LIMIT 1)
          ),
          LOWER(cc.email),
          COALESCE(m.sent_at, datetime('now')),
          'email',
          m.id,
          'backfill:cold_outreach_v3',
          m.vertical_id
        FROM crm_messages m
        JOIN crm_threads ct ON ct.id = m.thread_id
        JOIN crm_contacts cc ON cc.id = ct.contact_id
        WHERE m.direction = 'out'
          AND m.delivery_status = 'sent'
          AND cc.email IS NOT NULL AND cc.email != ''
          AND COALESCE(
            cc.agent_id,
            (SELECT a.id FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
              WHERE LOWER(k.email) = LOWER(cc.email) AND a.is_active = 1 LIMIT 1)
          ) IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM crm_messages m2
            WHERE m2.thread_id = m.thread_id AND m2.direction = 'in'
          )
          AND NOT EXISTS (
            SELECT 1 FROM outreach_sent_log o WHERE o.message_id = m.id
          )
      `).run();
      db.prepare("INSERT INTO migrations (name) VALUES ('backfill_recipient_email_and_compose_cold_sends_v3')").run();
      const touched = (emailFromMsg.changes || 0) + (emailFromKnowledge.changes || 0);
      if (touched > 0 || composeBackfill.changes > 0) {
        console.log(`[v3-P0] backfill recipient_email: ${touched} row(s) filled; compose/cold backfill inserted ${composeBackfill.changes} missing send(s) into outreach_sent_log`);
      }
    }
  } catch (err) {
    console.error("Migration backfill_recipient_email_and_compose_cold_sends_v3 failed:", err);
  }


  // outreach_ready_pool VIEW — the list marketing will read once
  // WO #9 switches over. Filtered by:
  //   - non-null email
  //   - verification_status = 'verified'
  //   - enrichment_status IN ('rich','partial') AND POOL_CONTENT_THRESHOLD_SQL
  //   - never sent through the new pipeline (outreach_sent_log)
  // NOTE: agents.removed_at does not exist yet (Phase 5.10) — using
  // 1=1 as placeholder so the VIEW resolves on prod today.
  //
  // ─── dev-request 2026-07-30-outreach-gate-tynne-profiler (SUPERSEDED below) ───
  // Was `enrichment_status IN ('partial', 'rich')`. `partial` profiles are
  // half-empty by computeEnrichmentStatus's own definition (lokal-agent-
  // verifier.ts) — an outreach email pointing a producer at their own thin
  // profile burns the first impression with exactly the producers we want.
  // Tightened to `= 'rich'` only. Deliberately the simplest lever (Daniel,
  // 2026-07-30): one condition, enforced at the same single choke point as
  // the rest of the gate, no new mechanism. Pool size drops as a direct,
  // expected consequence — the bottleneck moves to enrichment, which is
  // exactly where dev-request 2026-07-29-blacklist-backfill-og-
  // berikelsestriage (slice 3) is already refilling it with `rich` profiles.
  //
  // ─── dev-request 2026-09-02-rfb-pool-view-rich-vs-partial (Daniel option A,
  // 2026-09-02) — supersedes the 2026-07-30 tightening above ───
  // The `rich`-only gate above double-punished content: computeKvalitetsGate's
  // own `content_threshold` (about>=80 OR products>=3) already screens content
  // depth before an agent can even reach `verified`, so re-checking a STRICTER
  // bar (`rich` = about>=150 AND products>=3 AND address) here just stranded
  // 165+ verified/emailed/live-site producers outside the pool for no gain
  // (measured 2026-09-02, verification-pilot/2026-09-02-rfb-poolpush-rapport.md
  // §1). Fix: accept `partial` too, but ONLY when it clears the same
  // content_threshold bar the gate already computes — POOL_CONTENT_THRESHOLD_SQL
  // below, mirrored verbatim (not re-derived) in lokal-agent-verifier.ts's
  // `nowInPool` and admin-outreach-pool.ts's `funnelBase` so all three call
  // sites agree. Daniel, live session 2026-09-02, verbatim: "go på A, og kjør
  // dublettene og skjul-lista" (daniel-responses/2026-09-02-go-a-dubletter-og-
  // skjul-lista.md).
  // dev-request 2026-10-01-rfb-butikker-i-outreach-poolen: business marker +
  // retail focus on the agent row (nullable, additive; NULL = unmarked = no
  // effect). Read ONLY by the outreach_ready_pool VIEW's retail gate below and
  // pool-blocker-explain; written only by POST /admin/agents/business-type.
  // Added BEFORE the VIEW so a fresh DB resolves it. Rollback: revert the PR —
  // the columns may stay (nothing else reads them).
  for (const stmt of [
    `ALTER TABLE agents ADD COLUMN business_type TEXT`,
    `ALTER TABLE agents ADD COLUMN retail_focus TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }

  try {
    db.exec(`DROP VIEW IF EXISTS outreach_ready_pool`);
    // ─── PR-21 / WO-19 (2026-05-10): link-freshness gating ───
    // Two extra conditions vs. the original WO #7 view:
    //   - url_last_status BETWEEN 200 AND 399  → URL was reachable last probe
    //   - url_last_probed > now-30d            → probe is fresh
    // Together: an agent whose URL has not been probed in 30d, OR whose last
    // probe returned 4xx/5xx/0, is silently dropped from the marketing pool
    // until lokal-agent-verifier re-probes successfully.
    // dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-
    // og-hanen, slice 4: with RFB_OUTREACH_LISTING_SOURCE_ENABLED=true (read
    // HERE, once per boot — a flag change needs a restart) a website-less
    // listing-sourced, second-line-verified row may pass on "listing seen
    // within 30 days" instead (services/rfb-outreach-listing-pool.ts). Flag
    // off (default): the freshness clause is the URL probe alone, as before.
    db.exec(`
      CREATE VIEW outreach_ready_pool AS
      SELECT
        a.id AS agent_id,
        a.name,
        a.role,
        a.city AS location_city,
        k.email,
        k.phone,
        k.verification_status,
        k.enrichment_status,
        k.outreach_eligible_at,
        k.last_verified_at,
        k.url_last_probed,
        k.url_last_status
      FROM agents a
      INNER JOIN agent_knowledge k ON k.agent_id = a.id
      WHERE ${outreachReadyPoolWhereSql(poolLinkFreshnessSql())}
    `);
  } catch (err) {
    console.error("Migration outreach_ready_pool VIEW failed:", err);
  }

  // Phase 5.1 backfill — populate field_provenance for existing rows
  // from data_source + auto_sources. Tier-B confidence (0.7) since
  // these were enriched before per-field provenance existed.
  try {
    const alreadyRan = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'phase51_backfill_provenance_v1'"
    ).get();
    if (!alreadyRan) {
      const rows = db.prepare(`
        SELECT agent_id, address, phone, email, about, products,
               opening_hours, specialties, certifications,
               data_source, auto_sources, last_enriched_at
        FROM agent_knowledge
        WHERE field_provenance = '{}' OR field_provenance IS NULL
      `).all() as any[];
      const trackable = ['address','phone','email','about','products','opening_hours','specialties','certifications'];
      const upd = db.prepare("UPDATE agent_knowledge SET field_provenance = ? WHERE agent_id = ?");
      let touched = 0;
      const tx = db.transaction((batch: any[]) => {
        for (const r of batch) {
          let sources: string[] = [];
          try { sources = JSON.parse(r.auto_sources || '[]'); } catch { sources = []; }
          const provenance: Record<string, any> = {};
          const stamp = r.last_enriched_at || new Date().toISOString();
          for (const f of trackable) {
            const v = r[f];
            if (v && v !== '' && v !== '[]' && v !== '{}') {
              provenance[f] = {
                source_type: r.data_source || 'auto',
                source_url: sources[0] || 'unknown',
                evidence_level: 'B',
                confidence: 0.7,
                fetched_at: stamp,
                last_verified_at: stamp,
                verifier: 'backfill-phase51',
                cross_sources: [],
              };
            }
          }
          if (Object.keys(provenance).length > 0) {
            upd.run(JSON.stringify(provenance), r.agent_id);
            touched++;
          }
        }
      });
      tx(rows);
      db.prepare("INSERT INTO migrations (name) VALUES ('phase51_backfill_provenance_v1')").run();
      if (touched > 0) {
        console.log(`🧹 Migration phase51_backfill_provenance_v1: touched ${touched}/${rows.length} agent_knowledge row(s)`);
      }
    }
  } catch (err) {
    console.error("Migration phase51_backfill_provenance_v1 failed:", err);
  }

  // ─── inbound_email_seen: Resend email_id dedupe for POST /webhooks/inbound-email
  // (dev-request 2026-10-01-rfb-eierkrav-utelates-fra-outreach). PRIMARY KEY =
  // one forward per email_id.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS inbound_email_seen (
        email_id TEXT PRIMARY KEY,
        received_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
  } catch (err) {
    console.error("Migration inbound_email_seen failed:", err);
  }

  // ─── CS på serveren, S1a (dev-request 2026-11-10-cs-paa-serveren) ──────
  // inbound_email_log: one row per inbound e-mail the Resend webhook accepted
  // (keyed by our own id; email_id UNIQUE when Resend gave one). Records the
  // forward-to-Gmail outcome (so a failed forward is visible and retryable,
  // not logged as success) and the server-side CRM registration outcome.
  // forward_payload holds the forward mail only while it is NOT yet delivered
  // (cleared on success) so a retry job can resend it.
  //
  // crm_thread_aliases: a Gmail thread id the CS agent ingests whose message
  // carries our "Inbound-ID:" marker is an alias of the thread the server
  // already registered; /threads/:id routes and /ingest resolve aliases.
  //
  // crm_thread_flags: «trenger ikke svar» per thread. Kept OUT of crm_threads
  // on purpose: older migrations rebuild crm_threads with an explicit column
  // list, which would silently drop a column added here.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS inbound_email_log (
        id TEXT PRIMARY KEY,
        email_id TEXT UNIQUE,
        received_at TEXT NOT NULL DEFAULT (datetime('now')),
        from_email TEXT,
        to_emails TEXT,
        cc_emails TEXT,
        subject TEXT,
        rfc_message_id TEXT,
        in_reply_to TEXT,
        vertical TEXT,
        automated_kind TEXT,
        body_fetch TEXT,
        crm_status TEXT NOT NULL DEFAULT 'pending',
        crm_thread_id TEXT,
        crm_linked_by TEXT,
        crm_error TEXT,
        forward_status TEXT NOT NULL DEFAULT 'pending',
        forward_attempts INTEGER NOT NULL DEFAULT 0,
        forward_error TEXT,
        forwarded_at TEXT,
        forward_payload TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_inbound_email_log_received ON inbound_email_log(received_at);
      CREATE INDEX IF NOT EXISTS idx_inbound_email_log_forward ON inbound_email_log(forward_status);
      CREATE INDEX IF NOT EXISTS idx_inbound_email_log_rfc ON inbound_email_log(rfc_message_id);

      CREATE TABLE IF NOT EXISTS crm_thread_aliases (
        alias_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        source TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS crm_thread_flags (
        thread_id TEXT PRIMARY KEY,
        no_reply_reason TEXT,
        no_reply_at TEXT,
        no_reply_by TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- S1b: one row per alerted item (thread:<id>, untriaged:<id>,
      -- forward:<logId>, register:<logId>) so the CS watchdog alerts each
      -- problem at most once per 24 h.
      CREATE TABLE IF NOT EXISTS cs_alert_log (
        alert_key TEXT PRIMARY KEY,
        first_alerted_at TEXT NOT NULL,
        last_alerted_at TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1
      );
    `);
  } catch (err) {
    console.error("Migration cs-inbound (S1a) failed:", err);
  }
  // Expression index for In-Reply-To lookups against the SMTP Message-ID we
  // stored on every send (crm_outbox.result_id, "<id@host>"). Separate try: a
  // missing crm_outbox (fresh test DBs that skip the CRM block) must not undo
  // the tables above.
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_crm_outbox_result_id_norm ON crm_outbox(LOWER(REPLACE(REPLACE(result_id,'<',''),'>','')))",
    );
  } catch (err) {
    console.error("Migration idx_crm_outbox_result_id_norm failed:", err);
  }

  // ─── inbound_email_attachments (dev-request 2026-12-26-skriv-til-oss-paa-
  // eiersidene, S1): one row per file on an inbound e-mail, also a file that
  // was refused or could not be fetched (reason). The file itself lies on disk
  // under stored_name (services/inbound-attachments.ts). crm_message_id is the
  // id the message has or will get in crm_messages (a parked mail is filed
  // later), so it is no foreign key; the trigger lets the row go with its
  // message whichever job deletes that, and the daily sweep removes the file.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS inbound_email_attachments (
        id TEXT PRIMARY KEY,
        inbound_log_id TEXT NOT NULL,
        crm_message_id TEXT NOT NULL,
        from_email TEXT,
        filename TEXT NOT NULL,
        declared_type TEXT,
        kind TEXT,
        content_type TEXT,
        size_bytes INTEGER,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','stored','rejected','failed')),
        reason TEXT,
        stored_name TEXT UNIQUE,
        sha256 TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_inbound_email_attachments_message ON inbound_email_attachments(crm_message_id);
      CREATE INDEX IF NOT EXISTS idx_inbound_email_attachments_log ON inbound_email_attachments(inbound_log_id);
      CREATE TRIGGER IF NOT EXISTS trg_crm_messages_delete_attachments AFTER DELETE ON crm_messages
      BEGIN
        DELETE FROM inbound_email_attachments WHERE crm_message_id = OLD.id;
      END;
    `);
  } catch (err) {
    console.error("Migration inbound_email_attachments failed:", err);
  }

  // ─── dmarc_aggregate_reports (dev-request 2026-11-26-innsyn-i-levering-
  // dmarc-leveringsstatus-og-kontrollkopier, point 1) ───────────────────────
  // One row per DMARC aggregate report about rettfrabonden.com /
  // opplevagent.no (services/dmarc-reports.ts). UNIQUE(reporter_org,
  // report_id): the same report received twice is stored once. Sums only —
  // no e-mail address (report_metadata/email is never read) and no source IPs
  // here (per-record source IPs live in dmarc_aggregate_report_rows below).
  // report_date = UTC date of date_begin (the per-day key of the summary).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dmarc_aggregate_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reporter_org TEXT NOT NULL,
        report_id TEXT NOT NULL,
        policy_domain TEXT NOT NULL,
        date_begin TEXT NOT NULL,
        date_end TEXT NOT NULL,
        report_date TEXT NOT NULL,
        record_count INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        dkim_aligned_pass INTEGER NOT NULL DEFAULT 0,
        dkim_aligned_fail INTEGER NOT NULL DEFAULT 0,
        spf_aligned_pass INTEGER NOT NULL DEFAULT 0,
        spf_aligned_fail INTEGER NOT NULL DEFAULT 0,
        dmarc_pass INTEGER NOT NULL DEFAULT 0,
        dmarc_fail INTEGER NOT NULL DEFAULT 0,
        container TEXT,
        inbound_log_id TEXT,
        received_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(reporter_org, report_id)
      );
      CREATE INDEX IF NOT EXISTS idx_dmarc_aggregate_reports_date ON dmarc_aggregate_reports(report_date);
    `);
  } catch (err) {
    console.error("Migration dmarc_aggregate_reports failed:", err);
  }

  // ─── dmarc_aggregate_report_rows (dev-request 2026-11-29-resend-hendelsespuls-
  // og-dmarc-kilde-per-rad, point 5) ─────────────────────────────────────────
  // One row per <record> of a stored DMARC aggregate report: sending server
  // (source_ip), message count, header_from / envelope_from domain, the chosen
  // DKIM result (domain, selector, result — see dmarc-reports.ts for which one
  // when a record has several), SPF domain + result, and policy_evaluated
  // (disposition, dkim, spf). dmarc_pass is 1 when policy_evaluated dkim OR spf
  // is «pass» — the same rule as the report's dmarc_pass/dmarc_fail sums.
  // report_ref = dmarc_aggregate_reports.id (the parent's integer key, not its
  // text report_id). Reports stored before this table existed have no rows.
  // No e-mail address is stored (DMARC records carry only domains and IPs).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dmarc_aggregate_report_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_ref INTEGER NOT NULL REFERENCES dmarc_aggregate_reports(id) ON DELETE CASCADE,
        source_ip TEXT,
        count INTEGER NOT NULL DEFAULT 0,
        header_from TEXT,
        envelope_from TEXT,
        dkim_domain TEXT,
        dkim_selector TEXT,
        dkim_result TEXT,
        spf_domain TEXT,
        spf_result TEXT,
        disposition TEXT,
        policy_dkim TEXT,
        policy_spf TEXT,
        dmarc_pass INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_dmarc_aggregate_report_rows_report ON dmarc_aggregate_report_rows(report_ref);
    `);
  } catch (err) {
    console.error("Migration dmarc_aggregate_report_rows failed:", err);
  }

  // ─── CS på serveren, S2: reply proposals (dev-request 2026-11-10-cs-paa-serveren) ──
  // The CS routine writes proposals; the server sends them (or parks them in
  // the approval queue with the reason). No CHECK constraints on purpose: the
  // status/kind vocabulary is validated in code (cs-reply-proposals.ts), so a
  // new value never needs a table rebuild.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cs_reply_proposals (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        vertical TEXT NOT NULL,
        kind TEXT NOT NULL,
        to_email TEXT NOT NULL,
        subject TEXT NOT NULL,
        body_text TEXT NOT NULL,
        body_html TEXT,
        in_reply_to TEXT,
        answers_message_id TEXT,
        change_request_ids TEXT NOT NULL DEFAULT '[]',
        evidence TEXT,
        created_by TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        block_reason TEXT,
        block_detail TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_until TEXT,
        next_attempt_at TEXT,
        outbox_id TEXT,
        crm_message_id TEXT,
        smtp_message_id TEXT,
        last_error TEXT,
        decided_by TEXT,
        decided_at TEXT,
        decision_note TEXT,
        sent_at TEXT,
        sent_mode TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cs_reply_proposals_status ON cs_reply_proposals(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_cs_reply_proposals_thread ON cs_reply_proposals(thread_id);
      CREATE INDEX IF NOT EXISTS idx_cs_reply_proposals_to_sent ON cs_reply_proposals(to_email, sent_at);
    `);
  } catch (err) {
    console.error("Migration cs_reply_proposals failed:", err);
  }

  // ─── crm_threads.case_type: a buyer case («kjoper») ──
  // Set when a «kjoper_svar» reply proposal is made for the thread, so buyer
  // cases can be counted on their own. Neither crm_contacts.type nor
  // crm_threads.category fits (both have CHECK lists without a buyer value,
  // and widening them means a table rebuild). Nullable, no CHECK: the value
  // vocabulary lives in code (cs-reply-proposals.ts BUYER_CASE_TYPE). Runs
  // after the crm_threads B3 rebuild above, so that rebuild never drops it.
  try {
    db.exec(`ALTER TABLE crm_threads ADD COLUMN case_type TEXT`);
  } catch {
    // Column already exists — expected after first migration
  }

  // ─── CS på serveren, S3: Resend's delivery verdict per CRM message ──
  // Side table instead of new crm_messages.delivery_status values: widening
  // that CHECK would mean rebuilding crm_messages and its triggers.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS crm_message_delivery (
        crm_message_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        event_type TEXT,
        detail TEXT,
        svix_id TEXT,
        event_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_crm_message_delivery_status ON crm_message_delivery(status, updated_at);
    `);
  } catch (err) {
    console.error("Migration crm_message_delivery failed:", err);
  }

  // ─── CS på serveren, S5: contact form — rejected submissions per day
  // (no personal data: day, platform, reason, count) and the receipt log
  // (one automatic receipt per address per 24 h).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS contact_form_rejections (
        day TEXT NOT NULL,
        platform TEXT NOT NULL,
        reason TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, platform, reason)
      );
      CREATE TABLE IF NOT EXISTS contact_form_receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL,
        platform TEXT NOT NULL,
        thread_id TEXT,
        outcome TEXT NOT NULL,
        sent_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_contact_form_receipts_email ON contact_form_receipts(email, sent_at);
    `);
  } catch (err) {
    console.error("Migration contact_form tables failed:", err);
  }

  // ─── CS på serveren, S4: change requests (profile_update / removal),
  // executed and verified by the server (services/cs-change-requests.ts).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cs_change_requests (
        id TEXT PRIMARY KEY,
        vertical TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_name TEXT,
        thread_id TEXT,
        requester_email TEXT NOT NULL,
        kind TEXT NOT NULL,
        changes TEXT NOT NULL DEFAULT '{}',
        evidence TEXT,
        authority TEXT NOT NULL,
        status TEXT NOT NULL,
        status_reason TEXT,
        steps TEXT NOT NULL DEFAULT '[]',
        snapshot TEXT,
        blocklist_ids TEXT NOT NULL DEFAULT '[]',
        cross_vertical TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        executed_at TEXT,
        hidden_at TEXT,
        delete_after TEXT,
        deleted_at TEXT,
        verified_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        blocklist_plan TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_cs_change_requests_status ON cs_change_requests(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_cs_change_requests_thread ON cs_change_requests(thread_id);
    `);
  } catch (err) {
    console.error("Migration cs_change_requests failed:", err);
  }
  // A database built from an earlier S4 commit has no blocklist_plan yet.
  try {
    db.exec("ALTER TABLE cs_change_requests ADD COLUMN blocklist_plan TEXT");
  } catch {
    /* already exists — expected */
  }

  // ─── M1 (Phase 5.4a): agent_knowledge_audit ─────────────────
  // Owner profile change history. Immutable changelog (insert-only).
  // Daniel uses GET /admin/agent-audit to inspect ownership changes.
  // FK ON DELETE CASCADE: orphan-audits cleaned up when agent removed.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_knowledge_audit (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        field_name TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        changed_by TEXT NOT NULL CHECK(changed_by IN ('owner', 'admin', 'system')),
        changed_by_email TEXT,
        changed_at TEXT NOT NULL DEFAULT (datetime('now')),
        notes TEXT,
        FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_knowledge_audit_agent ON agent_knowledge_audit(agent_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_knowledge_audit_changed_at ON agent_knowledge_audit(changed_at)`);
  } catch (err) {
    console.error("Migration agent_knowledge_audit failed:", err);
  }

  // ─── dev-request 2026-09-01-rfb-pending-verify-unpark-lever — data_enriched_at
  // backfill (hardt krav, AC5). Placed HERE (not next to the ALTER TABLE above)
  // because this UPDATE reads FROM agent_knowledge_audit, which this initSchema
  // pass has only just created immediately above — placing the backfill before
  // the CREATE TABLE would silently no-op (caught error) on a brand-new database
  // (e.g. every fresh test DB) on its very first ever run, since the table would
  // not exist yet at that point in this same top-to-bottom pass. On a database
  // that already has agent_knowledge_audit from a prior deploy, this ordering
  // makes no difference. Idempotent: only rows with data_enriched_at IS NULL
  // AND at least one audit row are touched, so a row already stamped by a real
  // write site (Step 2 in the write-sites listed above) is never overwritten by
  // a later server restart running this backfill again. Rows with no audit
  // history at all correctly stay NULL — they never had a tracked write.
  try {
    db.exec(`
      UPDATE agent_knowledge
         SET data_enriched_at = (
           SELECT MAX(changed_at) FROM agent_knowledge_audit
            WHERE agent_knowledge_audit.agent_id = agent_knowledge.agent_id
         )
       WHERE data_enriched_at IS NULL
         AND EXISTS (
           SELECT 1 FROM agent_knowledge_audit
            WHERE agent_knowledge_audit.agent_id = agent_knowledge.agent_id
         )
    `);
  } catch (err) {
    console.error("Migration data_enriched_at backfill failed:", err);
  }

  // ─── Phase 5.3 (WO-16): cross-source verification columns ────────────────
  // verification_review_reason: JSON object with per-field CrossSourceResult so
  // the admin dashboard can surface WHY an agent is review_required.
  // field_provenance_v2: idempotent migration — if existing rows have a single-
  // object (legacy) shape per field, convert to 1-element array. New rows from
  // WO-16 onwards write array shape directly.
  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN verification_review_reason TEXT NOT NULL DEFAULT '{}'`);
  } catch {
    // Column already exists — expected after first migration
  }

  // Backfill: convert legacy single-object field_provenance entries to arrays.
  // An agent's field_provenance is "legacy" if any of the tracked fields stores
  // a plain JSON object (not an array). The UPDATE is guarded by a SELECT so it
  // only touches rows that actually need migration, making it safe to re-run.
  try {
    const alreadyRan = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'phase53_provenance_to_array_v1'"
    ).get();
    if (!alreadyRan) {
      const rows = db.prepare(
        `SELECT agent_id, field_provenance FROM agent_knowledge WHERE field_provenance != '{}' AND field_provenance IS NOT NULL`
      ).all() as { agent_id: string; field_provenance: string }[];

      const upd = db.prepare("UPDATE agent_knowledge SET field_provenance = ? WHERE agent_id = ?");
      let migrated = 0;

      const TRACKED_FIELDS = ["address", "phone", "business_status", "email", "about",
                              "products", "opening_hours", "specialties", "certifications"];

      const tx = db.transaction((batch: { agent_id: string; field_provenance: string }[]) => {
        for (const row of batch) {
          let prov: Record<string, unknown>;
          try { prov = JSON.parse(row.field_provenance); } catch { continue; }

          let needsUpdate = false;
          for (const field of TRACKED_FIELDS) {
            const val = prov[field];
            if (val && typeof val === "object" && !Array.isArray(val)) {
              // Legacy single-record → wrap in 1-element array
              prov[field] = [val];
              needsUpdate = true;
            }
          }
          if (needsUpdate) {
            upd.run(JSON.stringify(prov), row.agent_id);
            migrated++;
          }
        }
      });
      tx(rows);

      db.prepare("INSERT INTO migrations (name) VALUES ('phase53_provenance_to_array_v1')").run();
      if (migrated > 0) {
        console.log(`Migration phase53_provenance_to_array_v1: converted ${migrated} legacy provenance row(s) to array shape`);
      }
    }
  } catch (err) {
    console.error("Migration phase53_provenance_to_array_v1 failed:", err);
  }

  // ─── PR-19 (2026-05-10): gate-split data_insufficient reclassification ──
  // Background: as of 2026-05-10, ~119 agents from the pre-WO-7-enrichment
  // back-catalogue landed in the review-queue with source_count=0 for ALL
  // critical fields, because their field_provenance is empty. They don't
  // need human review — they need more enrichment. Reclassify them into a
  // new 'data_insufficient' bucket so the review queue stays focused on
  // genuine conflicts.
  //
  // Only touches rows where:
  //   - verification_status = 'review_required'
  //   - verification_review_reason parses as JSON
  //   - EVERY tracked field (address, phone, business_status) reports
  //     source_count === 0
  //
  // Idempotent — guarded by the migrations table.
  try {
    const alreadyRan = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'pr19_data_insufficient_reclassify_v1'"
    ).get();
    if (!alreadyRan) {
      const rows = db.prepare(
        `SELECT agent_id, verification_review_reason
           FROM agent_knowledge
          WHERE verification_status = 'review_required'`
      ).all() as { agent_id: string; verification_review_reason: string }[];

      const upd = db.prepare(
        `UPDATE agent_knowledge SET verification_status = 'data_insufficient' WHERE agent_id = ?`
      );
      const TRACKED = ["address", "phone", "business_status"];
      let reclassified = 0;

      const tx = db.transaction((batch: { agent_id: string; verification_review_reason: string }[]) => {
        for (const row of batch) {
          let reason: Record<string, unknown>;
          try { reason = JSON.parse(row.verification_review_reason || "{}"); } catch { continue; }
          // All three tracked fields must be present AND have source_count===0
          let allZero = true;
          for (const f of TRACKED) {
            const r = reason[f] as { source_count?: number } | undefined;
            if (!r || typeof r.source_count !== "number" || r.source_count !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            upd.run(row.agent_id);
            reclassified++;
          }
        }
      });
      tx(rows);

      db.prepare("INSERT INTO migrations (name) VALUES ('pr19_data_insufficient_reclassify_v1')").run();
      console.log(`Migration pr19_data_insufficient_reclassify_v1: reclassified ${reclassified} review_required agent(s) → data_insufficient (scanned ${rows.length} review_required rows)`);
    }
  } catch (err) {
    console.error("Migration pr19_data_insufficient_reclassify_v1 failed:", err);
  }

  // ─── PR-23 (2026-05-11): backfill field_provenance for stranded agents ──
  // Background: as of 2026-05-11, 1271 agents are stranded outside the
  // outreach_ready_pool with verification_status ∈ {data_insufficient,
  // pending_verify, unverified} because their field_provenance has no
  // Tier-A/B sources. The verifier reads but never WRITES field_provenance,
  // and the enrichment SKILL never writes it either. Result: source_count=0
  // for every agent the back-catalogue migration (phase51) didn't already
  // touch, and even those rows wrote source_type='auto' (Tier-C).
  //
  // This migration synthesizes Tier-A/B provenance records from columns that
  // already exist on agents / agent_knowledge:
  //   - homepage              : agent.url + agent_knowledge.url_last_status 200-399
  //                             AND agent_knowledge.about >= 80 chars
  //   - google_places         : agent_knowledge.google_rating IS NOT NULL OR
  //                             agent_knowledge.google_review_count IS NOT NULL
  //   - facebook_official_page: agent_knowledge.external_links JSON contains
  //                             an entry with type='facebook'
  //   (brreg: no column exists → skipped; needs real lookup)
  //
  // For each agent we write entries into address / phone / business_status:
  //   - address          : value = agent_knowledge.address (if non-empty)
  //   - phone            : value = agent_knowledge.phone   (if non-empty)
  //   - business_status  : value = 'active' if agents.is_active=1 else 'closed'
  //
  // All sources share the same observed value because we don't have separate
  // per-source captures recorded — they all agreed at enrichment time. The
  // validator's normalizer collapses identical values into one agreement
  // group, so 2+ sources → verdict=pool_eligible.
  //
  // Only touches rows where:
  //   - field_provenance IS NULL OR field_provenance = '{}' OR no Tier-A/B
  //     record has been written yet (legacy auto-only)
  //   - verification_status NOT IN ('verified') — leave the pool untouched
  //
  // Idempotent — guarded by the migrations table.
  try {
    const alreadyRan = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'pr23_backfill_field_provenance_v1'"
    ).get();
    if (!alreadyRan) {
      // Pull every stranded agent in one SELECT.
      const rows = db.prepare(`
        SELECT a.id           AS agent_id,
               a.url          AS agent_url,
               a.is_active    AS is_active,
               k.address      AS address,
               k.phone        AS phone,
               k.website      AS website,
               k.about        AS about,
               k.google_rating AS google_rating,
               k.google_review_count AS google_review_count,
               k.external_links AS external_links,
               k.url_last_status AS url_last_status,
               k.last_enriched_at AS last_enriched_at,
               k.field_provenance AS field_provenance,
               k.verification_status AS verification_status
          FROM agents a
          JOIN agent_knowledge k ON k.agent_id = a.id
         WHERE k.verification_status != 'verified'
           AND (k.field_provenance IS NULL OR k.field_provenance = '{}' OR k.field_provenance NOT LIKE '%"homepage"%')
      `).all() as Array<{
        agent_id: string;
        agent_url: string | null;
        is_active: number | null;
        address: string | null;
        phone: string | null;
        website: string | null;
        about: string | null;
        google_rating: number | null;
        google_review_count: number | null;
        external_links: string | null;
        url_last_status: number | null;
        last_enriched_at: string | null;
        field_provenance: string | null;
        verification_status: string | null;
      }>;

      const upd = db.prepare(
        "UPDATE agent_knowledge SET field_provenance = ? WHERE agent_id = ?"
      );

      let backfilled = 0;
      let skipped = 0;
      const scanned = rows.length;

      // Chunk into transactions of 100 rows so progress is visible and a
      // single bad row doesn't roll the whole migration back.
      const CHUNK = 100;
      type Row = (typeof rows)[number];

      const runChunk = db.transaction((batch: Row[]) => {
        for (const r of batch) {
          // ── Decide which Tier-A/B sources we can attest to for this row ──
          const sources: string[] = [];

          // homepage: url is set + url_last_status is 2xx/3xx + about non-trivial
          const aboutLen = (r.about ?? "").trim().length;
          const urlOk = typeof r.url_last_status === "number"
            && r.url_last_status >= 200 && r.url_last_status < 400;
          const hasUrl = !!(r.agent_url && r.agent_url.trim()) || !!(r.website && r.website.trim());
          if (hasUrl && urlOk && aboutLen >= 80) {
            sources.push("homepage");
          }

          // google_places: any google_* signal recorded
          if (r.google_rating != null || r.google_review_count != null) {
            sources.push("google_places");
          }

          // facebook_official_page: scan external_links JSON
          if (r.external_links) {
            try {
              const links = JSON.parse(r.external_links) as Array<{ type?: string; url?: string }>;
              if (Array.isArray(links) && links.some(l => l && l.type === "facebook" && typeof l.url === "string" && l.url.length > 0)) {
                sources.push("facebook_official_page");
              }
            } catch { /* malformed JSON — skip */ }
          }

          if (sources.length === 0) {
            skipped++;
            continue;
          }

          // ── Build the field_provenance JSON ─────────────────────────────
          // Start from any existing provenance so we don't lose Tier-C / legacy
          // entries the validator already tolerates (it just won't count them).
          let existing: Record<string, unknown> = {};
          if (r.field_provenance) {
            try { existing = JSON.parse(r.field_provenance) as Record<string, unknown>; } catch { existing = {}; }
          }

          const stamp = r.last_enriched_at || new Date().toISOString();
          const addrValue = (r.address ?? "").trim();
          const phoneValue = (r.phone ?? "").trim();
          const bizValue = r.is_active === 0 ? "closed" : "active";

          // Build records for each field where we have a value.
          const buildRecords = (value: string) => sources.map(src => ({
            value,
            source_type: src,
            fetched_at: stamp,
          }));

          // Merge: take existing array (post phase53 coercion) per field and
          // append new Tier-A/B records. If existing is single-object (legacy),
          // wrap into array; if missing, start empty.
          const mergeField = (field: string, newRecords: Array<{ value: string; source_type: string; fetched_at: string }>) => {
            const cur = existing[field];
            let arr: Array<Record<string, unknown>>;
            if (Array.isArray(cur)) {
              arr = cur as Array<Record<string, unknown>>;
            } else if (cur && typeof cur === "object") {
              arr = [cur as Record<string, unknown>];
            } else {
              arr = [];
            }
            // Don't duplicate a Tier-A/B source we already have on this field
            const haveSources = new Set(arr.map(rec => (rec.source_type as string | undefined) ?? ""));
            for (const rec of newRecords) {
              if (!haveSources.has(rec.source_type)) {
                arr.push(rec);
              }
            }
            if (arr.length > 0) existing[field] = arr;
          };

          if (addrValue) mergeField("address", buildRecords(addrValue));
          if (phoneValue) mergeField("phone", buildRecords(phoneValue));
          // business_status: always synthesizable from is_active
          mergeField("business_status", buildRecords(bizValue));

          upd.run(JSON.stringify(existing), r.agent_id);
          backfilled++;

          if (backfilled > 0 && backfilled % 200 === 0) {
            console.log(`[migration:pr23] backfilled ${backfilled} agents`);
          }
        }
      });

      for (let i = 0; i < rows.length; i += CHUNK) {
        runChunk(rows.slice(i, i + CHUNK));
      }

      db.prepare("INSERT INTO migrations (name) VALUES ('pr23_backfill_field_provenance_v1')").run();
      console.log(`[migration:pr23] DONE: backfilled ${backfilled} / scanned ${scanned} / skipped ${skipped} (no usable sources)`);
    }
  } catch (err) {
    console.error("Migration pr23_backfill_field_provenance_v1 failed:", err);
  }

  // ─── PR-25 (2026-05-11): relax homepage-source backfill condition ───────
  // Hot-fix on top of PR-23. Background: PR-23 only added the homepage
  // source when url_last_status BETWEEN 200-399. The link-freshness probe
  // (PR-22) had only backfilled url_last_status for the 129 agents already
  // in the pool — leaving ~1271 stranded agents with NULL url_last_status.
  // Net effect: ~450+ agents with rich Google Places ratings ended up with
  // only google_places (source_count=1 → review_required) even though they
  // also have a homepage URL + rich about-text that the homepage scraper
  // already produced.
  //
  // PR-25 adds a homepage source for the SAME set of agents PR-23 already
  // touched, with a RELAXED condition: drop the url_last_status check. We
  // still require:
  //   - agent.url is non-empty (so a "homepage source" claim is meaningful)
  //   - about >= 80 chars (same rich-text threshold PR-23 used to justify
  //     trusting the homepage as a source)
  //
  // The migration only touches rows where PR-23 already produced a non-empty
  // field_provenance, and skips rows where 'homepage' is already recorded
  // (idempotency safeguard — also lets us re-run safely).
  //
  // Source entry shape is the SAME PR-23 used: {value, source_type, fetched_at}.
  // The validator collapses duplicate values into one agreement group, so
  // having homepage + google_places agreeing on address/phone → pool_eligible.
  //
  // Idempotent — guarded by the migrations table AND by an in-row check.
  try {
    const alreadyRan = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'pr25_backfill_homepage_source_v1'"
    ).get();
    if (!alreadyRan) {
      const rows = db.prepare(`
        SELECT a.id           AS agent_id,
               a.url          AS agent_url,
               k.address      AS address,
               k.phone        AS phone,
               k.about        AS about,
               k.last_enriched_at AS last_enriched_at,
               k.field_provenance AS field_provenance
          FROM agents a
          JOIN agent_knowledge k ON k.agent_id = a.id
         WHERE k.field_provenance IS NOT NULL
           AND k.field_provenance != '{}'
           AND k.field_provenance NOT LIKE '%"homepage"%'
           AND a.url IS NOT NULL
           AND TRIM(a.url) != ''
           AND LENGTH(COALESCE(k.about, '')) >= 80
      `).all() as Array<{
        agent_id: string;
        agent_url: string | null;
        address: string | null;
        phone: string | null;
        about: string | null;
        last_enriched_at: string | null;
        field_provenance: string | null;
      }>;

      const upd = db.prepare(
        "UPDATE agent_knowledge SET field_provenance = ? WHERE agent_id = ?"
      );

      let backfilled = 0;
      let skipped = 0;
      const scanned = rows.length;

      const CHUNK = 100;
      type Row = (typeof rows)[number];

      const runChunk = db.transaction((batch: Row[]) => {
        for (const r of batch) {
          let existing: Record<string, unknown> = {};
          if (r.field_provenance) {
            try { existing = JSON.parse(r.field_provenance) as Record<string, unknown>; } catch { existing = {}; }
          }

          const stamp = r.last_enriched_at || new Date().toISOString();
          const addrValue = ((r.address ?? "").trim() || null) as string | null;
          const phoneValue = ((r.phone ?? "").trim() || null) as string | null;
          // business_status: we don't have is_active in this SELECT (and
          // PR-23 already wrote a value); use null so the entry attests
          // presence-of-source without overriding the captured value.
          const bizValue: string | null = null;

          // Merge: dedupe by {source_type, value} so re-running is safe.
          const mergeField = (field: string, value: string | null) => {
            const cur = existing[field];
            let arr: Array<Record<string, unknown>>;
            if (Array.isArray(cur)) {
              arr = cur as Array<Record<string, unknown>>;
            } else if (cur && typeof cur === "object") {
              arr = [cur as Record<string, unknown>];
            } else {
              arr = [];
            }
            const dup = arr.some(rec =>
              (rec.source_type as string | undefined) === "homepage"
              && ((rec.value as string | null | undefined) ?? null) === value
            );
            if (!dup) {
              arr.push({ value, source_type: "homepage", fetched_at: stamp });
              existing[field] = arr;
            }
          };

          let touched = false;
          // Only merge fields PR-23 already has an entry for, to stay
          // strictly additive within the agent's existing field set.
          if ("address" in existing) { mergeField("address", addrValue); touched = true; }
          if ("phone" in existing) { mergeField("phone", phoneValue); touched = true; }
          if ("business_status" in existing) { mergeField("business_status", bizValue); touched = true; }

          if (!touched) {
            skipped++;
            continue;
          }

          upd.run(JSON.stringify(existing), r.agent_id);
          backfilled++;

          if (backfilled > 0 && backfilled % 200 === 0) {
            console.log(`[migration:pr25] backfilled ${backfilled} agents`);
          }
        }
      });

      for (let i = 0; i < rows.length; i += CHUNK) {
        runChunk(rows.slice(i, i + CHUNK));
      }

      db.prepare("INSERT INTO migrations (name) VALUES ('pr25_backfill_homepage_source_v1')").run();
      console.log(`[migration:pr25] DONE: backfilled ${backfilled} / scanned ${scanned} / skipped ${skipped} (no PR-23 field entries)`);
    }
  } catch (err) {
    console.error("Migration pr25_backfill_homepage_source_v1 failed:", err);
  }



  // ─── Phase 5.11 — Umbrella agents schema (A1, 2026-05-15) ────────────
  // Introduces the data model for umbrella-type agents (Bondens marked,
  // Mathallen Oslo, Hanen, Debio, REKO, etc.) that represent organizations
  // OVER producers rather than being producers themselves.
  //
  // Discriminator: umbrella_type IS NOT NULL identifies an umbrella agent.
  // We do NOT add a new role value because the existing agents.role CHECK
  // constraint limits it to A2A-marketplace roles (producer/consumer/...).
  // Adding role='umbrella' would require a table-recreation migration; the
  // umbrella_type discriminator pattern is simpler and forward-compatible.
  //
  // All new columns are nullable so the 1431 existing producer agents are
  // unaffected (all stay umbrella_type=NULL, parent_umbrella_id=NULL, etc).

  // 5.11.A1.1 — new columns on agents (idempotent ALTERs)
  for (const stmt of [
    `ALTER TABLE agents ADD COLUMN umbrella_type TEXT`,
    `ALTER TABLE agents ADD COLUMN parent_umbrella_id TEXT`,
    `ALTER TABLE agents ADD COLUMN umbrella_member_count INTEGER`,
    `ALTER TABLE agents ADD COLUMN umbrella_scrape_config TEXT`,
    `ALTER TABLE agents ADD COLUMN umbrella_venues TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }

  // 5.11.A1.2 — agent_affiliations table for producer ↔ umbrella links
  // PR-58 (2026-05-16): added 'inferred' to source CHECK + new evidence_json
  // column to support C.1-C auto-tag enrichment (Debio organic-cert detector
  // POSTs pending_confirmation rows with evidence snippets).
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_affiliations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      producer_id TEXT NOT NULL,
      umbrella_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_confirmation'
        CHECK(status IN ('pending_confirmation','active','historical','rejected','review_required')),
      source TEXT NOT NULL
        CHECK(source IN ('self_claimed','scraped','admin','umbrella_confirmed','inferred')),
      labels TEXT,                          -- JSON array of label keys
      notes TEXT,
      joined_at TEXT,
      confirmed_at TEXT,
      expires_at TEXT,
      field_provenance TEXT,
      evidence_json TEXT,                   -- PR-58: JSON {matched_keywords, evidence_snippets, confidence, source_url}
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(producer_id, umbrella_id),
      FOREIGN KEY (producer_id) REFERENCES agents(id) ON DELETE CASCADE,
      FOREIGN KEY (umbrella_id) REFERENCES agents(id) ON DELETE CASCADE
    )
  `);

  // 5.11.A1.3 — Indexes for the two most-common query patterns
  db.exec(`CREATE INDEX IF NOT EXISTS idx_affiliations_producer ON agent_affiliations(producer_id, status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_affiliations_umbrella ON agent_affiliations(umbrella_id, status)`);

  // ─── PR-58 (2026-05-16): additive migrations for existing DBs ────────
  // Two changes vs A1.2 baseline:
  //   1. Add evidence_json column (nullable) — easy ALTER.
  //   2. Widen source CHECK constraint to include 'inferred' — SQLite
  //      can't ALTER CHECK in place, so we rebuild the table only when
  //      the constraint is missing (idempotent on already-migrated DBs).
  try {
    const cols = db.prepare("PRAGMA table_info(agent_affiliations)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === "evidence_json")) {
      db.exec("ALTER TABLE agent_affiliations ADD COLUMN evidence_json TEXT");
    }
  } catch (e) {
    console.warn("[init][pr-58] evidence_json migration skipped:", e instanceof Error ? e.message : String(e));
  }

  try {
    // Read the table's create-statement from sqlite_master and check
    // whether 'inferred' already appears in the source CHECK list.
    const schemaRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_affiliations'"
    ).get() as { sql: string } | undefined;
    const needsRebuild = schemaRow && !/'inferred'/.test(schemaRow.sql);
    if (needsRebuild) {
      // Rebuild table with widened source CHECK. Wrapped in a transaction
      // so we never leave a half-rebuilt schema if one statement fails.
      const tx = db.transaction(() => {
        db.exec(`
          CREATE TABLE agent_affiliations__pr58_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            producer_id TEXT NOT NULL,
            umbrella_id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending_confirmation'
              CHECK(status IN ('pending_confirmation','active','historical','rejected')),
            source TEXT NOT NULL
              CHECK(source IN ('self_claimed','scraped','admin','umbrella_confirmed','inferred')),
            labels TEXT,
            notes TEXT,
            joined_at TEXT,
            confirmed_at TEXT,
            expires_at TEXT,
            field_provenance TEXT,
            evidence_json TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            updated_at TEXT DEFAULT (datetime('now')),
            UNIQUE(producer_id, umbrella_id),
            FOREIGN KEY (producer_id) REFERENCES agents(id) ON DELETE CASCADE,
            FOREIGN KEY (umbrella_id) REFERENCES agents(id) ON DELETE CASCADE
          )
        `);
        // Copy all existing rows. evidence_json may already exist (from the
        // ALTER above), or default to NULL.
        db.exec(`
          INSERT INTO agent_affiliations__pr58_new
            (id, producer_id, umbrella_id, status, source, labels, notes,
             joined_at, confirmed_at, expires_at, field_provenance,
             evidence_json, created_at, updated_at)
          SELECT id, producer_id, umbrella_id, status, source, labels, notes,
                 joined_at, confirmed_at, expires_at, field_provenance,
                 evidence_json, created_at, updated_at
          FROM agent_affiliations
        `);
        db.exec(`DROP TABLE agent_affiliations`);
        db.exec(`ALTER TABLE agent_affiliations__pr58_new RENAME TO agent_affiliations`);
        // Indexes were dropped with the old table — recreate them now so
        // the same boot doesn't leave them missing.
        db.exec(`CREATE INDEX IF NOT EXISTS idx_affiliations_producer ON agent_affiliations(producer_id, status)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_affiliations_umbrella ON agent_affiliations(umbrella_id, status)`);
      });
      tx();
      console.log("[init][pr-58] agent_affiliations.source CHECK widened to include 'inferred'");
    }
  } catch (e) {
    console.warn("[init][pr-58] source-CHECK widening skipped:", e instanceof Error ? e.message : String(e));
  }

  // ─── PR-64 (2026-05-16): widen status CHECK to include 'review_required' ──
  // Adds a fifth allowed status used by the Hanen matcher v2 for MEDIUM-
  // confidence matches that need human triage before the producer is
  // exposed publicly as a Hanen member. Mirrors the PR-58 rebuild
  // pattern exactly — idempotent: only runs when the current CHECK
  // doesn't already include 'review_required'.
  try {
    const schemaRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_affiliations'"
    ).get() as { sql: string } | undefined;
    const needsRebuild = schemaRow && !/'review_required'/.test(schemaRow.sql);
    if (needsRebuild) {
      const tx = db.transaction(() => {
        db.exec(`
          CREATE TABLE agent_affiliations__pr64_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            producer_id TEXT NOT NULL,
            umbrella_id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending_confirmation'
              CHECK(status IN ('pending_confirmation','active','historical','rejected','review_required')),
            source TEXT NOT NULL
              CHECK(source IN ('self_claimed','scraped','admin','umbrella_confirmed','inferred')),
            labels TEXT,
            notes TEXT,
            joined_at TEXT,
            confirmed_at TEXT,
            expires_at TEXT,
            field_provenance TEXT,
            evidence_json TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            updated_at TEXT DEFAULT (datetime('now')),
            UNIQUE(producer_id, umbrella_id),
            FOREIGN KEY (producer_id) REFERENCES agents(id) ON DELETE CASCADE,
            FOREIGN KEY (umbrella_id) REFERENCES agents(id) ON DELETE CASCADE
          )
        `);
        db.exec(`
          INSERT INTO agent_affiliations__pr64_new
            (id, producer_id, umbrella_id, status, source, labels, notes,
             joined_at, confirmed_at, expires_at, field_provenance,
             evidence_json, created_at, updated_at)
          SELECT id, producer_id, umbrella_id, status, source, labels, notes,
                 joined_at, confirmed_at, expires_at, field_provenance,
                 evidence_json, created_at, updated_at
          FROM agent_affiliations
        `);
        db.exec(`DROP TABLE agent_affiliations`);
        db.exec(`ALTER TABLE agent_affiliations__pr64_new RENAME TO agent_affiliations`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_affiliations_producer ON agent_affiliations(producer_id, status)`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_affiliations_umbrella ON agent_affiliations(umbrella_id, status)`);
      });
      tx();
      console.log("[init][pr-64] agent_affiliations.status CHECK widened to include 'review_required'");
    }
  } catch (e) {
    console.warn("[init][pr-64] status-CHECK widening skipped:", e instanceof Error ? e.message : String(e));
  }

  // «Mine valg» S3-2: the owner hides one affiliation from the producer page
  // (owner_hidden_at = when; NULL = shown). Additive and nullable, after the
  // PR-58/PR-64 rebuilds above so a rebuild can never drop it on this boot.
  try {
    const cols = db.prepare("PRAGMA table_info(agent_affiliations)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === "owner_hidden_at")) {
      db.exec("ALTER TABLE agent_affiliations ADD COLUMN owner_hidden_at TEXT");
    }
  } catch (e) {
    console.warn("[init][mine-valg-s3-2] owner_hidden_at migration skipped:", e instanceof Error ? e.message : String(e));
  }

  // 5.11.A1.4 — Optional partial index on umbrella agents (umbrella_type IS NOT NULL)
  // Speeds up "list all umbrellas" queries. Partial-index pattern matches PR-23's
  // is_active filter so it stays cheap.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_umbrella_type ON agents(umbrella_type) WHERE umbrella_type IS NOT NULL`);

  // ─── Phase 5.11 PR-56 (2026-05-16): Bondens marked events scraper ────
  // Stores upcoming markedsdager scraped daily from bondensmarked.no/markeder.
  // Each row links to a venue agent (umbrella_type='venue') OR — when no
  // venue matches by name — falls back to the lokallag whose city contains
  // the event's location_text. event_slug is the canonical
  // <venue-slug>-<YYYY-MM-DD> string from the source URL and is unique so
  // re-runs are idempotent (INSERT OR REPLACE).
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm_market_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      venue_agent_id TEXT NOT NULL,
      event_slug TEXT UNIQUE NOT NULL,
      event_name TEXT NOT NULL,
      location_text TEXT,
      start_at TEXT NOT NULL,
      end_at TEXT,
      source_url TEXT NOT NULL,
      scraped_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (venue_agent_id) REFERENCES agents(id) ON DELETE CASCADE
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_bm_events_venue ON bm_market_events(venue_agent_id, start_at)`);
  // Regular index on start_at — supports "upcoming events" range queries
  // (datetime('now')-relative). A partial index with WHERE clause was
  // considered but rejected: SQLite evaluates datetime('now') at index-build
  // time only, which would fix the cutoff at deploy time and need a manual
  // REINDEX as the cutoff drifts forward. A regular index is simpler and
  // SQLite's planner handles the range scan cheaply at this table size.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_bm_events_start ON bm_market_events(start_at)`);

  // ─── PR-94 (2026-06-01): Phase B.2 — bm_venue agents ────────────────
  // Root-cause analysis 2026-06-01 found ~73% of unmatched BM events are
  // festivals / town-squares / landmarks (not producers and not lokallag).
  // The matcher\'s PR-56 premise — "every BM event matches an existing
  // agent" — was wrong; these venues need their own agent rows.
  //
  // Design: extend the existing agents table (not a new table) with two
  // nullable columns:
  //   - agent_review_status TEXT  — only populated for umbrella_type=\'bm_venue\';
  //                                  values \'pending_review\', \'confirmed\', \'rejected\'.
  //                                  All existing rows stay NULL (no behavioural change).
  //   - bm_venue_meta TEXT (JSON)  — first-seen event name + locations list +
  //                                  first_seen_at; lets Daniel decide whether
  //                                  to confirm the venue without re-scraping.
  //
  // umbrella_type=\'bm_venue\' is a new discriminator value (not added to a
  // CHECK constraint — umbrella_type is a plain TEXT column). Marketplace
  // search already filters umbrella_type IS NULL so public producer search
  // is untouched. Profile/umbrella/bm-events endpoints filter out
  // pending_review+rejected rows.
  for (const stmt of [
    `ALTER TABLE agents ADD COLUMN agent_review_status TEXT`,
    `ALTER TABLE agents ADD COLUMN bm_venue_meta TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected on re-init */ }
  }
  // Partial index on the review-queue column so the admin "list pending"
  // endpoint is cheap even when the agents table is large.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_review_status ON agents(agent_review_status) WHERE agent_review_status IS NOT NULL`);

  // ─── Phase 5.11 C.2 (2026-05-16): Hanen member-scraping unmatched log ──
  // hanen.no/medlemmer scraper (src/services/hanen-scraper.ts) writes one
  // row per parsed Hanen member that did NOT match any existing agent
  // above the 0.85 Dice threshold. The table is intentionally append-and-
  // refresh (UNIQUE on parsed_name): re-running the scraper updates the
  // last_seen_at + best_match_score so we can audit drift over time, but
  // never creates duplicate rows. Phase B.2-equivalent (auto-create new
  // producer agents for unmatched Hanen members) will read from here
  // later — that work is deferred.
  //
  // Why a separate table (not just errors[]): the bm-events errors[] is
  // ephemeral (returned in the scrape response, then lost). Hanen has
  // potentially ~50-200 unmatched members across a year of re-scrapes;
  // they're worth durable storage so we can build a triage UI for Daniel.
  db.exec(`
    CREATE TABLE IF NOT EXISTS hanen_unmatched_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parsed_name TEXT UNIQUE NOT NULL,
      parsed_location TEXT,
      parsed_website TEXT,
      parsed_category TEXT,
      source_url TEXT NOT NULL,
      best_match_score REAL,
      first_seen_at TEXT DEFAULT (datetime('now')),
      last_seen_at TEXT DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_hanen_unmatched_last_seen ON hanen_unmatched_members(last_seen_at)`);

  // ─── PR-68 (2026-05-17): hanen_unmatched_members.imported_agent_id ──
  // Phase B.2 batch-import endpoint promotes unmatched Hanen rows into
  // new producer agents. We track the resulting agent id ON the
  // unmatched row so subsequent /admin/hanen/batch-import-unmatched
  // calls skip already-imported rows (re-run safety). Mirrors the
  // PR-58 additive-migration pattern (ALTER TABLE inside a try/catch).
  try {
    const cols = db.prepare("PRAGMA table_info(hanen_unmatched_members)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === "imported_agent_id")) {
      db.exec(`ALTER TABLE hanen_unmatched_members ADD COLUMN imported_agent_id TEXT`);
    }
  } catch (e) {
    console.warn("[init][pr-68] hanen_unmatched_members.imported_agent_id migration skipped:", e instanceof Error ? e.message : String(e));
  }
  // ─── Phase 5.11 C.1-A (2026-05-16): Debio TRACES cross-check ────────
  // Unmatched Debio organic-operators surfaced by /admin/debio/cross-check.
  // We do NOT auto-create producer agents for these — the operator may be
  // a legal entity that legitimately isn't on our marketplace yet. The row
  // gives the orchestrator visibility (`first_seen_at`, `last_seen_at`,
  // `best_match_score`) so a future manual-review or relaxed-fuzzy pass can
  // attempt the link. operator_name is UNIQUE so the cross-check is
  // idempotent on re-runs (ON CONFLICT updates `last_seen_at`).
  db.exec(`
    CREATE TABLE IF NOT EXISTS debio_unmatched_operators (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operator_name TEXT UNIQUE NOT NULL,
      postal_code TEXT,
      operator_identifier TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      best_match_score REAL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_debio_unmatched_last_seen ON debio_unmatched_operators(last_seen_at)`);

  // ─── PR-95 (2026-06-01): Debio organic-cert verification flags ──────
  // Daniel directive: only show "Debio" label when actually verified via
  // finnoko.debio.no. These columns are populated by
  // syncDebioVerifications() (src/services/debio-verification-service.ts)
  // which runs daily at 04:00 UTC. They are NOT set by seed-data or
  // text-inference; that source-of-truth was removed in PR-95 from
  // src/_seeds/seed-knowledge.ts.
  //   debio_verified         : 1 iff matched against the public
  //                            finnoko.debio.no/api/acm/companies feed.
  //   debio_verified_at      : ISO-8601 timestamp of last successful match.
  //   debio_finnoko_id       : partner_sid from the finnoko record (stable
  //                            numeric id, stored as text for column-type
  //                            compatibility with other id columns).
  // Additive — idempotent ALTERs, same defensive try/catch pattern as the
  // PR-58/PR-68 migrations above.
  for (const stmt of [
    `ALTER TABLE agents ADD COLUMN debio_verified INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE agents ADD COLUMN debio_verified_at TEXT`,
    `ALTER TABLE agents ADD COLUMN debio_finnoko_id TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_debio_verified ON agents(debio_verified) WHERE debio_verified = 1`);
  } catch { /* partial index unsupported or already created */ }

  // ─── Økologi S1 (A2A dev-request 2026-10-28-rfb-okologisk-merking-debio-
  // register-og-tekstrevisjon): status from Debio's full register ─────────
  // Written by syncDebioRegister() (services/debio-register-sync.ts), daily
  // behind RFB_DEBIO_REGISTER_SYNC or via POST /admin/debio/register-sync.
  // No row = never checked against the register (finnoko-only, as before).
  // agents.debio_verified stays the column every reader uses; the register
  // sync derives it (= 1 iff debio_status 'okologisk' and the certificate
  // valid). No Debio person names or streets are stored (S1.6): the review
  // table keeps only sid / org.nr. / status / validity / product groups /
  // postal code / city / method / score.
  //
  // One row per agent in a side table, NOT six new columns on `agents`: any
  // wider `agents` row flips SQLite's index choice for the unordered public
  // scans (idx_agents_geo → idx_agents_role), which reorders discover /
  // find-match / lokal_discover answers (dyre-oppslag-tak,
  // strukturerte-lister-tak, name-search-fts pin that order).
  //   debio_status         : okologisk | karens | annet | ingen
  //   debio_cert_valid_to  : YYYY-MM-DD of the certificate behind the status
  //   debio_product_groups : JSON array of product-group codes (LBP, FIO …)
  //   debio_sid            : Debio certificate sid
  //   debio_checked_at     : ISO-8601 of the register run that set the row
  //   debio_match_method   : org_nr | tag_org_nr | finnoko_domain | name_postal |
  //                          street_postal | street_city | review (NULL = no match)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_debio_status (
        agent_id TEXT PRIMARY KEY,
        debio_status TEXT NOT NULL CHECK (debio_status IN ('okologisk','karens','annet','ingen')),
        debio_cert_valid_to TEXT,
        debio_product_groups TEXT,
        debio_sid TEXT,
        debio_checked_at TEXT NOT NULL,
        debio_match_method TEXT
      )
    `);
  } catch (err) {
    console.error("Migration agent_debio_status (økologi S1) failed:", err);
  }
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS debio_register_sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_attempt_at TEXT,
        last_success_at TEXT,
        last_success_rows INTEGER,
        last_reject_at TEXT,
        last_reject_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS debio_match_review (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        debio_sid TEXT,
        org_nr TEXT,
        status TEXT NOT NULL,
        cert_valid_to TEXT,
        product_groups TEXT,
        postal_code TEXT,
        city TEXT,
        match_method TEXT NOT NULL,
        score REAL,
        reasons TEXT,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected')),
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        decided_at TEXT,
        UNIQUE (agent_id, entity_key)
      );
      CREATE INDEX IF NOT EXISTS idx_debio_match_review_state ON debio_match_review(state);
      CREATE TABLE IF NOT EXISTS debio_status_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        old_status TEXT,
        new_status TEXT,
        old_verified INTEGER,
        new_verified INTEGER,
        reason TEXT NOT NULL,
        debio_sid TEXT,
        source TEXT NOT NULL,
        changed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_debio_status_changes_agent ON debio_status_changes(agent_id);
    `);
  } catch (err) {
    console.error("Migration debio register (økologi S1) failed:", err);
  }

  // ─── Økologi S4b-2: Debio certificate-detail lines, stored weekly ────────
  // Written only by syncDebioCertDetails() (services/debio-cert-detail-sync.ts),
  // behind RFB_DEBIO_CERT_DETAIL_SYNC (off by default) or via
  // POST /admin/debio/cert-detail-sync. One row per agent; nothing reads the
  // lines yet (S4c). lines_json holds only {label, statusCode, statusText,
  // organic} per line — never partnerFullName or any other Debio name /
  // street (S1.6). ok=0 rows carry a body-free last_error and wait 7 days.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_debio_cert_detail (
        agent_id TEXT PRIMARY KEY,
        enquiry_orig_sid INTEGER,
        fetched_at TEXT NOT NULL,
        ok INTEGER NOT NULL,
        recognized INTEGER NOT NULL DEFAULT 0,
        lines_json TEXT,
        status_counts_json TEXT,
        organic_line_count INTEGER NOT NULL DEFAULT 0,
        line_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      )
    `);
  } catch (err) {
    console.error("Migration agent_debio_cert_detail (økologi S4b-2) failed:", err);
  }


  // ─── Phase 0 (orch-pr-20260614-5): products catalog table ────────────────
  // Queryable product catalog seeded from agent_knowledge.products via
  // POST /admin/products/backfill. Availability field defaults to 'in_stock'
  // for backfill rows; Phase 1 will add cart + delivery windows.
  //
  // UNIQUE(agent_id, name_norm) ensures idempotent upserts: re-running
  // backfill updates price/category but never creates duplicate rows.
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id           TEXT PRIMARY KEY,
      agent_id     TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      name_norm    TEXT NOT NULL,
      description  TEXT,
      unit         TEXT,
      price_nok    REAL,
      currency     TEXT NOT NULL DEFAULT 'NOK',
      availability TEXT NOT NULL DEFAULT 'in_stock',
      stock_qty    INTEGER,
      category     TEXT,
      image_url    TEXT,
      source       TEXT NOT NULL DEFAULT 'enrichment',
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_products_agent_id ON products(agent_id)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_products_agent_name_norm ON products(agent_id, name_norm)`);

  // products.availability_updated_at / availability_source — added for
  // dev-request 2026-07-13-supply-graph-v1 (Slice 1). Additive only — does
  // NOT touch the existing `availability` column or its default. Nullable
  // timestamp lets us tell "never producer-set" (NULL) from "producer set it,
  // possibly a while ago"; source defaults to 'enrichment' so every existing
  // row (and every future enrichment-written row) keeps behaving exactly as
  // before — only rows a producer has explicitly set via the (future)
  // owner-portal endpoint get source='producer_dashboard' and become subject
  // to staleness in src/services/supply-graph.ts.
  // SQLite has no ADD COLUMN IF NOT EXISTS — same try/catch-duplicate-column
  // guard as every other additive migration in this file.
  try {
    db.exec(`ALTER TABLE products ADD COLUMN availability_updated_at TEXT`);
  } catch {
    // Column already exists
  }
  try {
    db.exec(`ALTER TABLE products ADD COLUMN availability_source TEXT NOT NULL DEFAULT 'enrichment'`);
  } catch {
    // Column already exists
  }

  // dev-request 2026-10-21-rfb-bestillinger-klar-for-forste-ekte-handel, skive 4:
  // food information the buyer sees before submitting. Written only by the
  // admin producer-list endpoint (POST /admin/products/producer-list) for
  // pre-packaged food: ingredients (free text), allergens (JSON array of
  // strings; '[]' = the producer states none) and net_weight (text such as
  // '250 g'). Additive nullable columns; NULL = not stated. Same
  // try/catch-duplicate-column guard as above.
  for (const col of ["ingredients TEXT", "allergens TEXT", "net_weight TEXT"]) {
    try {
      db.exec(`ALTER TABLE products ADD COLUMN ${col}`);
    } catch {
      // Column already exists
    }
  }

  // dev-request 2026-10-21-rfb-produktimport-fra-egen-nettside, skive 2: the
  // provenance product-catalog-sync carries over from agent_knowledge.products
  // (ProductInfo.sourceUrl / fetchedAt / confirmedAt). source_url = the page a
  // price was read from, fetched_at = when, owner_confirmed_at = when the owner
  // last saved/confirmed it. Additive nullable columns; NULL = unknown. None of
  // them is read by the orderability gate. Same try/catch-duplicate-column
  // guard as above.
  for (const col of ["source_url TEXT", "fetched_at TEXT", "owner_confirmed_at TEXT"]) {
    try {
      db.exec(`ALTER TABLE products ADD COLUMN ${col}`);
    } catch {
      // Column already exists
    }
  }

  // ─── Phase 1 (orch-pr-20260614-6): cart + orders tables ─────────────────
  // Cart MVP ("handleliste"). No payment, no seller notification (Phase 1).
  // Anonymous buyer: capability-token model (buyer_ref). Pickup only.
  // These tables supersede the in-memory reservation routes going forward;
  // the old /api/reservations routes are kept for backward compat during
  // the transition period.

  db.exec(`
    CREATE TABLE IF NOT EXISTS carts (
      id          TEXT PRIMARY KEY,
      buyer_ref   TEXT NOT NULL,
      buyer_kind  TEXT NOT NULL DEFAULT 'platform_agent',
      status      TEXT NOT NULL DEFAULT 'open'
                    CHECK(status IN ('open','submitted','cancelled','expired')),
      currency    TEXT NOT NULL DEFAULT 'NOK',
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at  TEXT
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_carts_buyer_ref ON carts(buyer_ref)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS cart_items (
      id                   TEXT PRIMARY KEY,
      cart_id              TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
      product_id           TEXT NOT NULL,
      agent_id             TEXT NOT NULL,
      qty                  INTEGER NOT NULL CHECK(qty > 0),
      unit_price_snapshot  REAL,
      line_note            TEXT,
      added_at             TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(cart_id, product_id)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cart_items_cart_id ON cart_items(cart_id)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id             TEXT PRIMARY KEY,
      cart_id        TEXT,
      agent_id       TEXT NOT NULL,
      buyer_ref      TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'pending'
                       CHECK(status IN ('pending','confirmed','declined','ready','completed','cancelled')),
      fulfilment     TEXT NOT NULL DEFAULT 'pickup',
      pickup_time    TEXT,
      total_nok      REAL,
      confirm_token  TEXT,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_cart_id   ON orders(cart_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_agent_id  ON orders(agent_id)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS order_items (
      id                   TEXT PRIMARY KEY,
      order_id             TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id           TEXT,
      name_snapshot        TEXT,
      qty                  INTEGER,
      unit_price_snapshot  REAL,
      line_total           REAL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id)`);

  // ─── dev-request 2026-07-13-pilot-ordre-loop: selgervarsling + livssyklus
  // + trust-ledger for cart-ordre (RFB) ────────────────────────────────────
  // All additive. Same defensive try/catch ALTER idiom as the brreg slice
  // below; brand-new tables use plain CREATE TABLE IF NOT EXISTS (the safe
  // migration for a never-existed-before table — see contact_clicks note).
  //
  //   agents.order_notifications_opt_in : send-gate. 0 (default) = NEVER
  //       notify this producer about orders. Only an explicit admin action
  //       (POST /admin/orders/notification-optin) flips it to 1.
  //   agents.order_notification_email   : override recipient, admin-set OR
  //       owner-confirmed (S1b punkt 7: a verified owner requests it and it
  //       is written only after the link mailed to the new address is used —
  //       routes/owner-portal.ts). When set, it wins over contact_email AND
  //       counts as "verified contact" (an admin explicitly chose it, or the
  //       owner proved control of it — this is also how Daniel points a test
  //       agent at his own inbox, mirroring the booking test-provider
  //       pattern). When NULL, contact_email is used and the agent must be
  //       verification_status='verified' in agent_knowledge.
  //   orders.cancel_reason              : why a cancelled order was cancelled
  //       ('no_show' is the only writer today — producer "Ikke hentet").
  for (const stmt of [
    `ALTER TABLE agents ADD COLUMN order_notifications_opt_in INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE agents ADD COLUMN order_notification_email TEXT`,
    `ALTER TABLE orders ADD COLUMN cancel_reason TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }

  // A2A dev-request 2026-11-21-rfb-kjop-i-nettbutikken-for-produsenter-med-
  // egen-butikk, skive 2: the «Mine valg» switch orders.webshop («Send kunden
  // til nettbutikken min») — one truth, written only through the registry's
  // storage adapter (services/webshop-link.ts WEBSHOP_LINK_ADAPTER). 0 (default)
  // = off for every existing and new row. Read only while
  // RFB_WEBSHOP_LINK_ENABLED is on; with the flag off it stands without effect
  // (the rollback). Same try/catch-duplicate-column guard as above.
  try {
    db.exec(`ALTER TABLE agents ADD COLUMN webshop_link_opt_in INTEGER NOT NULL DEFAULT 0`);
  } catch { /* already exists — expected */ }

  // confirm_token is now a lookup key (the /produsent/ordre/:token page), so
  // index it. UNIQUE preferred (it's a capability token, 16 random bytes) —
  // but this must NEVER be able to break boot on an existing prod DB, so a
  // hypothetical pre-existing duplicate falls back to a non-unique index.
  // Multiple NULLs are fine in a SQLite UNIQUE index (NULLs are distinct).
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_confirm_token ON orders(confirm_token)`);
  } catch {
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_confirm_token ON orders(confirm_token)`);
    } catch { /* index creation is best-effort — lookups still work unindexed */ }
  }

  // order_events: append-only status-transition timeline per order. Written
  // by cart-service.transitionOrder() on every legal transition; exposed to
  // the buyer via getOrder() (lokal_order_status / GET /api/marketplace/
  // orders/:id) and to the producer via the /produsent/ordre/:token page.
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_events (
      id           TEXT PRIMARY KEY,
      order_id     TEXT NOT NULL,
      from_status  TEXT,
      to_status    TEXT NOT NULL,
      actor        TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events(order_id)`);

  // trust_events: the transaction trust-ledger. One row per terminal
  // transaction outcome (order completed / no-show / declined today;
  // booking_attended / booking_no_show reserved for the booking-resolve
  // wiring later — recordTrustEvent() in services/trust-event-service.ts is
  // the single write path). Read by trust-score-service's interaction
  // signal. No FK on agent_id (same convention as contact_clicks /
  // analytics_agent_views: history survives agent deletion).
  db.exec(`
    CREATE TABLE IF NOT EXISTS trust_events (
      id          TEXT PRIMARY KEY,
      agent_id    TEXT NOT NULL,
      event_type  TEXT NOT NULL CHECK(event_type IN (
                    'order_completed','order_no_show','order_declined',
                    'booking_attended','booking_no_show')),
      ref         TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_trust_events_agent_id ON trust_events(agent_id)`);

  // ─── dev-request 2026-09-16-handleliste-med-produsentvalg-og- ───────────
  // bestillingsflyt, Slice 1: cart_wishes (handleliste-modell) + contact
  // fields on carts + cart_handoffs (analytics only, no PII). Purely
  // additive — same idempotent try/catch ALTER idiom as the pilot-ordre-loop
  // block above, plain CREATE TABLE IF NOT EXISTS for the two brand-new
  // tables. Slice 0 (catalog-offers.ts / lokal_find_offers) already shipped;
  // this slice adds the wish/offer-choice model + submit's contact_handoffs
  // path. Does NOT touch `orders`/`order_items` schema or
  // order-notify-service.ts's gating — that's Slice 2.
  //
  //   cart_wishes          : "I want X" before a concrete offer is chosen.
  //       chosen_product_id : set when the buyer picks a can_order offer —
  //         cart-service.chooseCartWishOffer() ALSO upserts a mirroring
  //         cart_items row via the existing addCartItem() machinery, so
  //         submitCart()'s per-producer order path needs no changes to find
  //         it. mode='order' in that case.
  //       chosen_agent_id   : set when the buyer picks a "contact producer
  //         myself" producer instead — no cart_items row, mode='contact'.
  //       Both are mutually exclusive per wish (submit-time logic assumes
  //       at most one is non-NULL) but the CHECK stays permissive (NULL/NULL
  //       is the pre-choice state); the exclusivity is enforced in code.
  //   carts.buyer_name/buyer_email/buyer_phone/delivery_note : optional
  //       contact fields collected at submit — personal data, minimal,
  //       never logged (see routes/marketplace-cart.ts), swept 30 days
  //       after terminal order status (services/cart-contact-sweep.ts).
  //   carts.contact_consent_at : server timestamp, set ONLY when the
  //       submit caller explicitly passed contact_consent=true — never
  //       inferred from the mere presence of contact fields.
  //   cart_handoffs         : analytics-only event — "a contact-producer
  //       handoff happened" — agent_id + cart_id + item_count + created_at.
  //       Deliberately NO buyer contact fields (that's the whole point: the
  //       platform never learns who the buyer is for a contact producer,
  //       only that a handoff occurred, for outreach signal).
  for (const stmt of [
    `ALTER TABLE carts ADD COLUMN buyer_name TEXT`,
    `ALTER TABLE carts ADD COLUMN buyer_email TEXT`,
    `ALTER TABLE carts ADD COLUMN buyer_phone TEXT`,
    `ALTER TABLE carts ADD COLUMN delivery_note TEXT`,
    `ALTER TABLE carts ADD COLUMN contact_consent_at TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }

  // ─── source_client (dev-request 2026-11-12-rfb-c1-claude-knapp-sporing-
  // gjenkjenning, slice C1-B2) ─────────────────────────────────────────────
  // Which AI assistant a cart (and the orders submitted from it) came from:
  // one of SOURCE_CLIENT_LABELS in utils/url-utm.ts ('chatgpt', 'claude', …),
  // the same label set as gardssalg_bookings.source_client (F1-1). Set only by
  // the MCP tool lokal_cart_create; NULL for carts from the website, REST, A2A
  // and every row created before this column. A coarse assistant tag: it never
  // identifies a person and is never used for access control. Additive,
  // nullable.
  for (const stmt of [
    `ALTER TABLE carts ADD COLUMN source_client TEXT`,
    `ALTER TABLE orders ADD COLUMN source_client TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS cart_wishes (
      id                 TEXT PRIMARY KEY,
      cart_id            TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
      term               TEXT NOT NULL,
      qty                INTEGER NOT NULL CHECK(qty > 0),
      unit_hint          TEXT,
      chosen_product_id  TEXT,
      chosen_agent_id    TEXT,
      mode               TEXT CHECK(mode IS NULL OR mode IN ('order','contact')),
      created_at         TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cart_wishes_cart_id ON cart_wishes(cart_id)`);

  // ─── orch-pr-20260919-handleliste-slice1 fix-up (reviewer CHANGES- ─────
  // REQUESTED, must-fix) ───────────────────────────────────────────────────
  // cart_items.wish_id: nullable, additive — scopes a wish's mirrored
  // cart_items row to THAT SPECIFIC WISH instead of the row being
  // addressable only by (cart_id, product_id). Without this, two different
  // cart_wishes rows choosing the SAME product_id (duplicate search terms
  // resolving to one catalog product, a retried PATCH, a bumped-qty second
  // wish line — all normal) could silently clobber or delete each other's
  // cart_items row via the old cart_id+product_id-only DELETE/upsert in
  // chooseCartWishOffer()/deleteCartWish() — up to silent order/data loss
  // at submitCart() with no error. NULL for cart_items rows added directly
  // (not via a wish) — does not disturb that flow. Same idempotent
  // try/catch ALTER idiom as every other additive column in this file.
  // Placed after cart_wishes so the REFERENCES target already exists.
  for (const stmt of [
    `ALTER TABLE cart_items ADD COLUMN wish_id TEXT REFERENCES cart_wishes(id)`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_cart_items_wish_id ON cart_items(wish_id) WHERE wish_id IS NOT NULL`);
  } catch { /* partial index unsupported or already created */ }

  db.exec(`
    CREATE TABLE IF NOT EXISTS cart_handoffs (
      id           TEXT PRIMARY KEY,
      agent_id     TEXT NOT NULL,
      cart_id      TEXT NOT NULL,
      item_count   INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cart_handoffs_agent_id ON cart_handoffs(agent_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cart_handoffs_cart_id ON cart_handoffs(cart_id)`);

  // ─── dev-request 2026-09-16-handleliste-med-produsentvalg-og- ───────────
  // bestillingsflyt, skive 2: hybrid utsending — the buyer's contact fields
  // are COPIED from `carts` onto `orders` at submit time (cart-service.ts's
  // submitCart()), and ONLY when the buyer consented (contact_consent=true),
  // so the producer e-mail (order-notify-service.ts's v2 template) and the
  // tokenized /produsent/ordre/:token page read them straight off the order
  // — an order must stand on its own (it survives the cart's own 30-day
  // contact-data sweep running on a different clock; see
  // cart-contact-sweep.ts). Same 5 columns, same names, as carts' own
  // Slice-1 columns above — purely additive, idempotent ALTER idiom.
  // Invariant: a non-NULL value here ⇒ the buyer consented to sharing it.
  // Nulled by cart-contact-sweep.ts 30 days after the order itself reaches a
  // TERMINAL status (declined/completed/cancelled), independent of the
  // cart-level sweep, which waits for every order in the cart.
  for (const stmt of [
    `ALTER TABLE orders ADD COLUMN buyer_name TEXT`,
    `ALTER TABLE orders ADD COLUMN buyer_email TEXT`,
    `ALTER TABLE orders ADD COLUMN buyer_phone TEXT`,
    `ALTER TABLE orders ADD COLUMN delivery_note TEXT`,
    `ALTER TABLE orders ADD COLUMN contact_consent_at TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }

  // ─── Slice 1 of dev-request 2026-06-30-brreg-verification-gate ─────────
  // Schema + lookup-function ONLY. This slice does NOT wire org-nr
  // verification into any registration/enrichment endpoint — that's
  // deferred to a later slice. Purely additive: unused new nullable/
  // defaulted columns, populated by nobody yet.
  //
  //   org_nr             : the agent's 9-digit Norwegian org number, as its
  //                        own column (today it only lives encoded as an
  //                        `org_nr:<value>` tag string inside `tags`).
  //   brreg_verified      : 1 iff a future caller has confirmed this org_nr
  //                        against Brreg via verifyOrgNumber() (services/
  //                        brreg-client.ts). Defaults to 0 — unverified.
  //   brreg_flag          : last BrregFlag ("dissolved" | "bankrupt" |
  //                        "wrong_nace" | "name_mismatch" | "no_orgnr" | null).
  //   brreg_checked_at    : ISO-8601 timestamp of the last verifyOrgNumber()
  //                        check, if any.
  // Additive — idempotent ALTERs, same defensive try/catch pattern as the
  // PR-58/PR-68/PR-95 (debio_verified) migrations above.
  for (const stmt of [
    `ALTER TABLE agents ADD COLUMN org_nr TEXT`,
    `ALTER TABLE agents ADD COLUMN brreg_verified INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE agents ADD COLUMN brreg_flag TEXT`,
    `ALTER TABLE agents ADD COLUMN brreg_checked_at TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_org_nr ON agents(org_nr) WHERE org_nr IS NOT NULL`);
  } catch { /* partial index unsupported or already created */ }

  // ─── Økologi S3c (A2A dev-request 2026-10-28-rfb-okologisk-merking-debio-
  // register-og-tekstrevisjon): an org.nr. the OWNER typed in the portal ────
  // (POST /eier/:agentId/org-nr). A CANDIDATE only: the Debio register sync
  // turns it into a pending debio_match_review row (match_method
  // 'owner_org_nr') that a person approves. Never copied into agents.org_nr,
  // which the sync treats as a safe automatic match.
  //
  // A side table, NOT new columns on `agents`: a wider `agents` row flips
  // SQLite's index choice for the unordered public scans (see the økologi S1
  // note at agent_debio_status; dyre-oppslag-tak, strukturerte-lister-tak and
  // name-search-fts fail with two extra TEXT columns on `agents`).
  //   owner_org_nr    : 9 digits, MOD11-checked
  //   owner_org_nr_at : ISO-8601 of the owner's save
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_owner_org_nr (
        agent_id TEXT PRIMARY KEY,
        owner_org_nr TEXT NOT NULL,
        owner_org_nr_at TEXT NOT NULL
      )
    `);
  } catch (err) {
    console.error("Migration agent_owner_org_nr (økologi S3c) failed:", err);
  }

  // ─── agents_org_nr_audit / agents_org_nr_review_queue (dev-request ─────
  // 2026-07-26-rfb-outreach-tilsig-blokkerdiagnose-og-orgnr, Steg 2) ────────
  //
  // Porting the already-reviewed gårdssalg org_nr-backfill mechanism
  // (gardssalg_content_audit / gardssalg_orgnr_review_queue, init-
  // experiences.ts, dev-request 2026-07-18-gardssalg-profilkvalitet-foer-
  // outreach slice 5b) to the `agents` table, so the same Brreg-name-search
  // candidate generation + strict write-bar veto chain can backfill org_nr
  // for the 959 RFB agents stuck in pending_verify/review_required for lack
  // of a 2nd corroborating address/phone source (GATING_FIELDS,
  // cross-source-validator.ts) — acquiring org_nr unlocks a DIRECT
  // Brreg-by-orgnr lookup (fetchBrregBusinessAddress/fetchBrregContact,
  // brreg-client.ts) as that 2nd source, in a later slice (Steg 3, gated on
  // this one landing first).
  //
  // agents_org_nr_audit mirrors gardssalg_content_audit's shape exactly
  // (insert-only, field-level changelog) — used by applyAgentOrgNr
  // (routes/admin-agents.ts) for the write's audit trail AND by
  // agentOrgNrWasRolledBack's "don't silently re-apply a human-reverted
  // org_nr" check (a manual `UPDATE agents SET org_nr = NULL ...` per this
  // dev-request's own Rollback section does not by itself write a
  // rollback-marker row here — a future rollback ENDPOINT, mirroring
  // POST /admin/gardssalg-content-rollback, would need to; that endpoint is
  // NOT built in this slice, so this check's real trigger condition is a
  // deliberate no-op today, wired ahead of time so a later rollback-endpoint
  // slice doesn't also have to touch the write-bar).
  //
  // agents_org_nr_review_queue mirrors gardssalg_orgnr_review_queue's shape,
  // with one addition — candidate_source ("brreg_name_search" |
  // "local_json_lokalmat" | "local_json_debio") — so POST /admin/agents/
  // org-nr-review-approve can reconstruct an honest evidence_url/provenance
  // source_type for a human-approved write, since a queued candidate may
  // have come from either the vendored local-JSON candidate generator
  // (services/local-orgnr-candidates.ts) or a live Brreg name-search.
  // UNIQUE(agent_id): a re-run of the backfill route upserts a given
  // agent's queue row in place rather than accumulating duplicates, same
  // "refresh, don't pile up" idiom as gardssalg_orgnr_review_queue.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agents_org_nr_audit (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        field_name TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        source_url TEXT,
        batch_id TEXT,
        changed_by TEXT NOT NULL DEFAULT 'system',
        changed_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_org_nr_audit_agent ON agents_org_nr_audit(agent_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_org_nr_audit_batch ON agents_org_nr_audit(batch_id)`);
  } catch (err) {
    console.error("Migration agents_org_nr_audit failed:", err);
  }

  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agents_org_nr_review_queue (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL UNIQUE,
        agent_name TEXT,
        candidate_orgnr TEXT,
        candidate_name TEXT,
        candidate_confidence REAL,
        candidate_address TEXT,
        candidate_source TEXT,
        reason TEXT NOT NULL,
        batch_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_org_nr_review_queue_reason ON agents_org_nr_review_queue(reason)`);
  } catch (err) {
    console.error("Migration agents_org_nr_review_queue failed:", err);
  }

  // ─── Backfill: agents.org_nr from the legacy `org_nr:<value>` tag ───────
  // Existing agent registration (routes/admin-agents.ts) has only ever
  // stored org-nr encoded as a tag string inside the JSON `tags` column.
  // This backfill copies that value into the new first-class org_nr column
  // so a later slice's verification pass has something to read without
  // re-parsing tags. Idempotent — guarded by the migrations table, runs
  // once per DB file. Needs JS/JSON parsing (tags is a JSON array of
  // strings), so this is done in JS rather than raw SQL.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))`);
    const alreadyRan = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'backfill_agents_org_nr_from_tags_v1'"
    ).get();
    if (!alreadyRan) {
      const rows = db.prepare("SELECT id, tags FROM agents").all() as { id: string; tags: string | null }[];
      const orgNrTagRe = /^org_nr:(\d+)$/;
      let backfilled = 0;
      const update = db.prepare("UPDATE agents SET org_nr = ? WHERE id = ?");
      for (const row of rows) {
        if (!row.tags) continue;
        let tags: unknown;
        try { tags = JSON.parse(row.tags); } catch { continue; }
        if (!Array.isArray(tags)) continue;
        for (const t of tags) {
          if (typeof t !== "string") continue;
          const m = orgNrTagRe.exec(t);
          if (m) {
            update.run(m[1], row.id);
            backfilled++;
            break;
          }
        }
      }
      db.prepare("INSERT INTO migrations (name) VALUES ('backfill_agents_org_nr_from_tags_v1')").run();
      console.log(`\u{1F9F9} Migration backfill_agents_org_nr_from_tags_v1: backfilled org_nr for ${backfilled} agent(s) from tags`);
    }
  } catch (err) {
    console.error("Migration backfill_agents_org_nr_from_tags_v1 failed:", err);
  }

  // ─── Slice 1 of dev-request 2026-07-03-agent-profile-conversations-stats ──
  // contact_clicks: intent-tracking for mailto:/tel: clicks (POST beacon)
  // and website/social-link clicks (GET /ut/:agentId/:kind counting
  // redirect). Purely additive — brand-new table, nothing existing reads or
  // writes it yet (frontend wiring + owner-dashboard UI are later slices).
  // Same idiom as the other new-table blocks above (products/carts/orders):
  // a plain `CREATE TABLE IF NOT EXISTS` is itself the safe migration for a
  // never-existed-before table, so no `migrations`-table guard is needed —
  // that guard is only for statements that mutate ALREADY-DEPLOYED rows
  // (ALTERs, backfills), which this isn't.
  //
  //   agent_id   : which agent's profile the click happened on. No FK/
  //                REFERENCES — same convention as analytics_agent_views —
  //                so click history survives an agent later being deleted
  //                or blocklisted.
  //   kind       : 'email' | 'phone' | 'website' | 'external:<type>' where
  //                <type> mirrors agent_knowledge.external_links[].type
  //                (e.g. 'external:facebook'). Never a URL — see
  //                routes/contact-tracking.ts for why that matters (the
  //                open-redirect guard on GET /ut/:agentId/:kind).
  //   session_id : "<ipHash>:<userAgent>", identical shape to
  //                analytics_page_views.session_id (reuses
  //                analyticsService.getOrCreateSessionId — same privacy
  //                posture: hashed IP via crypto.sha256, never a raw IP).
  //   is_bot     : 1 iff parseUserAgent(ua).isBot from analytics-service.ts
  //                (exported for reuse so this doesn't drift from the bot
  //                heuristic used everywhere else in the codebase).
  db.exec(`
    CREATE TABLE IF NOT EXISTS contact_clicks (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id   TEXT NOT NULL,
      kind       TEXT NOT NULL,
      session_id TEXT,
      is_bot     INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_contact_clicks_agent_id ON contact_clicks(agent_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_contact_clicks_created_at ON contact_clicks(created_at)`);

  // dev-request 2026-10-23-admin-ordre-og-henvisningsdashbord, slice S4:
  // profile_link_clicks — the contact_clicks twin for the outgoing links on
  // the Opplevagent (opplevelse / tilbyder / gårdssalg produsent) and
  // Finn-tannlege (klinikk) profile pages: GET /ut/:surface/:id/:kind on the
  // vertical's host and POST /api/track/profile-click
  // (services/profile-link-clicks.ts). A sibling table rather than new
  // contact_clicks columns, so every RFB reader of contact_clicks (owner
  // stats, partner report, S3 admin numbers) keeps counting only RFB.
  // Brand-new table → CREATE IF NOT EXISTS is the whole migration.
  //   platform    : 'opplevelser' | 'gardssalg' | 'tannlege'
  //   entity_type : 'experience' | 'provider' | 'clinic'; entity_id its id in
  //                 the vertical DB (no FK — another database)
  //   provider_id : the provider / clinic that owns the link
  //   kind        : 'booking' | 'website' | 'directory' (redirect) or
  //                 'phone' | 'email' (beacon). Never a URL.
  //   session_id / is_bot : exactly as contact_clicks (hashed-IP session,
  //                 parseUserAgent bot flag) — no new personal data.
  //   is_test     : 1 when the provider is a test provider
  //                 (experience_providers.is_test_provider = 1) at click time.
  db.exec(`
    CREATE TABLE IF NOT EXISTS profile_link_clicks (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      platform    TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id   TEXT NOT NULL,
      provider_id TEXT,
      kind        TEXT NOT NULL,
      session_id  TEXT,
      is_bot      INTEGER NOT NULL DEFAULT 0,
      is_test     INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_profile_link_clicks_platform_created ON profile_link_clicks(platform, created_at)`);

  // A2A dev-request 2026-11-21-rfb-kjop-i-nettbutikken-for-produsenter-med-
  // egen-butikk, skive 3 (spec §5.4): counting «Kjøp i nettbutikken».
  // webshop_link_clicks — one row per click on GET /ut/:agentId/vare/:productId
  // that was sent on to the product page in the producer's own shop
  // (routes/contact-tracking.ts). A sibling of contact_clicks with the same
  // session_id / is_bot / utm_source / ai_source columns, so no reader of
  // contact_clicks (owner stats, partner report, admin) changes its numbers.
  // Never a URL. Robots are stored with is_bot = 1 and are not counted on the
  // owner page (skive 5).
  // webshop_link_shows — one increment per producer per tool answer or page
  // that showed at least one link, per UTC day and surface ('mcp' | 'a2a' |
  // 'api' | 'web'); only countable traffic (search-tracking.ts
  // searchCountable). Brand-new tables → CREATE IF NOT EXISTS is the whole
  // migration; with RFB_WEBSHOP_LINK_ENABLED off nothing writes them (rollback).
  db.exec(`
    CREATE TABLE IF NOT EXISTS webshop_link_clicks (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id    TEXT NOT NULL,
      product_id  TEXT NOT NULL,
      session_id  TEXT,
      is_bot      INTEGER NOT NULL DEFAULT 0,
      utm_source  TEXT,
      ai_source   TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_webshop_link_clicks_agent_created ON webshop_link_clicks(agent_id, created_at)`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS webshop_link_shows (
      agent_id  TEXT NOT NULL,
      day       TEXT NOT NULL,
      surface   TEXT NOT NULL,
      shows     INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (agent_id, day, surface)
    )
  `);

  // dev-request 2026-10-23-admin-ordre-og-henvisningsdashbord, slice S5:
  // admin_order_daily_sums — frozen per-day sums for the admin order /
  // referral dashboard (spec point 9, AC7), written by the nightly job in
  // services/admin-order-daily-sums.ts and read by services/admin-order-stats.ts.
  // One row per plattform ('rfb' | 'gardssalg' | 'opplevelser' | 'tannlege')
  // × metrikk ('<kilde>.<maal>', e.g. 'ordre.antall', plus the per-day
  // marker '<kilde>.rader' with dimensjon '') × dimensjon (JSON of producer /
  // provider id, status, click type, bot / test flag) × dag (UTC
  // 'YYYY-MM-DD'). NO personal data: no name, e-mail, phone, note, session,
  // IP or URL. Rows are only ever INSERT OR IGNORE'd (a day, once written, is
  // frozen). Gårdssalg sums live here too, not in experiences.db, so one
  // table holds the whole history. Brand-new additive table → CREATE IF NOT
  // EXISTS is the whole migration; rollback may leave it in place.
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_order_daily_sums (
      plattform   TEXT NOT NULL,
      metrikk     TEXT NOT NULL,
      dimensjon   TEXT NOT NULL DEFAULT '',
      dag         TEXT NOT NULL,
      verdi       REAL NOT NULL DEFAULT 0,
      computed_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (plattform, metrikk, dimensjon, dag)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_admin_order_daily_sums_dag ON admin_order_daily_sums(plattform, dag)`);

  // B4: where the visitor who clicked came from (utm_source on the landing
  // URL / same-origin Referer). Nullable, additive; metadata-only ALTER.
  try {
    db.exec(`ALTER TABLE contact_clicks ADD COLUMN utm_source TEXT`);
  } catch {
    // Column already exists
  }

  // «Klikk fra AI-svar» slice 4 (dev-request 2026-10-14-klikk-fra-ai-svar-per-
  // profil): the AI the clicker's landing came from, classified server-side
  // (classifyAiClickSource: chatgpt|claude|perplexity|gemini|copilot|other),
  // NULL = no AI attribution. Nullable, additive; metadata-only ALTER, no backfill.
  try {
    db.exec(`ALTER TABLE contact_clicks ADD COLUMN ai_source TEXT`);
  } catch {
    // Column already exists
  }

  // B4: UTM-preserving rollup destination. page_view_daily's PRIMARY KEY is
  // left untouched (changing it would alter existing aggregates' grain), so
  // utm lives in its own small additive table, written by
  // retention-service.ts in the same transaction as page_view_daily, before
  // the raw rows are deleted. Only rows with at least one utm_* value are
  // rolled up here; NULL parts are stored as '' so the PK dedupes them.
  db.exec(`
    CREATE TABLE IF NOT EXISTS page_view_utm_daily (
      day          TEXT NOT NULL,
      utm_source   TEXT NOT NULL DEFAULT '',
      utm_medium   TEXT NOT NULL DEFAULT '',
      utm_campaign TEXT NOT NULL DEFAULT '',
      bot_type     TEXT NOT NULL DEFAULT 'human',
      vertical_id  TEXT NOT NULL DEFAULT 'rfb',
      view_count   INTEGER NOT NULL DEFAULT 0,
      session_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, utm_source, utm_medium, utm_campaign, bot_type, vertical_id)
    )
  `);

  // ai-sok B5: per-AI-agent rollup (search indexer vs user fetch vs training
  // crawler survive the nightly prune). page_view_daily's coarse bot_type
  // ('chatgpt' = GPTBot + ChatGPT-User + OAI-SearchBot) is left untouched, so
  // every existing reader keeps its numbers. One row per day x registry token
  // x vertical; vendor/purpose are looked up from AI_AGENT_REGISTRY when read.
  // Written by retention-service.ts in the same transaction as page_view_daily.
  db.exec(`
    CREATE TABLE IF NOT EXISTS page_view_ai_agent_daily (
      day           TEXT NOT NULL,
      agent         TEXT NOT NULL,
      vertical_id   TEXT NOT NULL DEFAULT 'rfb',
      view_count    INTEGER NOT NULL DEFAULT 0,
      session_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, agent, vertical_id)
    )
  `);

  // dev-request 2026-12-24-sidevisninger-raadata-30-dager: crawler and bot page
  // views are raw for 30 days; these two hold days 31-60 as daily sums
  // (services/bot-view-retention.ts). Emptied per day by the full prune.
  // session_id: salted IP hash + the bot's user agent, as in the raw row.
  // multi = 1: the client was on several sites that day, and has an 'all' row too.
  db.exec(`
    CREATE TABLE IF NOT EXISTS page_view_bot_client_daily (
      day         TEXT NOT NULL,
      vertical_id TEXT NOT NULL,
      session_id  TEXT NOT NULL,
      multi       INTEGER NOT NULL DEFAULT 0,
      views       INTEGER NOT NULL,
      visits      INTEGER NOT NULL,
      first_at    TEXT NOT NULL,
      last_at     TEXT NOT NULL,
      PRIMARY KEY (day, vertical_id, session_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS page_view_bot_page_daily (
      day         TEXT NOT NULL,
      vertical_id TEXT NOT NULL,
      path        TEXT NOT NULL,
      grp         TEXT NOT NULL,
      views       INTEGER NOT NULL,
      PRIMARY KEY (day, vertical_id, path, grp)
    ) WITHOUT ROWID;
  `);

  // ─── Measure 2 of dev-request 2026-07-03-places-api-cost-reduction ──────
  // (SKU field-splitting, RFB google-rating-batch): Places API (New) Text
  // Search bills the whole call at Enterprise-tier pricing (1k free calls/mo)
  // the moment ANY Enterprise-tier field (rating, userRatingCount, websiteUri,
  // internationalPhoneNumber) is in the FieldMask — even if most of the mask
  // is Essentials/Pro tier. `google_rating`/`google_review_count` already
  // exist and cover the common case (agent has been rated before), but an
  // agent that was searched and got a genuine "no match"/"no rating" result
  // has no rating column to key off — without a separate marker it would be
  // re-sent with the full Enterprise mask on every single recurring run
  // forever. `google_enterprise_fetched_at` records "we already spent one
  // Enterprise-tier Places Text Search call on this agent" independent of
  // whether that call found a rating, so routes/marketplace.ts can drop
  // straight to an Essentials/Pro-only mask for repeat runs either way.
  // Additive, nullable, idempotent — same defensive try/catch ALTER idiom as
  // the org_nr/debio_verified/brreg_* migrations above.
  try {
    db.exec(`ALTER TABLE agent_knowledge ADD COLUMN google_enterprise_fetched_at TEXT`);
  } catch { /* already exists — expected on subsequent boots */ }

  // ─── dev-request 2026-07-03-places-api-cost-reduction, measure 2 (cont.) ─
  // Call-usage log for the Google Places API, so the daily brief can flag
  // when the Enterprise-SKU free-tier cap (1,000 calls/month) is at risk.
  // Complements the per-run counters above (data.enterprise_calls etc. on
  // the response) with a durable cross-run log for monthly aggregation.
  // Written by services/places-usage-tracker.ts. Observability only — a
  // logging failure there is caught and never blocks/alters enrichment.
  db.exec(`
    CREATE TABLE IF NOT EXISTS places_api_call_log (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      vertical   TEXT NOT NULL,
      endpoint   TEXT NOT NULL,
      sku        TEXT NOT NULL,
      called_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_places_api_call_log_called_at ON places_api_call_log(called_at)`);

  // ─── Mapbox Directions monthly allowance (services/mapbox-budget.ts) ───
  // Daniel, 2026-07-26: «jeg fant ingen måte å sette pristak under billing.»
  // There is none — Mapbox offers usage alerts, not a ceiling. This counter IS
  // the ceiling, which is why it lives in the database rather than in memory:
  // an in-memory counter resets on every deploy, and we deploy several times a
  // day. Declared HERE rather than lazily in the service (review note N3) so
  // the table exists from first boot and schema tooling can see it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS mapbox_monthly_usage (
      month TEXT PRIMARY KEY,
      calls INTEGER NOT NULL DEFAULT 0
    )
  `);

  // ─── dev-request 2026-07-06-rfb-fjern-debio-norsk-gardsmat ─────────────
  // Daniel-confirmed: no public surface (homepage "Marked-nettverk",
  // /api/marketplace/umbrellas, MCP lokal_list_umbrellas, search, sitemap)
  // should show the Debio or Norsk Gardsmat umbrella networks anymore.
  //
  // All of those surfaces already gate on the pre-existing `agents.is_active`
  // flag (see routes/marketplace.ts GET /umbrellas, routes/mcp.ts
  // lokal_list_umbrellas, routes/seo.ts homepage umbrella section, and
  // marketplaceRegistry.getAgentBySlugIncludingUmbrellas used by
  // GET /produsent/:slug) — there is no separate `umbrellas` table and no
  // new column is needed, we just need to flip/remove these two specific
  // agents rows:
  //
  //   - Debio (id 2a10c855-00c5-4ba3-a34e-315e930f95a5, slug 'debio'):
  //     soft-deactivate (is_active=0). Reversible — an admin can flip it
  //     back to 1 later to restore. The row itself, its debio_verified /
  //     debio_finnoko_id data, and any agent_affiliations rows are left
  //     intact so a future reactivation doesn't lose history. See also the
  //     guard added to routes/admin-affiliations.ts (PR-58 auto-tag
  //     endpoint) and services/debio-cross-check.ts (C.1-A cross-check)
  //     that now no-op while the target umbrella is inactive, so nothing
  //     re-links/revives Debio affiliations while it's deactivated.
  //   - Norsk Gardsmat (id 39749db1-54af-4865-bb01-e87a23ae55a1, slug
  //     'norsk-gardsmat'): hard-delete. Research confirmed member_count=0
  //     (no producer affiliations) and the organization no longer exists,
  //     so there is nothing to preserve. agent_affiliations rows
  //     referencing it as umbrella_id cascade-delete via the existing
  //     `FOREIGN KEY (umbrella_id) REFERENCES agents(id) ON DELETE CASCADE`
  //     (foreign_keys=ON is set in getDb() above). Defensively also NULL
  //     out any stray agents.parent_umbrella_id pointing at it first —
  //     that column carries no FK constraint so it would not otherwise be
  //     cleaned up (should be a no-op given the confirmed member_count=0).
  //
  // One-time guarded migration — same `migrations` table idiom as
  // backfill_agents_org_nr_from_tags_v1 above — so this does NOT re-apply
  // on every boot. That matters for reversibility: if an admin later flips
  // Debio's is_active back to 1, this migration must not re-deactivate it
  // on the next restart. Purely additive/data-only: no destructive schema
  // change, and a no-op on any DB where these two ids don't exist (e.g.
  // fresh test databases).
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))`);
    const alreadyRan = db.prepare(
      "SELECT 1 FROM migrations WHERE name = 'deactivate_debio_delete_norsk_gardsmat_v1'"
    ).get();
    if (!alreadyRan) {
      const DEBIO_ID = "2a10c855-00c5-4ba3-a34e-315e930f95a5";
      const NORSK_GARDSMAT_ID = "39749db1-54af-4865-bb01-e87a23ae55a1";

      const debioResult = db.prepare(
        "UPDATE agents SET is_active = 0 WHERE id = ?"
      ).run(DEBIO_ID);

      db.prepare(
        "UPDATE agents SET parent_umbrella_id = NULL WHERE parent_umbrella_id = ?"
      ).run(NORSK_GARDSMAT_ID);
      const gardsmatResult = db.prepare(
        "DELETE FROM agents WHERE id = ?"
      ).run(NORSK_GARDSMAT_ID);

      db.prepare("INSERT INTO migrations (name) VALUES ('deactivate_debio_delete_norsk_gardsmat_v1')").run();
      console.log(
        `\u{1F9F9} Migration deactivate_debio_delete_norsk_gardsmat_v1: ` +
        `debio deactivated=${debioResult.changes}, norsk_gardsmat deleted=${gardsmatResult.changes}`
      );
    }
  } catch (err) {
    console.error("Migration deactivate_debio_delete_norsk_gardsmat_v1 failed:", err);
  }

  // ─── A2A dev-request 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter ──
  // The positions searches left in the log, the conversations and the tasks
  // are cleared, once, and the address hashes from before the salt
  // (services/stored-positions.ts). Nothing else in the rows changes. A
  // failure is logged and tried again at the next start.
  try {
    if (!db.prepare("SELECT 1 FROM migrations WHERE name = 'clear_stored_search_positions_v1'").get()) {
      const { clearStoredPositions } = require("../services/stored-positions") as typeof import("../services/stored-positions");
      const changed = clearStoredPositions(db);
      db.prepare("INSERT INTO migrations (name) VALUES ('clear_stored_search_positions_v1')").run();
      if (Object.values(changed).some(Boolean)) console.log(`Migration clear_stored_search_positions_v1: rows changed ${JSON.stringify(changed)}`);
    }
  } catch (err) {
    console.error("Migration clear_stored_search_positions_v1 failed:", err);
  }

  // ─── dev-request 2026-07-06-rfb-salgskanal-kategorier (datamodel slice) ──
  // "Salgskanal" (sales-channel) grouping: browsable-by-how-you-buy, distinct
  // from product categories (vegetables/fruit/...) and umbrella orgs
  // (Hanen/Debio/Bondens marked). Five categories in v1 (Daniel-confirmed
  // live 2026-07-06): Selvplukk, Hjemlevering, Gårdsbutikk, Gårdskafé/
  // servering, REKO-ring. Membership is 100% auto-derived by
  // services/salgskanal-matcher.ts (keyword/regex heuristics over
  // name/description/tags/skills) — NO manual curation by default, but
  // `source='manual'` rows are preserved across matcher re-runs (see
  // runSalgskanalSweep()) so an admin override always survives.
  //
  // Additive only: two brand-new tables, no changes to existing tables'
  // existing columns. This is the datamodel + auto-matcher slice only
  // (work item 1-2 of the dev-request's Spec); the public landing pages
  // (work item 3), homepage discoverability (work item 4), and the
  // AI-discovery/MCP surface (work item 5) are explicitly OUT of scope
  // for this slice and deferred to a follow-up.
  //
  // salgskanal_categories: static lookup of the (currently 5) category
  // definitions. A real table (not a hard-coded enum) so a future slice
  // can add a 6th category without another migration. sort_order seeds
  // roughly by measured cohort size (largest first) per the dev-request's
  // own risk note ("Hjemlevering er tynn i dag — siden må ikke se død ut,
  // sorter kategoriene etter størrelse") — the future landing-page slice
  // can rely on it directly.
  db.exec(`
    CREATE TABLE IF NOT EXISTS salgskanal_categories (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0
    )
  `);
  {
    const seedCategory = db.prepare(`
      INSERT INTO salgskanal_categories (slug, name, description, sort_order)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(slug) DO NOTHING
    `);
    const SEED_CATEGORIES: Array<[string, string, string, number]> = [
      ["gardsbutikk", "Gårdsbutikk", "Produsenter med egen gårdsbutikk eller gårdsutsalg.", 0],
      ["gardskafe-servering", "Gårdskafé/servering", "Produsenter med egen kafé eller servering på gården.", 1],
      ["reko-ring", "REKO-ring", "Produsenter som selger via en REKO-ring.", 2],
      ["selvplukk", "Selvplukk", "Produsenter som tilbyr selvplukk av bær, frukt, grønnsaker m.m.", 3],
      ["hjemlevering", "Hjemlevering", "Produsenter som tilbyr hjemlevering/utkjøring av varer.", 4],
    ];
    for (const row of SEED_CATEGORIES) seedCategory.run(...row);
  }

  // agent_salgskanal: producer↔category join. UNIQUE(agent_id, category_slug)
  // keeps the matcher's upserts idempotent on re-runs. `source` mirrors the
  // agent_affiliations 'inferred' vs human-curated distinction (PR-58/PR-46
  // pattern above): 'auto' rows are freely refreshed/removed by the matcher
  // sweep; 'manual' rows are an admin override and the sweep must never
  // touch them (neither refresh nor delete) — see runSalgskanalSweep().
  // matched_keywords + evidence_snippet exist for the dev-request's
  // precision-audit acceptance criterion ("verifier tar 30 tilfeldige
  // koblinger ... finner belegg i profilen for >= 95%").
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_salgskanal (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      category_slug TEXT NOT NULL REFERENCES salgskanal_categories(slug) ON DELETE CASCADE,
      source TEXT NOT NULL DEFAULT 'auto' CHECK(source IN ('auto','manual')),
      matched_keywords TEXT,
      evidence_snippet TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(agent_id, category_slug)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_salgskanal_category ON agent_salgskanal(category_slug)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_salgskanal_agent ON agent_salgskanal(agent_id)`);

  // ─── dev-request 2026-07-13-agent-identity-usage-ledger, slice 1 ─────────
  // (L4, Daniel-authorized 2026-07-20 — daniel-responses/2026-07-20-go-usage-
  // ledger-og-supply-graph.md): voluntary, free, self-service API keys for
  // AI-agent CONSUMERS of the platform (MCP/A2A/REST), plus an aggregate
  // per-key usage ledger. This is NOT a paywall and NOT the producer-side
  // `agents.api_key` field (unrelated, untouched) — anonymous access is
  // unaffected; a key only grants a higher rate-limit tier and gets the
  // caller a usage record. See src/middleware/consumer-identity.ts for the
  // middleware that reads/writes these tables and src/routes/consumer-keys.ts
  // for the self-service issuance/revoke/erase endpoints.
  //
  // consumer_api_keys:
  //   key_hash      : sha256 of the plaintext key — the plaintext itself is
  //                   NEVER stored anywhere, only returned once at issuance
  //                   (see POST /api/keys). UNIQUE + NOT NULL, same
  //                   inline-UNIQUE + belt-and-suspenders explicit index
  //                   convention as magic_links.token above.
  //   label         : consumer-chosen free-text name, optional.
  //   contact_email : optional (data-minimization — the confirm-understanding
  //                   risk note for this dev-request calls out "e-post
  //                   valgfritt? minst mulig"), nullable.
  //   rate_tier     : which rate-limit tier this key gets (see
  //                   middleware/security.ts keyedMax()). Only 'keyed' exists
  //                   in slice 1; the column is TEXT (not a CHECK-enum) so a
  //                   future paid tier can be added without a migration.
  //   revoked_at    : holder-initiated revoke (POST /api/keys/revoke) — key
  //                   immediately stops being recognized, but ledger history
  //                   for it is preserved (revoke ≠ erase).
  //   deleted_at    : GDPR right-to-erasure marker (POST /api/keys/erase).
  //                   We soft-delete (null out label/contact_email + stamp
  //                   this column) rather than hard-delete the row, because
  //                   consumer_usage_ledger.key_id FKs into this table's id
  //                   and the ledger's aggregate counts (endpoint/day/count —
  //                   no call content) stop being personal data once the PII
  //                   columns are cleared, so hard-deleting would only
  //                   destroy Daniel's own aggregate usage history for zero
  //                   privacy benefit. This mirrors the soft-delete half of
  //                   the codebase's existing GDPR pattern (Debio
  //                   deactivation above) rather than the hard-delete half
  //                   (Norsk Gardsmat above), which applies to removing a
  //                   producer with nothing worth preserving — not to a row
  //                   anchoring aggregate history. See routes/consumer-keys.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS consumer_api_keys (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      key_hash      TEXT UNIQUE NOT NULL,
      label         TEXT,
      contact_email TEXT,
      rate_tier     TEXT NOT NULL DEFAULT 'keyed',
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at    TEXT,
      deleted_at    TEXT
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_consumer_api_keys_key_hash ON consumer_api_keys(key_hash)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_consumer_api_keys_revoked ON consumer_api_keys(revoked_at)`);

  // consumer_usage_ledger: aggregate counts ONLY — never one row per call and
  // never call arguments/content (GDPR/data-minimization risk called out in
  // the dev-request's confirm-understanding section). UNIQUE(key_id,
  // endpoint_or_tool, day) means a call is an upsert-increment of the
  // existing row (see recordUsage() in middleware/consumer-identity.ts), not
  // an insert-per-call.
  //   key_id           : FK to consumer_api_keys.id. ON DELETE CASCADE is
  //                      defensive only — the erasure path never hard-deletes
  //                      the parent row (see above), so this should not
  //                      normally fire.
  //   endpoint_or_tool : which MCP tool / A2A method / REST route was called
  //                      (e.g. "lokal_search", "message/send",
  //                      "GET /api/marketplace/discover") — never the call's
  //                      arguments or response content.
  //   day              : YYYY-MM-DD (UTC), so "topp konsumenter siste 7/30
  //                      dager" (slice 2, admin reporting — NOT built in this
  //                      slice) can aggregate by date range cheaply.
  db.exec(`
    CREATE TABLE IF NOT EXISTS consumer_usage_ledger (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      key_id           INTEGER NOT NULL REFERENCES consumer_api_keys(id) ON DELETE CASCADE,
      endpoint_or_tool TEXT NOT NULL,
      day              TEXT NOT NULL,
      call_count       INTEGER NOT NULL DEFAULT 0,
      UNIQUE(key_id, endpoint_or_tool, day)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_consumer_usage_ledger_key_id ON consumer_usage_ledger(key_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_consumer_usage_ledger_day ON consumer_usage_ledger(day)`);

  // ─── dev-request 2026-07-25-reisesok-korridor-discovery-og-naerhetssok,
  // Fase 1a: coordinate provenance for `agents` ────────────────────────────
  //
  // Measured live 2026-07-25: 948 of 1 499 active producers (63.2 %) have
  // lat/lng, 551 (36.8 %) have NONE and are therefore invisible to every
  // geo-filtered search. The coordinates that DO exist are seed-time
  // hardcoded (src/_seeds/seed-expansion-v2.ts:55,73) and frequently a city
  // centroid rather than the farm — but nothing in the schema recorded that,
  // so search happily rendered "2,4 km unna" off a centroid. There was also
  // no geocoding worker for `agents` at all (dental and experiences both have
  // one). agents-geocode-worker.ts is that worker; these columns are its
  // state.
  //
  //   geo_precision        : 'address' | 'postal' | 'city' | 'kommune' | NULL.
  //                          Vocabulary + ranking + the honesty rule live in
  //                          services/geo-precision.ts. NULL means "unknown
  //                          provenance" — every pre-existing row — and is
  //                          deliberately NOT backfilled to 'city': that would
  //                          silently strip the distance figure from 948
  //                          producers on deploy on a guess. The worker
  //                          resolves rows out of NULL into an honest tier.
  //   geocode_source       : which service produced the current position
  //                          ('kartverket_adresse' | 'kartverket_stedsnavn' |
  //                          'kommuneinfo' | …). Mirrors dental_agents.
  //                          geocode_source / experience_providers.
  //                          geocode_source.
  //   geocode_outcome      : last attempt's result — 'high' | 'medium' | 'low'
  //                          (the adresse-API retry ladder's confidence tiers,
  //                          same vocabulary as dental_agents.
  //                          geocode_confidence), 'city_centroid',
  //                          'name_suffix_centroid' (Tier C — the place suffix
  //                          in the producer's own name, «Straumbotn Gård —
  //                          Rana»; centroid-tier like 'city_centroid', so it
  //                          never licenses a km figure), 'no_match',
  //                          'skipped_no_upgrade', or 'error'.
  //   geocode_attempted_at : ISO-8601 stamp written on EVERY attempt whatever
  //                          the outcome. This is the ROTATION key — same
  //                          lesson as agent_knowledge.last_enrichment_
  //                          attempt_at above (dev-request 2026-07-19): a
  //                          selector that orders by a column the failure
  //                          paths never write re-picks the identical batch
  //                          forever. Ordering is "never attempted first,
  //                          then oldest attempt", so the worker walks the
  //                          whole universe before repeating.
  //
  //   geocode_prev_lat     : the lat/lng the row held immediately BEFORE this
  //   geocode_prev_lng       worker last overwrote it, written in the same
  //                          UPDATE (review follow-up 10). Tier A replaces
  //                          seed coordinates in place, so without this the
  //                          dev-request's "Fase 1: kan stoppes" rollback was
  //                          incomplete — stopping the worker restores
  //                          nothing, and the pre-existing (possibly correct,
  //                          hand-placed) coordinate is gone. With it, a full
  //                          revert is one statement:
  //                            UPDATE agents
  //                               SET lat = geocode_prev_lat,
  //                                   lng = geocode_prev_lng,
  //                                   geo_precision = NULL,
  //                                   geocode_source = NULL,
  //                                   geocode_outcome = NULL
  //                             WHERE geocode_prev_lat IS NOT NULL;
  //                          Only ONE generation deep on purpose: this is a
  //                          rollback latch for the backfill, not a history
  //                          table. NULL prev means "this row had no
  //                          coordinates before" — reverting it sets lat/lng
  //                          back to NULL, which is correct.
  //
  // Additive + idempotent ALTERs, same defensive try/catch idiom as every
  // migration above.
  //   geocode_attempts     : consecutive attempts that produced NO progress
  //                          (no coordinate written). Reset to 0 the moment a
  //                          position IS written, and by the postal-code
  //                          backfill worker when it gives a row the postnummer
  //                          that was blocking it.
  //
  //                          Added by the throughput follow-up (Daniel,
  //                          2026-07-25: «veldig mange fortsatt står med ukjent
  //                          opphav»). Two changes made it necessary. The
  //                          cadence went from hourly to backlog-driven 60 s, so
  //                          a full rotation of ~1 600 producers now takes ~20
  //                          minutes instead of ~32 hours; and Tier C made ~250
  //                          previously-unselectable rows selectable. Together
  //                          that turns "a row Kartverket will never resolve" —
  //                          which used to be re-tried about twice a day — into
  //                          one re-tried ~70 times a day, forever, against a
  //                          free unauthenticated API. Past
  //                          AGENTS_GEOCODE_MAX_ATTEMPTS the row is PARKED: no
  //                          longer selected, and reported in the queue status
  //                          under its own honest heading rather than sitting in
  //                          "unknown, might be fixable" for ever. Parking is a
  //                          statement about our evidence, never about the
  //                          producer — it writes no coordinate and changes no
  //                          rendering.
  for (const stmt of [
    `ALTER TABLE agents ADD COLUMN geo_precision TEXT`,
    `ALTER TABLE agents ADD COLUMN geocode_source TEXT`,
    `ALTER TABLE agents ADD COLUMN geocode_outcome TEXT`,
    `ALTER TABLE agents ADD COLUMN geocode_attempted_at TEXT`,
    `ALTER TABLE agents ADD COLUMN geocode_prev_lat REAL`,
    `ALTER TABLE agents ADD COLUMN geocode_prev_lng REAL`,
    `ALTER TABLE agents ADD COLUMN geocode_attempts INTEGER NOT NULL DEFAULT 0`,
    //   geo_place_label  : the place a CENTROID-tier position represents, as
    //                      Kartverket named it («Rana», «Gjerdrum», «Flåm»).
    //
    //                      NOT decoration. geo-precision.formatRfbDistanceLabel
    //                      renders a centroid row as «i {city}-området» and
    //                      falls back to the bare, useless «omtrentlig
    //                      posisjon» when city is NULL — and Tier C's entire
    //                      cohort is DEFINED by having no city. Without this
    //                      column ~250 producers become visible in proximity
    //                      search with no indication of WHERE they are, which
    //                      is most of the point of placing them at all.
    //
    //                      Deliberately NOT written into agents.city: that is a
    //                      curated, owner-editable field which also feeds the
    //                      "byer" stat counters AND geocoding-service's
    //                      lookupInDatabase() tier — so writing worker-derived
    //                      values there would feed one worker's guesses back
    //                      into the lookup other rows get resolved with.
    //                      Address-precision rows leave it NULL: they carry a
    //                      real km figure and need no approximate label.
    `ALTER TABLE agents ADD COLUMN geo_place_label TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  try {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_agents_geocode_attempted_at
         ON agents(geocode_attempted_at)`
    );
  } catch { /* index already created */ }

  // ─── dev-request 2026-07-25-reisesok-korridor-discovery-og-naerhetssok,
  // Fase 1a follow-up: postal-code backfill state on agent_knowledge ────────
  //
  // Daniel, in-session 2026-07-25: «Kan du lage en fiks for å finne postnummer
  // på de som mangler kun dette?»
  //
  // Measured census (n = 250 of 1 523 active producers, uniform random):
  // 68.8 % have street + postnummer (Tier-A eligible for the Fase-1a geocode
  // worker), 21.2 % have neither, and 13.2 % have a real street address but NO
  // postnummer — blocked from address precision by a missing four-digit number
  // and nothing else. services/agents-postal-backfill.ts resolves that number
  // from Kartverket; these columns are its state.
  //
  //   postal_code_source           : how the CURRENT postal_code was obtained.
  //                                  NULL = as it always was (scraped /
  //                                  enriched / owner-entered — provenance
  //                                  unrecorded, and deliberately NOT guessed
  //                                  at retroactively).
  //                                  'kartverket_adresse_inline' = a 4-digit
  //                                  number already present in the free-text
  //                                  address, CONFIRMED against Kartverket
  //                                  adresser/v1/sok before being promoted
  //                                  into the column.
  //                                  'kartverket_adresse_sok' = derived from
  //                                  street + place, with the hit's own
  //                                  poststed/kommunenavn corroborating that
  //                                  place. 'kartverket_adresse_unik' = the
  //                                  street + house number identifies exactly
  //                                  ONE address in all of Norway, so no place
  //                                  token was needed. This column is what lets
  //                                  a later reader tell a scraped postnummer
  //                                  from a Kartverket-derived one.
  //   postal_code_prev             : whatever stood in postal_code immediately
  //                                  before the backfill worker wrote, set in
  //                                  the SAME statement. Mirrors
  //                                  agents.geocode_prev_lat/lng above: one
  //                                  generation deep, a rollback latch and not
  //                                  a history table. Full revert is one
  //                                  statement:
  //                                    UPDATE agent_knowledge
  //                                       SET postal_code = postal_code_prev,
  //                                           postal_code_source = NULL,
  //                                           postal_backfill_outcome = NULL
  //                                     WHERE postal_code_source LIKE 'kartverket%';
  //                                  (The worker only ever writes into an EMPTY
  //                                  postal_code — that guard is in the UPDATE's
  //                                  own WHERE clause, not just the selector —
  //                                  so prev is normally NULL and the revert
  //                                  restores the empty state.)
  //   postal_backfill_outcome      : last attempt's verdict —
  //                                  'inline_confirmed' | 'lookup_resolved' |
  //                                  'ambiguous' | 'uncorroborated' |
  //                                  'no_match' | 'unusable_input' | 'error'.
  //                                  'uncorroborated' means a unique hit DID
  //                                  exist but sat in a place the record never
  //                                  names — the near-miss class a looser
  //                                  matcher would have written, kept out of
  //                                  'no_match' so ops can actually see it.
  //   postal_backfill_attempted_at : ISO-8601 stamp written on EVERY attempt
  //                                  whatever the outcome, including the error
  //                                  path. This is the ROTATION key and the
  //                                  selector orders by it. Fase 1a took two
  //                                  separate review blockers for workers whose
  //                                  failure paths did not stamp and therefore
  //                                  re-picked the identical head of the queue
  //                                  forever; that is why this column exists
  //                                  before the worker that uses it.
  //
  // Additive + idempotent ALTERs, same defensive try/catch idiom as above.
  for (const stmt of [
    `ALTER TABLE agent_knowledge ADD COLUMN postal_code_source TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN postal_code_prev TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN postal_backfill_outcome TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN postal_backfill_attempted_at TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  try {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_agent_knowledge_postal_backfill_attempted_at
         ON agent_knowledge(postal_backfill_attempted_at)`
    );
  } catch { /* index already created */ }

  // ─── dev-request 2026-07-13-billing-skjelett-moerkt ─────────────────────
  // (L4, Daniel-authorized 2026-07-20 — daniel-responses/2026-07-20-go-
  // billing-skjelett-moerkt.md): a DARK skeleton for a test-mode Stripe
  // subscription flow ("Produsent-Premium", 199/499 kr/mnd placeholders),
  // entirely behind BILLING_ENABLED (default OFF — see mountBillingRoutes()
  // in src/routes/admin-billing.ts and the flag block in src/index.ts).
  // These three tables are purely additive/new — no ALTER of any existing
  // table, same idiom as contact_clicks/consumer_api_keys above (a plain
  // CREATE TABLE IF NOT EXISTS is itself the safe migration for a table that
  // never existed before).
  //
  // billing_subscriptions: one row per subscription attempt/lifecycle.
  //   agent_id                : which producer this subscription belongs to.
  //                             No FK — same convention as contact_clicks/
  //                             analytics_agent_views (history survives an
  //                             agent later being deleted).
  //   plan                    : 'produsent_premium_199' | '..._499' — see
  //                             BILLING_PLANS in services/billing-service.ts.
  //   status                  : our narrower status vocabulary (mapped from
  //                             Stripe's own by mapStripeStatus()) —
  //                             'incomplete' | 'active' | 'past_due' |
  //                             'canceled'. 'active' is the only status that
  //                             grants the demo entitlements below.
  //   stripe_customer_id / stripe_subscription_id : Stripe's own ids. NEVER
  //                             a secret key — these are opaque object ids,
  //                             safe to store.
  //   current_period_end      : ISO-8601, from the Stripe subscription
  //                             item's current_period_end (API 2025+ moved
  //                             this field to item-level — see
  //                             periodEndFromStripeSub() in
  //                             services/billing-service.ts).
  db.exec(`
    CREATE TABLE IF NOT EXISTS billing_subscriptions (
      id                      TEXT PRIMARY KEY,
      agent_id                TEXT NOT NULL,
      plan                    TEXT NOT NULL CHECK(plan IN ('produsent_premium_199','produsent_premium_499')),
      status                  TEXT NOT NULL DEFAULT 'incomplete' CHECK(status IN ('incomplete','active','past_due','canceled')),
      stripe_customer_id      TEXT,
      stripe_subscription_id  TEXT,
      current_period_end      TEXT,
      created_at              TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_agent_id ON billing_subscriptions(agent_id)`);
  try {
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_subscriptions_stripe_subscription_id
         ON billing_subscriptions(stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL`
    );
  } catch { /* partial unique index unsupported on this sqlite build — non-fatal, lookups still work */ }

  // billing_entitlements: the entitlement-check MECHANISM (acceptance
  // criterion 2). (agent_id, feature_key) -> granted. Wired ONLY to the two
  // demo/stub feature keys in DEMO_ENTITLEMENT_FEATURES
  // (services/billing-service.ts) — deliberately NOT wired to any of today's
  // real dashboard functions. Upserted by syncEntitlementsForStatus() on
  // every subscription create/upgrade/cancel/webhook-driven status change.
  db.exec(`
    CREATE TABLE IF NOT EXISTS billing_entitlements (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id    TEXT NOT NULL,
      feature_key TEXT NOT NULL,
      granted     INTEGER NOT NULL DEFAULT 0,
      source      TEXT NOT NULL DEFAULT 'subscription',
      updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(agent_id, feature_key)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_billing_entitlements_agent_id ON billing_entitlements(agent_id)`);

  // billing_webhook_events: webhook-idempotency ledger. stripe_event_id is
  // the PRIMARY KEY so a duplicate webhook delivery is a no-op (INSERT
  // fails), not a double-apply — see handleBillingWebhook() in
  // services/billing-service.ts, which also pre-checks this table so it can
  // report `duplicate: true` distinctly rather than relying solely on the
  // caught constraint violation.
  db.exec(`
    CREATE TABLE IF NOT EXISTS billing_webhook_events (
      stripe_event_id TEXT PRIMARY KEY,
      type            TEXT NOT NULL,
      received_at     TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ─── A2A dev-request 2026-10-09-rfb-forhandsbetaling-stripe-connect ─────
  // (L4, Daniel-authorized 2026-10-09), skive 1: prepayment for orders via
  // Stripe Connect direct charges on the PRODUCER's own Stripe account. All
  // four tables are new (plain CREATE TABLE IF NOT EXISTS is the migration)
  // and nothing reads them unless PAYMENTS_ENABLED=1. Kept separate from the
  // billing_* subscription tables above on purpose.
  //
  // payment_accounts: a producer's Stripe account per mode. A test-mode
  //   account id does not exist in live mode, so rows are per (agent_id,
  //   livemode) instead of two columns on `agents`: going live means a fresh
  //   live onboarding, never a stale test id.
  //   charges_enabled / payouts_enabled / details_submitted / business_type /
  //   disabled_reason / requirements_due / pending_verification are copied
  //   ONLY from Stripe's own Account object, re-fetched from Stripe when an
  //   account.updated webhook arrives — never from a client claim or the
  //   return URL. charges_enabled=1 is what lets a producer take prepayment.
  //   deauthorized_at: the producer disconnected us (or the account is not
  //   reachable with the configured key). Sticky — no later snapshot clears
  //   it; the producer onboards a NEW account instead, which is why the
  //   one-account-per-mode rule is a partial unique index over the rows that
  //   are not deauthorized, not a table constraint.
  //   last_event_created: Stripe event.created of the last snapshot applied —
  //   an older, late or retried event never overwrites a newer state.
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_accounts (
      id                    TEXT PRIMARY KEY,
      agent_id              TEXT NOT NULL,
      livemode              INTEGER NOT NULL DEFAULT 0 CHECK(livemode IN (0,1)),
      stripe_account_id     TEXT NOT NULL UNIQUE,
      charges_enabled       INTEGER NOT NULL DEFAULT 0,
      payouts_enabled       INTEGER NOT NULL DEFAULT 0,
      details_submitted     INTEGER NOT NULL DEFAULT 0,
      business_type         TEXT,
      disabled_reason       TEXT,
      requirements_due      INTEGER NOT NULL DEFAULT 0,
      pending_verification  INTEGER NOT NULL DEFAULT 0,
      charges_enabled_at    TEXT,
      deauthorized_at       TEXT,
      last_event_created    INTEGER,
      created_at            TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // A database that got the very first draft of this table (local test DBs
  // from before the review fixes — prod never had it) lacks these columns;
  // add them before the index below refers to deauthorized_at.
  for (const stmt of [
    `ALTER TABLE payment_accounts ADD COLUMN requirements_due INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE payment_accounts ADD COLUMN pending_verification INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE payment_accounts ADD COLUMN deauthorized_at TEXT`,
    `ALTER TABLE payment_accounts ADD COLUMN last_event_created INTEGER`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_accounts_one_active
      ON payment_accounts(agent_id, livemode) WHERE deauthorized_at IS NULL
  `);

  // payments: one row per prepaid order (written from skive 2). Amounts are
  //   integer øre. Stripe is the source of truth for `status` (webhooks),
  //   never the buyer's or agent's claim. refunded_ore tracks partial
  //   refunds; status 'refunded' means fully refunded.
  db.exec(`
    CREATE TABLE IF NOT EXISTS payments (
      id                   TEXT PRIMARY KEY,
      order_id             TEXT NOT NULL UNIQUE,
      agent_id             TEXT NOT NULL,
      stripe_account_id    TEXT NOT NULL,
      livemode             INTEGER NOT NULL DEFAULT 0 CHECK(livemode IN (0,1)),
      amount_ore           INTEGER NOT NULL CHECK(amount_ore > 0),
      currency             TEXT NOT NULL DEFAULT 'nok',
      application_fee_ore  INTEGER NOT NULL DEFAULT 0,
      stripe_fee_ore       INTEGER,
      refunded_ore         INTEGER NOT NULL DEFAULT 0,
      status               TEXT NOT NULL DEFAULT 'requires_payment'
                           CHECK(status IN ('requires_payment','authorized','captured','canceled','refunded','failed','expired')),
      checkout_session_id  TEXT UNIQUE,
      checkout_url         TEXT,
      checkout_expires_at  TEXT,
      payment_intent_id    TEXT UNIQUE,
      capture_deadline_at  TEXT,
      authorized_at        TEXT,
      captured_at          TEXT,
      canceled_at          TEXT,
      failure_reason       TEXT,
      created_at           TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_payments_agent_id ON payments(agent_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status)`);

  // orders.payment_mode (skive 2): 'prepay' when submit created a Stripe
  //   payment link for this order (the producer is notified only once the
  //   payment is authorized), 'at_pickup' when the order fell back to paying
  //   at pickup (no link, the link failed, or it expired unpaid). NULL on
  //   every order created before skive 2 and whenever payments are off —
  //   which also means pay at pickup.
  try { db.exec(`ALTER TABLE orders ADD COLUMN payment_mode TEXT`); } catch { /* already exists — expected */ }

  // F4 (dev-request 2026-10-21-rfb-bestillinger-klar-for-forste-ekte-handel):
  // follow-up bookkeeping for orders nobody answers, all additive and NULL on
  // every existing row:
  //   orders.reminder_sent_at : when the single producer reminder (pending for
  //     ORDER_REMINDER_HOURS, default 24) was sent. Non-NULL = never again.
  //   orders.notify_failed_at : when the first producer e-mail for the order
  //     FAILED to send (a skip is no failure). Set by order-notify-service.
  //   orders.notify_retried_at: when the single re-send of that e-mail was
  //     tried by the order-followups job. Non-NULL = no further retry.
  //   orders.notify_sent_at   : skive 1b (B1) — when the producer e-mail for
  //     the order was actually SENT (first send or the retry). Only orders
  //     with it get the reminder and the producer_no_response cancellation;
  //     an order the producer never received (the pre-gate backlog, a skipped
  //     or failed send) is never claimed to be «not answered».
  for (const stmt of [
    `ALTER TABLE orders ADD COLUMN reminder_sent_at TEXT`,
    `ALTER TABLE orders ADD COLUMN notify_failed_at TEXT`,
    `ALTER TABLE orders ADD COLUMN notify_retried_at TEXT`,
    `ALTER TABLE orders ADD COLUMN notify_sent_at TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }

  // Fase A1 (dev-request 2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent):
  // one shared order-action layer (services/order-actions.ts) and the
  // one-click lifecycle. All additive, NULL on every existing row:
  //   orders.completion_source       : who closed a completed order —
  //     'auto' (the follow-ups job, ORDER_AUTOCOMPLETE_ENABLED), 'buyer',
  //     'seller' or 'admin'. NULL for orders completed before Fase A1.
  //   order_events.actor_role        : 'seller' | 'buyer' | 'system' | 'admin'.
  //   order_events.channel           : 'producer_page' | 'owner_portal' |
  //     'admin' | 'system_job' | 'internal' (later 'mcp' / 'a2a').
  //   order_events.idempotency_key   : the caller's idempotency key; a repeat
  //     of the same key on the same order returns the stored transition.
  //   trust_events.completion_source : copied from the order for
  //     order_completed, so automatic closes are counted apart.
  for (const stmt of [
    `ALTER TABLE orders ADD COLUMN completion_source TEXT`,
    `ALTER TABLE order_events ADD COLUMN actor_role TEXT`,
    `ALTER TABLE order_events ADD COLUMN channel TEXT`,
    `ALTER TABLE order_events ADD COLUMN idempotency_key TEXT`,
    `ALTER TABLE trust_events ADD COLUMN completion_source TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_order_events_idem ON order_events(order_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);
  } catch { /* best-effort — the lookup before the transition still works */ }

  // Fase B2 (dev-request 2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent):
  // the message thread per order (services/order-messages.ts). Additive; no
  // existing table changes. One row per message:
  //   author_role     : 'buyer' (MCP lokal_order_message / the order card) or
  //                     'seller' (Mine ordrer).
  //   body            : the trimmed text, at most 1000 characters.
  //   channel         : 'mcp' | 'web' | 'owner_portal'.
  //   idempotency_key : the caller's key, namespaced per role ('b:' / 's:');
  //                     a repeat of the same key returns the stored message.
  //   created_at      : ISO-8601 UTC (the per-order rate limit compares it).
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_messages (
      id              TEXT PRIMARY KEY,
      order_id        TEXT NOT NULL,
      author_role     TEXT NOT NULL CHECK(author_role IN ('buyer','seller')),
      body            TEXT NOT NULL,
      channel         TEXT NOT NULL,
      idempotency_key TEXT,
      created_at      TEXT NOT NULL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_order_messages_order_id ON order_messages(order_id, created_at)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_order_messages_idem ON order_messages(order_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);

  // B4 (dev-request 2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier):
  // the daily-cap notice (services/order-cap-notice.ts). Additive; no existing
  // table changes, no buyer data.
  //   order_cap_events  : one row per (submit, producer) the F8 spam cap turned
  //     into a contact handoff. reason 'producer_daily_cap' |
  //     'buyer_open_cap'; cap = the limit in force; oslo_day = the
  //     Europe/Oslo calendar day (YYYY-MM-DD) of the submit.
  //   order_cap_notices : the sent marker of the producer's daily digest. The
  //     primary key (agent_id, oslo_day) is what guarantees ONE e-mail per
  //     producer per day across overlapping runs and restarts. status
  //     'claimed' | 'sent' | 'skipped' | 'failed'.
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_cap_events (
      id          TEXT PRIMARY KEY,
      agent_id    TEXT NOT NULL,
      cart_id     TEXT,
      reason      TEXT NOT NULL CHECK(reason IN ('producer_daily_cap','buyer_open_cap')),
      cap         INTEGER NOT NULL,
      oslo_day    TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_order_cap_events_day ON order_cap_events(oslo_day, agent_id)`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_cap_notices (
      agent_id        TEXT NOT NULL,
      oslo_day        TEXT NOT NULL,
      over_cap_count  INTEGER NOT NULL,
      cap             INTEGER NOT NULL,
      status          TEXT NOT NULL DEFAULT 'claimed',
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      sent_at         TEXT,
      PRIMARY KEY (agent_id, oslo_day)
    )
  `);
  // T11 (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 5; order
  // caps v2 behind ORDER_CAP_V2_ENABLED). Additive only — the CHECK on
  // order_cap_events.reason is NOT widened:
  //   order_cap_events.reason_detail : nullable; the v2 rule that hit
  //     ('platform_ceiling' | 'buyer_daily_cap' | 'buyer_open_cap';
  //     'owner_daily_cap' = T17, stored with reason 'producer_daily_cap'). NULL on every v1 row.
  //   order_cap_admin_alerts : the internal admin alert marker. The primary
  //     key (agent_id, oslo_day, kind) is what guarantees ONE alert per
  //     producer per Oslo day per kind ('ceiling' | 'prewarn') across
  //     overlapping submits and restarts. No buyer data. status 'claimed' |
  //     'sent' | 'failed'.
  try {
    const capEvCols = new Set((db.prepare(`PRAGMA table_info(order_cap_events)`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!capEvCols.has("reason_detail")) db.exec(`ALTER TABLE order_cap_events ADD COLUMN reason_detail TEXT`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS order_cap_admin_alerts (
        agent_id     TEXT NOT NULL,
        oslo_day     TEXT NOT NULL,
        kind         TEXT NOT NULL,
        order_count  INTEGER NOT NULL,
        cap          INTEGER NOT NULL,
        status       TEXT NOT NULL DEFAULT 'claimed',
        created_at   TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (agent_id, oslo_day, kind)
      )
    `);
  } catch (err) {
    console.error("Migration order caps v2 (T11) failed:", err);
  }

  // T12 (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 6;
  // cancellation from «Mine ordrer»). Additive only, no CHECK:
  //   orders.cancel_detail : nullable; why the producer cancelled a confirmed
  //     order ('sold_out' | 'cannot_deliver', with cancel_reason
  //     'producer_cancelled'). NULL on every older row and every other reason.
  //     Tekstpakke C punkt 10: also 'sold_out' on a declined order
  //     («Avslå – utsolgt»); same column, no new migration.
  try {
    const orderCols = new Set((db.prepare(`PRAGMA table_info(orders)`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!orderCols.has("cancel_detail")) db.exec(`ALTER TABLE orders ADD COLUMN cancel_detail TEXT`);
  } catch (err) {
    console.error("Migration orders.cancel_detail (T12) failed:", err);
  }

  // T18a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, automatic
  // confirmation, services/order-auto-confirm.ts). Additive only, no CHECK:
  //   orders.confirm_source : nullable; 'auto' when the order was confirmed
  //     by the platform for a producer with orders.auto_confirm on, written
  //     with the status change. NULL on every other row.
  try {
    const orderCols = new Set((db.prepare(`PRAGMA table_info(orders)`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!orderCols.has("confirm_source")) db.exec(`ALTER TABLE orders ADD COLUMN confirm_source TEXT`);
  } catch (err) {
    console.error("Migration orders.confirm_source (T18a) failed:", err);
  }

  // T18b-1 (same dev-request; the safety net around automatic confirmation).
  // Additive only, NULL on every other row:
  //   orders.buyer_confirm_failed_at : when the buyer's confirmation e-mail
  //     for an automatically confirmed order FAILED to send (a skip is no
  //     failure). Set by order-receipt-service.
  //   orders.buyer_confirm_retried_at: when the single re-send was claimed by
  //     the order-followups job. Non-NULL = no further retry.
  try {
    const orderCols = new Set((db.prepare(`PRAGMA table_info(orders)`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!orderCols.has("buyer_confirm_failed_at")) db.exec(`ALTER TABLE orders ADD COLUMN buyer_confirm_failed_at TEXT`);
    if (!orderCols.has("buyer_confirm_retried_at")) db.exec(`ALTER TABLE orders ADD COLUMN buyer_confirm_retried_at TEXT`);
  } catch (err) {
    console.error("Migration orders.buyer_confirm_* (T18b-1) failed:", err);
  }

  // T18b-3a (same dev-request; the guard around automatic confirmation,
  // services/order-auto-confirm-guard.ts). One row per producer, UTC
  // «YYYY-MM-DD HH:MM:SS»:
  //   kept_at    : the owner answered «Behold automatisk».
  //   alerted_at : the admin was told that the owner cancels many of them.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS order_auto_confirm_guard (
        agent_id TEXT PRIMARY KEY,
        kept_at TEXT,
        alerted_at TEXT
      );
    `);
  } catch (err) {
    console.error("Migration order_auto_confirm_guard (T18b-3a) failed:", err);
  }

  // B2 (dev-request 2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier):
  // the stock-check reminder (services/stock-check-reminder.ts). Additive.
  //   stock_check_notices : one row per reserved reminder e-mail. The job
  //     inserts it inside BEGIN IMMEDIATE only when the producer has no row
  //     newer than 14 days (created_at, ISO) — the restart- and overlap-safe
  //     «at most one e-mail per 14 days» marker. id = sha256 of the confirm
  //     link's nonce (the link is valid only while its row exists);
  //     product_ids = JSON array of the rows the e-mail lists. status
  //     'claimed' | 'sent' | 'skipped' | 'failed'.
  db.exec(`
    CREATE TABLE IF NOT EXISTS stock_check_notices (
      id               TEXT PRIMARY KEY,
      agent_id         TEXT NOT NULL,
      product_ids      TEXT NOT NULL DEFAULT '[]',
      item_count       INTEGER NOT NULL DEFAULT 0,
      status           TEXT NOT NULL DEFAULT 'claimed',
      created_at       TEXT NOT NULL,
      sent_at          TEXT,
      link_expires_at  TEXT NOT NULL,
      confirmed_at     TEXT,
      confirmed_count  INTEGER
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_stock_check_notices_agent ON stock_check_notices(agent_id, created_at)`);

  // owner_report_sends (Produsentløftet P3): the monthly owner report's
  //   ledger, one row per producer and month, reserved before the send
  //   (services/owner-report-ledger.ts). Holds no address. Nothing writes to
  //   it while OWNER_MONTHLY_REPORT_SEND_ENABLED is off.
  ensureOwnerReportSendsSchema(db);

  // producer_terms_acceptances (prerequisites 4 + 5): a producer accepted
  //   /produsentvilkar (terms_version) and declared whether they sell as a
  //   trader (angrerettloven § 9 a) — required before connecting Stripe.
  //   Append-only; the newest row per agent counts. trader_status is shown
  //   to buyers with every payment link.
  db.exec(`
    CREATE TABLE IF NOT EXISTS producer_terms_acceptances (
      id             TEXT PRIMARY KEY,
      agent_id       TEXT NOT NULL,
      terms_version  TEXT NOT NULL,
      trader_status  TEXT NOT NULL CHECK(trader_status IN ('trader','non_trader')),
      accepted_at    TEXT NOT NULL DEFAULT (datetime('now')),
      source         TEXT NOT NULL DEFAULT 'owner'
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_producer_terms_acceptances_agent ON producer_terms_acceptances(agent_id, accepted_at)`);

  // payment_events: append-only log of every payment/account state change
  //   (source: webhook | owner | admin | system). No buyer personal data in
  //   `detail`, ever.
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_events (
      id               TEXT PRIMARY KEY,
      payment_id       TEXT,
      order_id         TEXT,
      agent_id         TEXT,
      stripe_event_id  TEXT,
      source           TEXT NOT NULL CHECK(source IN ('webhook','owner','admin','system')),
      type             TEXT NOT NULL,
      from_status      TEXT,
      to_status        TEXT,
      detail           TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_payment_events_payment_id ON payment_events(payment_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_payment_events_agent_id ON payment_events(agent_id)`);

  // payment_webhook_events: idempotency ledger for the Connect webhook.
  //   stripe_event_id PRIMARY KEY, written in the SAME transaction as the
  //   state change it caused, so a redelivered event is a no-op.
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_webhook_events (
      stripe_event_id    TEXT PRIMARY KEY,
      type               TEXT NOT NULL,
      stripe_account_id  TEXT,
      livemode           INTEGER NOT NULL DEFAULT 0,
      received_at        TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ─── dev-request 2026-08-03-mikhailo-quarantine-gates ───────────────────
  // Incident: 2026-07-30, a spam profile ("Mikhailo T", Kyiv) was (1) created
  // via the PUBLIC POST /api/marketplace/register endpoint, (2) same-day
  // self-claimed via the ordinary email-code claim flow — which the claimant
  // fully controls both ends of, since they own both the registration AND
  // the "verification" inbox — earning a public "Verifisert" trust badge
  // with zero real evidence, and (3) IndexNow-ping'd to Bing/Yandex
  // immediately on registration, before any human ever saw it.
  //
  // These two columns are the distinguishing signal the three quarantine
  // gates below key off. Both are additive with a default that makes every
  // EXISTING row (and every row created via the admin/discovery pipeline or
  // a seed script) a complete no-op — non-retroactive, same "monotonic
  // guard" convention as no_yield_streak/wrong_entity_streak above.
  //
  //   origin     : who created this row.
  //                'discovery'      — the admin/discovery/harvest pipeline
  //                                   (POST /admin/register) or a seed
  //                                   script (src/_seeds/*.ts). DEFAULT —
  //                                   every row that exists today, and every
  //                                   future admin/seed-created row, reads
  //                                   as this with NO code change on their
  //                                   part.
  //                'self_registered'— the PUBLIC POST /register endpoint.
  //                                   Written explicitly by that route's
  //                                   handler on every call — anyone on the
  //                                   internet can hit this endpoint, so a
  //                                   row of this origin carries zero vetting
  //                                   evidence until a human reviews it.
  //   is_vetted  : 1 = visible on public discovery surfaces (search,
  //                discover, the /produsent/<slug> profile page). DEFAULT 1
  //                — every existing/admin/seed row is already vetted by the
  //                fact a human (discovery agent + Daniel's review loop)
  //                put it there. The PUBLIC /register route is the ONLY
  //                writer that sets this to 0 on insert; the admin
  //                self-registered-review-approve route (routes/
  //                admin-agents.ts) is the ONLY writer that flips it back
  //                to 1, after a human looks at the profile.
  //
  // Gate 1 (visibility): marketplace-registry.ts discover() and the
  // /produsent/:slug route (routes/seo.ts) exclude is_vetted = 0 rows.
  // Gate 2 (badge): knowledge-service.ts verifyClaim() skips the
  // is_verified UPDATE when origin = 'self_registered' — the claim itself
  // still succeeds, only the public trust badge is withheld. Deliberately a
  // hard gate: there is no automated Brreg/domain-evidence escape hatch for
  // this generic marketplace-agents table in this slice (known, deliberate
  // limitation — see the comment in verifyClaim()).
  // Gate 3 (IndexNow): routes/marketplace.ts's /register handler no longer
  // pings IndexNow at registration (every row it creates is self_registered
  // by construction); the ping now fires from the admin approve route
  // instead, once a human has vetted the profile.
  for (const stmt of [
    `ALTER TABLE agents ADD COLUMN origin TEXT NOT NULL DEFAULT 'discovery'`,
    `ALTER TABLE agents ADD COLUMN is_vetted INTEGER NOT NULL DEFAULT 1`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  // dev-request 2026-11-10-rfb-registreringer-og-eierkrav-folges-opp, slice
  // S2 (record-only): the stored self-registration pre-check recommendation
  // (JSON, services/registration-precheck.ts) and when it was written, one row
  // per agent. A side table on purpose, not new `agents` columns: widening
  // `agents` tips SQLite's planner off idx_agents_geo for the unordered public
  // scans (name-search-fts.test.ts's plan check), which changes the order of
  // discover/find-match answers. Never read by any visibility gate. Additive
  // and idempotent; a rollback leaves it in place.
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_registration_precheck (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      registration_precheck TEXT NOT NULL,      -- JSON (RegistrationPrecheck)
      registration_precheck_at TEXT NOT NULL    -- ISO-8601, when it was written
    )
  `);
  try {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_agents_self_registered_review_queue
         ON agents(origin, is_vetted, created_at) WHERE origin = 'self_registered' AND is_vetted = 0`
    );
  } catch { /* partial index unsupported or already created */ }

  // ─── dev-request 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt (Design 1)
  // catalog_hidden: 1 = never on any public RFB list/search surface (search,
  // lokal_search, catalog feed/offers, llms-full.txt, sitemap, /produsent/:slug,
  // city/browse pages, stats, outreach pool, verifier batch …), while every
  // direct-id order-flow path (/catalog/agents/:id/products, cart add/submit,
  // /produsent/ordre/:token, admin inbox) keeps working. Same idea as
  // experience_providers.catalog_hidden. DEFAULT 0, so every existing row is a
  // no-op. The ONE place that reads it is services/agent-visibility.ts. There
  // are exactly two writers, each pinned to its own single fixture row:
  //   * POST /admin/test-producer (routes/admin-test-producer.ts) — the order
  //     fixture, origin='test_fixture';
  //   * POST /admin/test-claim-fixture (routes/admin-test-claim-fixture.ts,
  //     dev-request 2026-11-01-rfb-kravflyt-tal-eiere-fra-e-post AC6) — the
  //     unclaimed claim-test fixture, origin='test_claim_fixture', which GET
  //     /api/marketplace/agents/:id/info alone serves while it is armed.
  // Rollback: the column is additive and may stay; retire a fixture with its
  // endpoint (or UPDATE agents SET is_active=0 WHERE origin IN
  // ('test_fixture','test_claim_fixture')).
  try {
    db.exec(`ALTER TABLE agents ADD COLUMN catalog_hidden INTEGER NOT NULL DEFAULT 0`);
  } catch { /* already exists — expected */ }

  // ─── dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting,
  // S-D1 («Kontaktskjema som valg per profil», rettfrabonden.com) ─────────────
  // contact_form_only: 1 = the producer asked that their e-mail is not shown;
  // with CONTACT_FORM_RFB on, /produsent/:slug shows a contact form instead
  // and POST /produsent/:slug/kontakt forwards the message to the stored
  // address (services/contact-form-only.ts). DEFAULT 0, so every existing row
  // is a no-op. Only writer: POST /admin/agents/:id/contact-form-only (admin,
  // on the producer's request). Read only while the switch is on.
  // Rollback: switch off (the column is additive and may stay).
  try {
    db.exec(`ALTER TABLE agents ADD COLUMN contact_form_only INTEGER NOT NULL DEFAULT 0`);
  } catch { /* already exists — expected */ }

  // ─── dev-request 2026-10-22-rfb-mine-valg-eierbrytere, S5-1 ──────────────
  // Segment B («bekreftet, ikke eier») as a field: a producer who answered
  // positively in a customer-service thread (CS buckets B1/B2) but has not
  // claimed the profile. One row = marked; no row = NULL. owner_interest is
  // 'confirmed_positive' (CHECK + zod in the route); owner_interest_at =
  // ISO-8601 UTC; owner_interest_thread = free-text CS thread reference
  // (≤ 300 chars, enforced in the route). A side table on purpose, not new
  // `agents` columns: widening `agents` tips SQLite's planner off
  // idx_agents_geo for the unordered public scans (name-search-fts.test.ts's
  // plan check), which changes the order of discover/find-match answers —
  // same reason as agent_registration_precheck / owner_profile_pause above.
  // Admin-only: the only writer and reader is routes/admin-owner-interest.ts.
  // No public surface, outreach, e-mail or customerRuleSql() reads it.
  // Additive, brand-new table, idempotent. Rollback: stop writing (the table
  // may stay, or DROP TABLE agent_owner_interest).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_owner_interest (
        agent_id TEXT NOT NULL PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
        owner_interest TEXT NOT NULL CHECK (owner_interest IN ('confirmed_positive')),
        owner_interest_at TEXT NOT NULL,
        owner_interest_thread TEXT CHECK (owner_interest_thread IS NULL OR length(owner_interest_thread) <= 300)
      )
    `);
  } catch (err) {
    console.error("Migration agent_owner_interest failed:", err);
  }

  // ─── dev-request 2026-10-22-rfb-mine-valg-eierbrytere, S1b punkt 6 ───────
  // Owner pause (visibility.profile = false). One row = paused; pause_until
  // 'YYYY-MM-DD' (optional) = the pause ends that UTC day. Its own table, not
  // agents columns (extra agents columns change SQLite's plan for the public
  // scans and so the row order the golden tests pin). No `id` column on
  // purpose (services/agent-visibility.ts notOwnerPausedSql). Read only by
  // agent-visibility.ts while OWNER_PAUSE_ENABLED is on; written only by
  // POST /eier/:id/pause and /api/agents/:id/pause. Additive, brand-new table.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_profile_pause (
        agent_id TEXT NOT NULL PRIMARY KEY,
        paused_at TEXT NOT NULL,
        pause_until TEXT,
        set_by TEXT NOT NULL DEFAULT 'owner'
      )
    `);
  } catch (err) {
    console.error("Migration owner_profile_pause failed:", err);
  }

  // ─── dev-request 2026-10-22-rfb-mine-valg-eierbrytere, S1b punkt 7 ───────
  // Owner-requested change of agents.order_notification_email, pending until
  // the confirmation link sent to the NEW address is clicked. Only the sha256
  // of the token is stored. requested_at / expires_at / consumed_at are all
  // ISO-8601 (Date#toISOString) and compared only against ISO strings.
  // outcome: NULL = pending; 'confirmed' | 'superseded' | 'send_failed'.
  // owner_basis: fingerprint of the ownership basis at request time
  // (claimed_at/claimed_via + verified claim ids); confirm requires it to be
  // unchanged, so a token never survives an ownership reset or re-claim.
  // Read/written only by routes/owner-portal.ts while OWNER_ORDER_EMAIL_ENABLED
  // is on. Additive, brand-new table.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_order_email_change (
        token_hash TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        new_email TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        outcome TEXT,
        requested_by TEXT,
        owner_basis TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_owner_order_email_change_agent
        ON owner_order_email_change(agent_id, requested_at);
    `);
  } catch (err) {
    console.error("Migration owner_order_email_change failed:", err);
  }

  // ─── dev-request 2026-10-22-rfb-mine-valg-eierbrytere, S2a ───────────────
  // «Mine valg» owner feature settings + change log (owner-features/).
  // owner_feature_settings holds ONLY explicit choices; everything else falls
  // back to the registry default, so a changed default never changes a stored
  // choice. Keyed on (vertical, subject_id): vertical 'rfb' → subject_id =
  // agents.id (gårdssalg reuses it with experience_providers.id). Entries with
  // a storage adapter (orders.enabled ↔ agents.order_notifications_opt_in)
  // never get a row here — the column stays the source of truth.
  // admin_locked = 1 (set_by 'admin') overrides the owner. value_json /
  // old_json / new_json are JSON; set_at / at are ISO-8601
  // (Date#toISOString). owner_feature_audit gets exactly one row per change,
  // adapter writes included. Additive, brand-new tables.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_feature_settings (
        vertical TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        set_by TEXT NOT NULL CHECK (set_by IN ('owner','admin','cs','system')),
        admin_locked INTEGER NOT NULL DEFAULT 0,
        set_at TEXT NOT NULL,
        PRIMARY KEY (vertical, subject_id, key)
      );
      CREATE TABLE IF NOT EXISTS owner_feature_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        vertical TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        key TEXT NOT NULL,
        old_json TEXT,
        new_json TEXT,
        actor TEXT NOT NULL,
        actor_detail TEXT,
        at TEXT NOT NULL,
        text_version TEXT,
        placement TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_owner_feature_audit_subject
        ON owner_feature_audit(vertical, subject_id, at);
    `);
  } catch (err) {
    console.error("Migration owner_feature_settings/owner_feature_audit failed:", err);
  }

  // ─── dev-request 2026-10-22-rfb-mine-valg-eierbrytere, S2b ───────────────
  // The «Mine valg» page (owner-features/page.ts). Two additive, brand-new
  // tables; owner_feature_audit is unchanged.
  // owner_feature_change_batch: one row per change the owner made on the page
  // (one switch = kind 'single', one level = kind 'level', an undo = kind
  // 'undo'). The audit rows it wrote are the contiguous id range
  // first_audit_id..last_audit_id (written in one transaction). «Angre»
  // reverts the newest batch as one unit and stamps undone_at /
  // undone_by_batch; new_row_keys (JSON array) lists the settings rows the
  // batch created, which an undo removes again. owner_feature_intro: the first-login card («Nyheter og
  // tips», ja/nei) — one row once answered, so the card shows only until then.
  // Times are ISO-8601 (Date#toISOString).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_feature_change_batch (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        vertical TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('single','level','undo')),
        level TEXT,
        first_audit_id INTEGER NOT NULL,
        last_audit_id INTEGER NOT NULL,
        actor_detail TEXT,
        created_at TEXT NOT NULL,
        undone_at TEXT,
        undone_by_batch INTEGER,
        new_row_keys TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_owner_feature_change_batch_subject
        ON owner_feature_change_batch(vertical, subject_id, id);
      CREATE TABLE IF NOT EXISTS owner_feature_intro (
        vertical TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        answer TEXT NOT NULL CHECK (answer IN ('yes','no')),
        answered_at TEXT NOT NULL,
        actor_detail TEXT,
        PRIMARY KEY (vertical, subject_id)
      );
    `);
  } catch (err) {
    console.error("Migration owner_feature_change_batch/owner_feature_intro failed:", err);
  }

  // ─── dev-request 2026-10-22-rfb-mine-valg-eierbrytere, S2e ───────────────
  // «Planlagt — si fra hvis du vil ha dette»: one row per (subject, key) when
  // the owner presses «Gi meg beskjed» on a `coming_soon` entry. Additive,
  // brand-new table; idempotent (PRIMARY KEY, INSERT … ON CONFLICT DO
  // NOTHING). It has no effect on any surface and nothing is e-mailed;
  // admins read the counts per key (GET /admin/owner-features/interest).
  // registered_at is ISO-8601 (Date#toISOString).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_feature_interest (
        vertical TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        key TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        actor_detail TEXT,
        PRIMARY KEY (vertical, subject_id, key)
      );
      CREATE INDEX IF NOT EXISTS idx_owner_feature_interest_key
        ON owner_feature_interest(vertical, key);
    `);
  } catch (err) {
    console.error("Migration owner_feature_interest failed:", err);
  }

  // S2e (v2 principle 3): the level the owner chose themselves («Bare synlig» /
  // «Ta imot bestillinger»), one row per subject, so the page marks a level
  // only after the owner's own choice — also when choosing it changed no
  // switch (no batch is written then). batch_id = the level batch it wrote
  // (NULL when nothing changed); undoing that batch removes the row.
  // chosen_at is ISO-8601.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_feature_level_choice (
        vertical TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        level TEXT NOT NULL,
        chosen_at TEXT NOT NULL,
        actor_detail TEXT,
        batch_id INTEGER,
        PRIMARY KEY (vertical, subject_id)
      );
    `);
  } catch (err) {
    console.error("Migration owner_feature_level_choice failed:", err);
  }

  // ─── eierportal testrunde 1, T7 — «Nyheter og tips» nederst ─────────────
  // owner_feature_audit.text_version / placement: nullable, written only for
  // consent keys (comms.news): which version of the consent text the owner
  // saw (owner-features/news-consent.ts) and where it was answered
  // ('mine_valg_question' / 'mine_valg_row'; T15 adds the Oversikt place).
  // Added to the CREATE TABLE above for new databases; idempotent ALTER for
  // existing ones. owner_feature_prompt: one row per (subject, question key)
  // — state 'later' (rounds = how many times «Ikke nå», snoozed_until = when
  // the question may come back), 'yes' or 'never' (answered_at = the time of
  // the explicit answer). «Ikke nå» writes no owner_feature_settings and no
  // audit row. A subject with an owner_feature_intro row (S2b first-login
  // card) counts as answered. No CHECK on state, so a later slice can add a
  // state without a table rebuild; the code validates it. Times are ISO-8601.
  // Additive only.
  try {
    const have = new Set((db.prepare(`PRAGMA table_info(owner_feature_audit)`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const col of ["text_version", "placement"]) {
      if (!have.has(col)) db.exec(`ALTER TABLE owner_feature_audit ADD COLUMN ${col} TEXT`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_feature_prompt (
        vertical TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        key TEXT NOT NULL,
        state TEXT NOT NULL,
        rounds INTEGER NOT NULL DEFAULT 0,
        snoozed_until TEXT,
        answered_at TEXT,
        actor_detail TEXT,
        PRIMARY KEY (vertical, subject_id, key)
      );
    `);
  } catch (err) {
    console.error("Migration owner_feature_prompt / owner_feature_audit consent columns failed:", err);
  }

  // ─── dev-request 2026-07-31-rfb-poolgate-uten-telefon-og-batchkapasitet
  // (Steg C2) — server-side daily send cap on the cold-outreach send point ─
  // outreach_daily_send_cap: one row per UTC calendar day, holding an
  // atomically-incremented reservation counter. routes/crm.ts POST /compose
  // reserves a slot with a single synchronous better-sqlite3 statement
  // (INSERT ... ON CONFLICT DO UPDATE ... WHERE reserved_count < cap)
  // BEFORE calling emailService.sendRaw — this is what makes the cap
  // atomic across concurrent requests despite the await on the actual send;
  // a plain pre-flight COUNT(*) would not be (see routes/crm.ts for the
  // interleaving scenario this avoids). A failed send decrements
  // reserved_count back so a failed attempt doesn't permanently eat into
  // the day's real cap. Purely additive — brand-new table, plain
  // `CREATE TABLE IF NOT EXISTS` is itself the safe migration.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS outreach_daily_send_cap (
        day TEXT PRIMARY KEY,
        reserved_count INTEGER NOT NULL DEFAULT 0
      )
    `);
  } catch (err) {
    console.error("Migration outreach_daily_send_cap failed:", err);
  }

  // ─── dev-request 2026-08-15-tynne-profiler-forbedringsloype (Slice 1) ────
  // agents_tynne_profiler_queue: the residual/tracking queue for the
  // "tynne/flaggede profiler" improvement loop. Slice 1 is READ-ONLY against
  // `agents`/`agent_knowledge` (no source-fetch, no LLM generation, no
  // description/about writes yet — that's Slice 2) — this table is purely
  // the bookkeeping structure GET /admin/agents/tynne-profiler-cohort writes
  // to: one row per currently-flagged agent (per the recalibrated judge via
  // the EXISTING POST /admin/agents/retro-scan dry-run cascade), recording
  // WHY it's still pending (`cause` — this slice only ever writes
  // 'no_source', since no source-fetch has been attempted yet; the column
  // stays open for Slice 2's other cause classes, e.g. once a source is
  // fetched but the generated candidate still fails the judge) and its
  // outreach priority tier (both fields flagged > description-only >
  // about-only, per the dev-request's own AC1 ordering).
  //
  // Mirrors agents_org_nr_review_queue's shape/idiom exactly (see that
  // table above): UNIQUE(agent_id) + upsert-on-agent_id ("refresh, don't
  // pile up" — a re-run of the cohort read updates an already-queued row in
  // place rather than accumulating duplicates), FK ON DELETE CASCADE, a
  // `status` column so a future slice can flip a row to 'resolved' once a
  // source-backed rewrite actually clears the judge (AC4: "re-forsøkes når
  // hjemmesidejakt-løypa finner nettsted" — retried later, not abandoned).
  // `flagged_fields`/`cause_classes`/`reasons` are JSON, same
  // defensive-parse-on-read convention used throughout this file.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agents_tynne_profiler_queue (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL UNIQUE,
        agent_name TEXT,
        flagged_fields TEXT NOT NULL,
        priority_tier TEXT NOT NULL CHECK(priority_tier IN ('both_fields', 'description_only', 'about_only')),
        cause TEXT NOT NULL DEFAULT 'no_source',
        cause_classes TEXT,
        reasons TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'resolved')),
        first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_tynne_profiler_queue_status ON agents_tynne_profiler_queue(status)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_tynne_profiler_queue_priority ON agents_tynne_profiler_queue(priority_tier)`);
  } catch (err) {
    console.error("Migration agents_tynne_profiler_queue failed:", err);
  }

  // ─── dev-request 2026-08-20-enrichment-write-pause-mekanisk-gjerde ───────
  // enrichment_write_pause: the MECHANICAL fence behind the per-vertical
  // enrichment write-pause. One row per vertical ('rfb' | 'dental' |
  // 'experiences'); ABSENCE of a row means "not paused", so a fresh DB needs
  // no seed migration and every existing deployment is unaffected the instant
  // this table exists.
  //
  // Deliberately a DB row and NOT a repo-tracked YAML. The control-plane
  // spelling of this lever (controller/enrichment-write-pause.yaml) lives in
  // slookisen/A2A — a DIFFERENT repo that is never part of this app's image
  // (the Dockerfile COPYs only src/, tsconfig.json, openapi.yaml, verticals/,
  // mcp-server*/). A guard reading that file from the running process would
  // pass in dev and silently no-op in prod. Same reasoning, and the same
  // DB-backed-admin-lever shape, as gardssalg_outreach_size_gate_config in
  // database/init-experiences.ts — just on the MAIN db, because the surfaces
  // being gated (agents / agent_knowledge writes) live here.
  //
  // The asymmetry (verifier SETS, only Daniel LIFTS) is carried by the two
  // stamp pairs: triggered_at/triggered_by are written when the pause goes ON
  // and survive the lift, cleared_at/cleared_by only ever by an explicit
  // clear that names who cleared it. See services/enrichment-write-pause.ts.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS enrichment_write_pause (
        vertical TEXT PRIMARY KEY CHECK(vertical IN ('rfb', 'dental', 'experiences')),
        enabled INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        triggered_at TEXT,
        triggered_by TEXT,
        cleared_at TEXT,
        cleared_by TEXT
      )
    `);
  } catch (err) {
    console.error("Migration enrichment_write_pause failed:", err);
  }

  // ─── dev-request 2026-08-23-rfb-andrelinje-verifisering-lav-terskel
  //     (Fase-1, item 1, guardrail b) ────────────────────────────────────
  // Permanent provenance stamp distinguishing an agent verified via RFB's
  // NEW second (lower-bar) verification line from one verified via the
  // ordinary first line + cross-source check. See
  // src/agents/lokal-agent-verifier.ts's computeSecondLineVerification /
  // applyVerifierOutcome for how these are read/written — the verifier only
  // ever SETS these (never resets them), so the marker stays permanently
  // queryable ("was this agent EVER promoted via the lower-bar line?") even
  // if a later run also clears first-line on its own merits. Entirely
  // additive/nullable — every existing row is unaffected
  // (verified_second_line stays NULL/0, i.e. "no", for every agent that
  // predates this migration).
  //
  //   verified_second_line         : 1 iff this agent has EVER been
  //                                  promoted to 'verified' via the second
  //                                  line. Default 0 so `WHERE
  //                                  verified_second_line = 1` is a simple,
  //                                  indexable sampling query for Daniel's
  //                                  manual-review process (guardrail c —
  //                                  no in-app review gate is built here by
  //                                  design; this column is what makes that
  //                                  manual sampling possible after the
  //                                  fact).
  //   verified_second_line_at      : ISO-8601 timestamp of the run that set
  //                                  the flag.
  //   verified_second_line_sources : JSON array of the accepted identity
  //                                  source keys that fired (e.g.
  //                                  ["facebook_official_page"]) — audit
  //                                  trail for why the judge was even
  //                                  reached.
  //
  // Idempotent ALTERs, same defensive try/catch idiom as every other
  // migration in this file.
  for (const stmt of [
    `ALTER TABLE agent_knowledge ADD COLUMN verified_second_line INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE agent_knowledge ADD COLUMN verified_second_line_at TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN verified_second_line_sources TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  try {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_agent_knowledge_verified_second_line
         ON agent_knowledge(verified_second_line) WHERE verified_second_line = 1`
    );
  } catch { /* index already created */ }

  // ─── outreach_max_touch_vern_config (dev-request 2026-08-29-outreach-max-
  // touch-vern) ───────────────────────────────────────────────────────────
  // Single-row (id='singleton') L1 knob for max-touch-vern: never send new
  // cold outreach to an address that already has >= threshold prior
  // outreach_sent_log rows (any vertical) AND zero inbound messages ever.
  // `threshold` (default 3) and `enabled` (the whole gate's off switch) —
  // same DB-backed-admin-lever shape as gardssalg_outreach_size_gate_config
  // (services/gardssalg-outreach-size-gate.ts, database/init-experiences.ts),
  // just on THIS (main) db rather than the experiences db, because the
  // surfaces being gated — admin-outreach-candidates.ts's mode=second and
  // crm.ts's send routes — already read outreach_sent_log/crm_messages here.
  // Deliberately DB-backed rather than a repo-tracked config file: the
  // Dockerfile COPYs only src/, tsconfig.json, openapi.yaml, verticals/,
  // mcp-server*/ into the image, so a new config/*.yaml would need a
  // rebuild+redeploy before an edit ever reached the running container —
  // exactly the "uten deploy" property this knob exists to have. Written via
  // an authenticated admin endpoint (GET/POST /admin/outreach-max-touch-vern,
  // routes/admin-outreach-max-touch-vern.ts).
  //
  // Unlike the size-gate, this ships enabled:1 (true) from the CREATE TABLE
  // default AND from services/outreach-max-touch-vern.ts's documented
  // fallback for an absent row: Daniel's live order that produced this
  // dev-request (99 addresses found stuck in repeat-send, zero reply) IS the
  // on-decision — a knob defaulted off would silently not do the one thing
  // it was built for. Absence of the singleton row (fresh DB, never
  // configured) is NOT an error — getOutreachMaxTouchVernConfig() falls back
  // to (enabled:true, threshold:3) rather than requiring a seed row here.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS outreach_max_touch_vern_config (
        id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        threshold INTEGER NOT NULL DEFAULT 3,
        updated_at TEXT,
        updated_by TEXT,
        note TEXT
      )
    `);
  } catch (err) {
    console.error("Migration outreach_max_touch_vern_config failed:", err);
  }

  // dev-request 2026-09-02-flerspraklige-profiler-rfb-og-opplevagent: the
  // profile_translations / profile_translation_audit tables (EN/SV
  // translations of agents.description + agent_knowledge.about, staged
  // draft→reviewed→verified→published, never written into the Norwegian
  // source columns). Same shape in the experiences DB (init-experiences.ts).
  // Idempotent CREATE IF NOT EXISTS — see src/services/profile-translations.ts.
  try {
    ensureProfileTranslationsSchema(db);
  } catch (err) {
    console.error("Migration profile_translations failed:", err);
  }

  // dev-request 2026-10-02-boot-jobber-event-loop-stall-etter-deploy: tiny
  // job-state table (services/boot-job-gate.ts). Holds the last COMPLETED run
  // of boot jobs so url-backfill can skip a restart soon after a finished run.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS boot_job_state (
        job TEXT PRIMARY KEY,
        last_completed_at TEXT NOT NULL
      )
    `);
  } catch (err) {
    console.error("Migration boot_job_state failed:", err);
  }

  // A2A dev-request 2026-12-15-produsentloftet-p1-loftet-og-tekstene (P1-3):
  // clicks on the profile banner's button, one count per day, site and
  // profile (services/claim-banner-clicks.ts). Additive, and nothing is
  // written while PRODUSENTLOFTET_ENABLED is off.
  try {
    ensureClaimBannerClicksSchema(db);
  } catch (err) {
    console.error("Migration claim_banner_clicks failed:", err);
  }

  // dev-request 2026-10-16-indexnow-alle-verter (S2): state for the IndexNow sitemap-diff job
  // (services/indexnow-sync.ts). Additive and inert while INDEXNOW_SYNC_ENABLED is off.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS indexnow_submissions (
        host TEXT NOT NULL,
        url TEXT NOT NULL,
        lastmod TEXT,
        first_seen_at TEXT NOT NULL,
        last_submitted_at TEXT,
        last_status TEXT,
        removed_at TEXT,
        PRIMARY KEY (host, url)
      );
      CREATE TABLE IF NOT EXISTS indexnow_host_state (
        host TEXT PRIMARY KEY,
        baseline_at TEXT,
        backoff_until TEXT,
        last_error TEXT
      );
    `);
  } catch (err) {
    console.error("Migration indexnow_submissions failed:", err);
  }

  // dev-request 2026-10-10-rfb-berikelse-nattjobb (R6): two small state
  // tables for the nightly RFB enrichment job (services/rfb-enrichment-
  // nightly.ts). Created in-module too (ensureRfbEnrichmentNightlyTables), so
  // either path is enough on its own.
  //   rfb_enrichment_nightly_attempts — the job's rotation memory: one row per
  //     (agent, step) with the last attempt time + outcome, so a row a step
  //     could not help is not re-selected every night (same ALWAYS-STAMP
  //     discipline as agents-city-backfill's *_attempted_at columns).
  //   rfb_enrichment_sweep_state — persisted offset cursor(s), same shape as
  //     gardssalg_website_verification_sweep_state (database/init-
  //     experiences.ts): the Bondens Marked step's rotating slug window.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rfb_enrichment_nightly_attempts (
        agent_id TEXT NOT NULL,
        step TEXT NOT NULL,
        last_attempted_at TEXT NOT NULL,
        last_outcome TEXT,
        last_run_id TEXT,
        PRIMARY KEY (agent_id, step)
      );
      CREATE TABLE IF NOT EXISTS rfb_enrichment_sweep_state (
        cursor TEXT PRIMARY KEY,
        next_offset INTEGER NOT NULL DEFAULT 0,
        total INTEGER,
        updated_at TEXT
      );
    `);
  } catch (err) {
    console.error("Migration rfb_enrichment_nightly tables failed:", err);
  }

  // dev-request 2026-11-15-rfb-nattjobb-hull-kontaktuttrekk-bm-og-koer (B2):
  // Bondens Marked producer pages the harvest could not match to a profile,
  // kept as candidates for discovery (services/bm-unmatched-candidates.ts,
  // which also creates the table on first use).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bm_unmatched_candidates (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        city TEXT,
        source_url TEXT NOT NULL,
        website TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        seen_count INTEGER NOT NULL DEFAULT 1,
        matched_agent_id TEXT,
        matched_at TEXT,
        matched_via TEXT
      );
    `);
  } catch (err) {
    console.error("Migration bm_unmatched_candidates failed:", err);
  }

  // dev-request 2026-11-29-discovery-oftere-og-kravgjennomgang (slice 2a):
  // the nightly pre-screen of the stored discovery candidate lists
  // (bm_unmatched_candidates, hanen_unmatched_members), one row per candidate
  // keyed by source + candidate key (services/discovery-candidate-screen.ts).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS discovery_candidate_screen (
        source TEXT NOT NULL,
        candidate_key TEXT NOT NULL,
        screen_status TEXT NOT NULL,
        screen_match_agent_id TEXT,
        screen_match_kind TEXT,
        screened_at TEXT NOT NULL,
        PRIMARY KEY (source, candidate_key)
      );
    `);
  } catch (err) {
    console.error("Migration discovery_candidate_screen failed:", err);
  }

  // dev-request 2026-11-29-discovery-oftere-og-kravgjennomgang (slice 2b, K9):
  // Brønnøysund food-NACE units harvested by the nightly job, with the
  // result of the website search for those without `hjemmeside`
  // (services/brreg-discovery-candidates.ts; same table as
  // ensureBrregDiscoveryCandidatesTable there, which also adds the last three
  // columns and their index to a table created before 2026-12-25).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS brreg_discovery_candidates (
        orgnr TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        brreg_navn TEXT NOT NULL,
        poststed TEXT,
        kommune TEXT,
        kommunenummer TEXT,
        nace_code TEXT,
        harvest_nace TEXT,
        brreg_hjemmeside TEXT,
        brreg_email TEXT,
        website_search_status TEXT NOT NULL,
        website_search_reason TEXT,
        found_website TEXT,
        found_host TEXT,
        found_evidence TEXT,
        searched_at TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        activity_text TEXT,
        direct_sales TEXT,
        search_priority INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_brreg_discovery_candidates_pending
        ON brreg_discovery_candidates (website_search_status, first_seen_at, orgnr);
      CREATE INDEX IF NOT EXISTS idx_brreg_discovery_candidates_searched
        ON brreg_discovery_candidates (website_search_status, searched_at);
    `);
  } catch (err) {
    console.error("Migration brreg_discovery_candidates failed:", err);
  }

  // dev-request 2026-10-08-serverheng-hovedtraad-oppstart-statistikk-samtaler
  // (slice 1): persisted event-loop stalls / slow requests / slow jobs, so the
  // monitor's evidence survives a restart (services/event-loop-persist.ts).
  // ts is ISO-8601 UTC (lexicographically sortable); 14-day retention prune.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS event_loop_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        kind TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        label TEXT,
        git_sha TEXT,
        booted_at TEXT,
        extra TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_event_loop_events_ts ON event_loop_events(ts);
    `);
  } catch (err) {
    console.error("Migration event_loop_events failed:", err);
  }

  // dev-request 2026-10-16-klient-ip-fra-fly-client-ip, trinn 1c: the
  // client-IP shadow counters per closed 5-min window, one row per machine
  // per window, so the AC2 gate (≥48 h) survives deploys
  // (services/client-ip-shadow-store.ts). Counters only: no IP, no key.
  // window_start is ISO-8601 UTC; 14-day retention, pruned by the writer.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS client_ip_shadow_windows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        window_start TEXT NOT NULL,
        machine TEXT NOT NULL,
        mode TEXT NOT NULL,
        n INTEGER NOT NULL,
        fci_valid INTEGER NOT NULL,
        fallback_missing INTEGER NOT NULL,
        fallback_invalid INTEGER NOT NULL,
        fallback_non_public INTEGER NOT NULL,
        fallback_hc INTEGER NOT NULL,
        errors INTEGER NOT NULL,
        xff_client_supplied INTEGER NOT NULL,
        agree_fci_edge_n INTEGER NOT NULL,
        agree_fci_edge_agree INTEGER NOT NULL,
        agree_legacy_eq_fci_n INTEGER NOT NULL,
        agree_legacy_eq_fci_agree INTEGER NOT NULL,
        would_trip INTEGER NOT NULL,
        top_overflow INTEGER NOT NULL,
        fanin_ratio REAL,
        fanin_class TEXT,
        fanin_fan_in INTEGER,
        fanin_ua TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (machine, window_start)
      );
      CREATE INDEX IF NOT EXISTS idx_client_ip_shadow_windows_start ON client_ip_shadow_windows(window_start);
    `);
  } catch (err) {
    console.error("Migration client_ip_shadow_windows failed:", err);
  }
  // Trinn 1d: how much of each window was measured (a process's first window
  // only from its first request), so hours_covered does not count a restart's
  // partial window as 5 min. Additive; rows from before keep the default, a
  // full window, as they were counted. Idempotent on "duplicate column name".
  try {
    db.exec(`ALTER TABLE client_ip_shadow_windows ADD COLUMN covered_ms INTEGER NOT NULL DEFAULT 300000`);
  } catch (err: any) {
    if (!String(err?.message || "").includes("duplicate column name")) {
      console.error("Migration client_ip_shadow_windows.covered_ms failed:", err);
    }
  }
  // Trinn 1e: the window's non_public fallbacks per range code, path class and
  // UA class, as compact JSON of counts (codes only: no IP, no hash, no host
  // name). Additive; rows from before stay NULL and are read as unknown.
  // Idempotent on "duplicate column name".
  try {
    db.exec(`ALTER TABLE client_ip_shadow_windows ADD COLUMN non_public_by_json TEXT`);
  } catch (err: any) {
    if (!String(err?.message || "").includes("duplicate column name")) {
      console.error("Migration client_ip_shadow_windows.non_public_by_json failed:", err);
    }
  }

  // dev-request 2026-12-26-epostvern-teller-for-avviste-visninger: answers
  // with an e-mail held back by the e-mail guard, per UTC day, host and reason
  // (services/email-reveal-withheld-store.ts). Counts only: no IP, no id.
  // day is YYYY-MM-DD; 90-day retention, pruned by the writer.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_reveal_withheld_daily (
        day TEXT NOT NULL,
        host TEXT NOT NULL,
        reason TEXT NOT NULL,
        requests INTEGER NOT NULL,
        emails_withheld INTEGER NOT NULL,
        PRIMARY KEY (day, host, reason)
      );
    `);
  } catch (err) {
    console.error("Migration email_reveal_withheld_daily failed:", err);
  }

  // ─── dev-request 2026-09-09-outreach-profilkvalitet: agents-city-backfill ──
  // columns (services/agents-city-backfill.ts). `agents.city` itself already
  // exists (base CREATE TABLE above) — these three columns are the SAME
  // bookkeeping shape agents-postal-backfill.ts uses for `postal_code`
  // (postal_code_source / postal_backfill_outcome / postal_backfill_
  // attempted_at), just for city:
  //   city_backfill_source        : 'brreg_forretningsadresse' |
  //                                 'postnummerregister' | 'kartverket_adresse'
  //                                 — which of the three priority-ordered
  //                                 sources actually resolved the value.
  //   city_backfill_outcome       : last attempt's verdict — 'resolved' |
  //                                 'no_usable_source' | 'kartverket_ambiguous'
  //                                 | 'skipped_existing' | 'error'.
  //   city_backfill_attempted_at  : ISO-8601 stamp written on EVERY attempt
  //                                 whatever the outcome, including skips and
  //                                 the error path — the ROTATION key the
  //                                 worker's selector orders by. Same ALWAYS-
  //                                 STAMP discipline agents-postal-
  //                                 backfill.ts's own header documents at
  //                                 length (a worker whose failure path does
  //                                 not stamp re-picks the identical batch
  //                                 forever).
  // Additive + idempotent ALTERs, same defensive try/catch idiom as every
  // other migration in this file.
  for (const stmt of [
    `ALTER TABLE agent_knowledge ADD COLUMN city_backfill_source TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN city_backfill_outcome TEXT`,
    `ALTER TABLE agent_knowledge ADD COLUMN city_backfill_attempted_at TEXT`,
  ]) {
    try { db.exec(stmt); } catch { /* already exists — expected */ }
  }
  try {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_agent_knowledge_city_backfill_attempted_at
         ON agent_knowledge(city_backfill_attempted_at)`
    );
  } catch { /* index already created */ }

  // ─── dev-request 2026-09-19-rfb-marketing-utsending-inn-i-plattformjobben ──
  // Two tables for the platform-side daily RFB outreach send
  // (services/rfb-marketing-daily.ts). Purely additive; plain CREATE TABLE IF
  // NOT EXISTS is itself the safe migration (same idiom as
  // outreach_daily_send_cap above).
  //
  // rfb_marketing_lane_state — the lane's DB-backed pause switch (singleton
  // row id=1), same shape as experience_outreach_lane_state (the gårdssalg
  // lane's switch, database/init-experiences.ts) plus bounce_ack_max_id: the
  // highest email_bounces.id that has already triggered an auto-pause, so a
  // bounce Daniel has seen and cleared the pause for does not re-pause the
  // lane on the next tick. No row = unpaused (same default as gårdssalg).
  //
  // rfb_marketing_send_ledger — one row per recipient the daily job has
  // attempted, written BEFORE the email is handed to the transport
  // (status 'reserved') and resolved afterwards to:
  //   sent     — the transport accepted it;
  //   unknown  — the transport was invoked but did not confirm (e.g. the
  //              connection dropped after DATA): possibly delivered;
  //   refused  — a compose guard refused it before the transport;
  //   failed   — it failed before the transport (safe to retry).
  // It is the job's own restart-safe, AT-MOST-ONCE memory: 'reserved',
  // 'sent' and 'unknown' all count toward today's budget and block the
  // address (and the agent) for the cooldown window; UNIQUE(day,
  // recipient_email) makes a second attempt at the same address on the same
  // UTC day impossible at the database level.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rfb_marketing_lane_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        paused INTEGER NOT NULL DEFAULT 0,
        changed_at TEXT,
        changed_by TEXT,
        reason TEXT,
        bounce_ack_max_id INTEGER,
        microsoft_hold INTEGER NOT NULL DEFAULT 1,
        microsoft_hold_changed_at TEXT,
        microsoft_hold_changed_by TEXT
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS rfb_marketing_send_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        day TEXT NOT NULL,
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        recipient_email TEXT NOT NULL,
        touch TEXT NOT NULL,
        subject_variant TEXT,
        template TEXT,
        status TEXT NOT NULL DEFAULT 'reserved'
          CHECK (status IN ('reserved', 'sent', 'unknown', 'refused', 'failed')),
        reserved_at TEXT NOT NULL,
        updated_at TEXT,
        http_status INTEGER,
        thread_id TEXT,
        outbox_id TEXT,
        message_id TEXT,
        error TEXT,
        UNIQUE (day, recipient_email)
      )
    `);
    // template (dev-request 2026-12-13-oppfolgingstekster-uten-loftet-rfb-og-
    // opplevagent-runde-2-3): the template id the job rendered for this row,
    // written at reservation. NULL on every row from before the column existed
    // — services/rfb-outreach-promise.ts counts such a second touch as a
    // promise template (texts I/L were the only second touch then). Idempotent ALTER.
    const rfbLedgerCols = (db.prepare(`PRAGMA table_info(rfb_marketing_send_ledger)`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!rfbLedgerCols.includes("template")) {
      db.exec(`ALTER TABLE rfb_marketing_send_ledger ADD COLUMN template TEXT`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_rfb_marketing_send_ledger_recipient ON rfb_marketing_send_ledger(recipient_email)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_rfb_marketing_send_ledger_agent ON rfb_marketing_send_ledger(agent_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_rfb_marketing_send_ledger_day_status ON rfb_marketing_send_ledger(day, status)`);
  } catch (err) {
    console.error("Migration rfb_marketing_lane_state/rfb_marketing_send_ledger failed:", err);
  }

  // ─── S6 Microsoft hold (dev-request 2026-12-05-utsending-havner-i-
  // soppelpost-hos-microsoft) ─────────────────────────────────────────────
  // rfb_marketing_lane_state.microsoft_hold: the lane's switch for holding
  // cold outreach to Microsoft-hosted recipients (services/outreach-
  // microsoft-hold.ts). 1 = hold on (default; a missing row or NULL is also
  // on), 0 = off. microsoft_hold_changed_at/_by record who flipped it. The
  // gårdssalg lane has the same columns on experience_outreach_lane_state
  // (database/init-experiences.ts). Idempotent ALTERs.
  //
  // outreach_mx_provider_cache: who receives mail for a domain, by its MX
  // (provider 'microsoft' | 'other' | 'none'), cached 30 days. Shared by
  // both lanes (the gårdssalg lane reads it through getRfbDb()). Only
  // definitive answers are stored; a failed lookup is retried next run.
  try {
    const rfbLaneCols = (db.prepare(`PRAGMA table_info(rfb_marketing_lane_state)`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!rfbLaneCols.includes("microsoft_hold")) {
      db.exec(`ALTER TABLE rfb_marketing_lane_state ADD COLUMN microsoft_hold INTEGER NOT NULL DEFAULT 1`);
    }
    if (!rfbLaneCols.includes("microsoft_hold_changed_at")) {
      db.exec(`ALTER TABLE rfb_marketing_lane_state ADD COLUMN microsoft_hold_changed_at TEXT`);
    }
    if (!rfbLaneCols.includes("microsoft_hold_changed_by")) {
      db.exec(`ALTER TABLE rfb_marketing_lane_state ADD COLUMN microsoft_hold_changed_by TEXT`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS outreach_mx_provider_cache (
        domain TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('microsoft', 'other', 'none')),
        checked_at TEXT NOT NULL
      )
    `);
  } catch (err) {
    console.error("Migration microsoft_hold/outreach_mx_provider_cache failed:", err);
  }

  // ─── privacy_erasure_audit (dev-request 2026-10-12-slettefrist-
  // korrespondanse-og-oversettelser, slice C) ─────────────────────────
  // One row per APPLIED art. 17 erasure by POST /admin/privacy/erasure-by-email
  // (routes/admin-privacy-erasure.ts), written in the same transaction as the
  // DELETEs. Holds a keyed hash of the normalized address, never the address.
  // Insert-only; dry-runs write nothing. Purely additive.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS privacy_erasure_audit (
        id TEXT PRIMARY KEY,
        requested_at TEXT NOT NULL,
        actor TEXT NOT NULL,
        requested_by TEXT,
        email_hash TEXT NOT NULL,
        include_suppression INTEGER NOT NULL DEFAULT 0,
        counts_json TEXT NOT NULL,
        total_rows INTEGER NOT NULL
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_privacy_erasure_audit_hash ON privacy_erasure_audit(email_hash)`);
  } catch (err) {
    console.error("Migration privacy_erasure_audit failed:", err);
  }

  // ─── profile_ai_deliveries (dev-request 2026-10-14-med-i-ai-svar-per-profil, S1) ───
  // «Med i AI-svar»: how many times each profile was sent to an AI assistant,
  // per UTC day x channel (ai_page_list | ai_page_profile | mcp | a2a) x AI
  // (chatgpt | claude | perplexity | other | unknown). Daily sums only, no
  // session, IP or user agent; written in batches by profile-ai-deliveries.ts.
  // Additive; kept beyond the 60-day raw retention like traffic_history.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS profile_ai_deliveries (
        vertical_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        day TEXT NOT NULL,
        channel TEXT NOT NULL,
        ai_vendor TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        UNIQUE (vertical_id, profile_id, day, channel, ai_vendor)
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_profile_ai_deliveries_vertical_day ON profile_ai_deliveries(vertical_id, day)`);
  } catch (err) {
    console.error("Migration profile_ai_deliveries failed:", err);
  }

  // ─── confirmed_assistant_opens_daily + assistant_open_checks_daily
  // (dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut, F2.2) ───
  // Profile pages opened by an assistant for someone who asked, counted only
  // when the address is on the assistant's own published list. The first table
  // is per profile; the second says, per assistant and day, how many opens were
  // checked and with which outcome (confirmed | not_listed | no_list), without
  // any profile. Daily sums only: no IP, user agent or session. Written in
  // batches by confirmed-assistant-opens.ts. Additive; never pruned.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS confirmed_assistant_opens_daily (
        vertical_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        day TEXT NOT NULL,
        assistant TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (vertical_id, profile_id, day, assistant)
      );
      CREATE TABLE IF NOT EXISTS assistant_open_checks_daily (
        vertical_id TEXT NOT NULL,
        day TEXT NOT NULL,
        assistant TEXT NOT NULL,
        outcome TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (vertical_id, day, assistant, outcome)
      );
    `);
  } catch (err) {
    console.error("Migration confirmed_assistant_opens_daily failed:", err);
  }

  // ─── profile_ai_clicks (dev-request 2026-10-14-klikk-fra-ai-svar-per-profil, slice 2) ───
  // «Klikk fra AI-svar»: how many people came to each profile page from an AI
  // assistant's answer, per UTC day x AI (chatgpt | claude | perplexity |
  // gemini | copilot | other). Daily sums only, no IP, session, user agent or
  // URL; written in batches by profile-ai-clicks.ts. Additive.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS profile_ai_clicks (
        vertical_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        day TEXT NOT NULL,
        ai_vendor TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        UNIQUE (vertical_id, profile_id, day, ai_vendor)
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_profile_ai_clicks_vertical_day ON profile_ai_clicks(vertical_id, day)`);
  } catch (err) {
    console.error("Migration profile_ai_clicks failed:", err);
  }

  // ─── search_console_weekly (A2A dev-request 2026-10-16-gsc-bing-ai-rapporter, S6c) ───
  // Weekly numbers from Google Search Console and Bing Webmaster Tools per
  // domain (source gsc | bing; week = Monday YYYY-MM-DD; metric e.g. clicks,
  // impressions, sitemaps; dimension e.g. total, country:nor), upserted by
  // services/search-console-fetch.ts. Aggregates only, no secrets. Same DDL as
  // SEARCH_CONSOLE_WEEKLY_DDL there (a test compares them). Additive.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS search_console_weekly (
        domain TEXT NOT NULL,
        source TEXT NOT NULL,
        week TEXT NOT NULL,
        metric TEXT NOT NULL,
        dimension TEXT NOT NULL,
        value REAL NOT NULL,
        fetched_at TEXT NOT NULL,
        UNIQUE (domain, source, week, metric, dimension)
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_search_console_weekly_week ON search_console_weekly(week)`);
  } catch (err) {
    console.error("Migration search_console_weekly failed:", err);
  }

  // ─── ai_citation_results (A2A dev-request 2026-10-16-siteringspanel, S5a) ───
  // One row per ISO week (e.g. 2026-W43), engine and panel question: the cited
  // URLs and domains (JSON arrays), whether one is ours (hit_self), a ≤ 300-char
  // answer snippet and the cost; status ok | error | skipped_cost_cap. Written
  // by services/ai-citation/panel-runner.ts (behind AI_CITATION_PANEL_ENABLED).
  // No personal data, no secrets. Same DDL as AI_CITATION_RESULTS_DDL there (a
  // test compares them). Additive.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_citation_results (
        week TEXT NOT NULL,
        engine TEXT NOT NULL,
        prompt_id TEXT NOT NULL,
        vertical TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        cited_urls TEXT NOT NULL,
        cited_domains TEXT NOT NULL,
        hit_self INTEGER NOT NULL DEFAULT 0,
        answer_snippet TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        seen_urls TEXT,
        seen_self INTEGER,
        UNIQUE (week, engine, prompt_id)
      )
    `);
    // 2026-09-24-ai-sok-bli-svaret-rfb, B8: the pages the engine looked at, cited
    // or not (JSON array), and whether one is ours. NULL = not reported. Additive.
    const have = new Set((db.prepare(`PRAGMA table_info(ai_citation_results)`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!have.has("seen_urls")) db.exec(`ALTER TABLE ai_citation_results ADD COLUMN seen_urls TEXT`);
    if (!have.has("seen_self")) db.exec(`ALTER TABLE ai_citation_results ADD COLUMN seen_self INTEGER`);
  } catch (err) {
    console.error("Migration ai_citation_results failed:", err);
  }

  // ─── order_activation_links (dev-request 2026-10-21 live-go handlevogn-pilot,
  // skive 2 — aktiveringslenke) ─────────────────────────────────────────────
  // One row per admin-generated, HMAC-signed one-time activation link
  // (services/order-activation-link.ts). The token itself is never stored:
  // `id` is sha256(nonce) hex, `email_hash` the keyed hash of the registered
  // address the link was bound to. `used_at` is the single-use guard (a
  // conditional UPDATE … WHERE used_at IS NULL) and, with used_outcome /
  // used_ip_hash / used_user_agent / session_link_id, the usage log.
  // Additive; brand-new table.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS order_activation_links (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        email_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'admin',
        used_at TEXT,
        used_outcome TEXT,
        used_ip_hash TEXT,
        used_user_agent TEXT,
        session_link_id TEXT
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_order_activation_links_agent ON order_activation_links(agent_id)`);
  } catch (err) {
    console.error("Migration order_activation_links failed:", err);
  }

  // ─── claim_action_links (dev-request 2026-10-30-rfb-eierkrav-automatisk-
  // vurdering-og-ettklikk, slice C4 — signerte ett-klikks-lenker) ──────────
  // One row per admin-minted, HMAC-signed one-time link that approves,
  // rejects or revokes one owner claim (services/claim-action-link.ts). The
  // token itself is never stored: `nonce_hash` is sha256(nonce) hex. `used_at`
  // is the single-use guard (a conditional UPDATE … WHERE used_at IS NULL in
  // the same transaction as the claim decision); `used_result` records the
  // outcome. Additive; brand-new table.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS claim_action_links (
        id TEXT PRIMARY KEY,
        nonce_hash TEXT NOT NULL UNIQUE,
        claim_id TEXT NOT NULL,
        action TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'admin',
        used_at TEXT,
        used_result TEXT,
        duplicate_id TEXT
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_claim_action_links_claim ON claim_action_links(claim_id)`);
  } catch (err) {
    console.error("Migration claim_action_links failed:", err);
  }
  // Eierkrav D2 («Slå sammen og godkjenn» as a signed link): the sibling
  // profile a merge_approve link is bound to (NULL for every other action).
  // Additive and idempotent; existing rows keep NULL. A rollback leaves it in
  // place.
  try {
    db.exec(`ALTER TABLE claim_action_links ADD COLUMN duplicate_id TEXT`);
  } catch {
    // Column already exists — expected after first migration
  }

  // ─── product_import_runs / product_import_run_results (dev-request
  // 2026-10-21-rfb-produktimport-fra-egen-nettside, Skive 1) ──────────────
  // The dry-run measurement (POST /admin/product-import/dry-run, flag
  // PRODUCT_IMPORT_DRYRUN_ENABLED) stores its run and one row per measured
  // profile here — and NOWHERE else: no write to agent_knowledge or products.
  // `mode` is 'dry_run' for every Skive 1 row. Additive; brand-new tables.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_import_runs (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'dry_run',
        status TEXT NOT NULL DEFAULT 'running',
        params_json TEXT NOT NULL DEFAULT '{}',
        profiles_total INTEGER NOT NULL DEFAULT 0,
        profiles_done INTEGER NOT NULL DEFAULT 0,
        llm_call_cap INTEGER NOT NULL DEFAULT 0,
        llm_calls INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        finished_at TEXT,
        sample_json TEXT,
        resume_count INTEGER NOT NULL DEFAULT 0
      )
    `);
    // Round 2 (resume after a deploy): the run's profile list in processing
    // order, and how often it was resumed on boot. Additive, idempotent.
    const pirCols = db.prepare(`PRAGMA table_info(product_import_runs)`).all() as Array<{ name: string }>;
    if (!pirCols.some((c) => c.name === "sample_json")) {
      db.exec(`ALTER TABLE product_import_runs ADD COLUMN sample_json TEXT`);
    }
    if (!pirCols.some((c) => c.name === "resume_count")) {
      db.exec(`ALTER TABLE product_import_runs ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_import_run_results (
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT,
        website TEXT,
        is_owned INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        tier TEXT,
        product_count INTEGER NOT NULL DEFAULT 0,
        priced_count INTEGER NOT NULL DEFAULT 0,
        llm_calls INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        result_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (run_id, agent_id)
      )
    `);
  } catch (err) {
    console.error("Migration product_import_runs failed:", err);
  }

  // ─── product_import_runs (owner fetch) / product_import_candidates
  // (dev-request 2026-10-21-rfb-produktimport-fra-egen-nettside, Skive 3) ──
  // The owner button «Hent produkter fra nettsiden min» (flag
  // PRODUCT_IMPORT_ENABLED) logs one product_import_runs row per fetch with
  // mode 'owner_fetch' and the columns below (the profile, the outcome, the
  // new/changed/not-found counts at fetch time and, after «Publiser valgte»,
  // what was published/removed). Its candidates are staged in
  // product_import_candidates and NOWHERE else until the owner publishes:
  // never in agent_knowledge.products or products. Additive, idempotent.
  try {
    const ownerRunCols: Array<[string, string]> = [
      ["agent_id", "TEXT"],
      ["outcome", "TEXT"],
      ["tier", "TEXT"],
      ["count_new", "INTEGER NOT NULL DEFAULT 0"],
      ["count_changed", "INTEGER NOT NULL DEFAULT 0"],
      ["count_not_found", "INTEGER NOT NULL DEFAULT 0"],
      ["count_published", "INTEGER NOT NULL DEFAULT 0"],
      ["count_removed", "INTEGER NOT NULL DEFAULT 0"],
      ["published_by_owner", "INTEGER NOT NULL DEFAULT 0"],
      ["published_at", "TEXT"],
    ];
    const have = new Set(
      (db.prepare(`PRAGMA table_info(product_import_runs)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const [col, type] of ownerRunCols) {
      if (!have.has(col)) db.exec(`ALTER TABLE product_import_runs ADD COLUMN ${col} ${type}`);
    }
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_product_import_runs_agent_mode ON product_import_runs(agent_id, mode, created_at)`,
    );
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_import_candidates (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        name_norm TEXT NOT NULL,
        price_nok REAL,
        price_text TEXT NOT NULL DEFAULT '',
        unit TEXT,
        price_is_from INTEGER NOT NULL DEFAULT 0,
        price_excl_vat INTEGER NOT NULL DEFAULT 0,
        pack_size TEXT,
        tier TEXT NOT NULL,
        source_url TEXT,
        rules_json TEXT NOT NULL DEFAULT '[]',
        fetched_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        reject_reason TEXT,
        published_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_product_import_candidates_run ON product_import_candidates(run_id, position)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_product_import_candidates_agent ON product_import_candidates(agent_id)`);
  } catch (err) {
    console.error("Migration product_import_candidates failed:", err);
  }

  // ─── product_import outreach pre-extraction (Skive 3b-1) ────────────────
  // POST /admin/product-import/prepare (flag PRODUCT_IMPORT_OUTREACH_ENABLED)
  // logs one product_import_runs row per recipient with mode
  // 'outreach_prepare', the campaign slug and the prepare batch id; its
  // candidates carry the diff kind (new / changed / unchanged) and the old
  // price. Status 'eligible' / 'unchanged' / 'rejected' — never 'pending',
  // so the owner preview/publish (mode 'owner_fetch') never sees them.
  // Additive, nullable, idempotent.
  try {
    const addCols = (table: string, cols: Array<[string, string]>) => {
      const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      for (const [col, type] of cols) if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    };
    addCols("product_import_runs", [["campaign", "TEXT"], ["prepare_id", "TEXT"]]);
    addCols("product_import_candidates", [["diff_kind", "TEXT"], ["old_price_nok", "REAL"]]);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_product_import_runs_campaign ON product_import_runs(campaign, mode, created_at)`);
  } catch (err) {
    console.error("Migration product_import outreach columns failed:", err);
  }

  // ─── product_import_candidates.stock_status ─────────────────────────────
  // dev-request 2026-11-21-rfb-produktimport-lagerstatus-og-fullstendighet,
  // point 3: the site's stock status of a staged candidate ('in_stock' /
  // 'out_of_stock'; NULL = unknown or flag PRODUCT_IMPORT_STOCK_READ_ENABLED
  // off), applied when the owner publishes it. Additive, nullable, idempotent.
  try {
    const have = new Set((db.prepare(`PRAGMA table_info(product_import_candidates)`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!have.has("stock_status")) db.exec(`ALTER TABLE product_import_candidates ADD COLUMN stock_status TEXT`);
  } catch (err) {
    console.error("Migration product_import_candidates.stock_status failed:", err);
  }

  // ─── product_import_candidates.variant_names_json ───────────────────────
  // Same dev-request, point 2: the shop's variant names of a staged
  // candidate as a JSON array (≥ 2 names; NULL = none), shown on the
  // product as «Finnes i: …» once the owner publishes it. Additive,
  // nullable, idempotent.
  try {
    const have = new Set((db.prepare(`PRAGMA table_info(product_import_candidates)`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!have.has("variant_names_json")) db.exec(`ALTER TABLE product_import_candidates ADD COLUMN variant_names_json TEXT`);
  } catch (err) {
    console.error("Migration product_import_candidates.variant_names_json failed:", err);
  }

  // ─── product_import_ready_card_dismissed ─────────────────────────────────
  // dev-request 2026-11-29-rfb-varer-klare-ved-forste-innlogging, slice 2: «Ikke nå» on the
  // «Varene dine er hentet» card. One row per profile; run_id = the run the card showed, so a
  // newer run with suggestions brings the card back. Additive, idempotent.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_import_ready_card_dismissed (
        agent_id TEXT PRIMARY KEY,
        run_id TEXT,
        dismissed_at TEXT NOT NULL
      )
    `);
  } catch (err) {
    console.error("Migration product_import_ready_card_dismissed failed:", err);
  }

  // ─── product_import_outreach_events (Skive 3b-2) ────────────────────────
  // Append-only log per outreach recipient (flag PRODUCT_IMPORT_OUTREACH_ENABLED):
  // 'opened' (the signed landing link was opened; detail = the session state),
  // 'refetch_started' (the list was older than 7 days and an owner fetch was
  // started; run_id = that owner_fetch run) and 'confirmed' (count = products
  // published, in_stock = whether «på lager» was chosen). «Extracted» is the
  // 3b-1 product_import_runs row itself. Never read by products / profiles.
  // Additive, brand-new table, idempotent.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_import_outreach_events (
        id TEXT PRIMARY KEY,
        campaign TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        event TEXT NOT NULL,
        run_id TEXT,
        count INTEGER,
        in_stock INTEGER,
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_product_import_outreach_events_campaign ON product_import_outreach_events(campaign, agent_id, created_at)`,
    );
  } catch (err) {
    console.error("Migration product_import_outreach_events failed:", err);
  }

  // ─── product_auto_sync_state (Produktimport skive 4-1) ──────────────────
  // Weekly auto-sync of a verified owner's products from their own website
  // (flag PRODUCT_AUTO_SYNC_ENABLED, default off). One row per profile:
  // product_sync_mode ('off' | 'weekly'; a profile without a row is 'off'),
  // the consecutive lock/failure count, the last run / last success, the last
  // change summary (JSON) and the last lock reason; after 3 locks in a row the
  // job sets the mode back to 'off' with disabled_reason. Runs are logged in
  // product_import_runs with mode 'auto_sync'; new products wait there as
  // 'pending' candidates. Additive, brand-new table, idempotent.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_auto_sync_state (
        agent_id TEXT PRIMARY KEY,
        product_sync_mode TEXT NOT NULL DEFAULT 'off',
        consecutive_blocks INTEGER NOT NULL DEFAULT 0,
        last_run_at TEXT,
        last_run_id TEXT,
        last_success_at TEXT,
        last_change_summary TEXT,
        last_block_reason TEXT,
        disabled_reason TEXT,
        disabled_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_product_auto_sync_state_mode ON product_auto_sync_state(product_sync_mode, last_run_at)`);
  } catch (err) {
    console.error("Migration product_auto_sync_state failed:", err);
  }

  // ─── registration_confirmation_email_log (S1, 2026-11-10) ───────────────
  // One row per normalized (trim + lowercase) address that got the
  // self-registration confirmation mail; last_sent_at (ISO-8601 UTC) drives
  // the «at most one per address per 24 h» limit across restarts. Written only
  // after a successful send, and only while REGISTRATION_CONFIRMATION_EMAIL_
  // ENABLED is "true" (services/registration-confirmation.ts). Additive,
  // brand-new table, idempotent.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS registration_confirmation_email_log (
        email_normalized TEXT PRIMARY KEY,
        last_sent_at TEXT NOT NULL,
        last_agent_id TEXT,
        send_count INTEGER NOT NULL DEFAULT 1
      )
    `);
  } catch (err) {
    console.error("Migration registration_confirmation_email_log failed:", err);
  }

  // ─── owner_beta_enrollment (beta-for-alle S2, 2026-11-13) ───────────────
  // A2A dev-request 2026-11-09-rfb-eierverktoy-beta-for-alle. One row per
  // owner (vertical, agent_id): status active | opted_out | interested, the
  // beta terms version accepted, and ISO-8601 UTC timestamps. No e-mail or IP.
  // Read only while OWNER_BETA_MODE is offer/all (owner-features/
  // beta-enrollment.ts); every change also writes one owner_feature_audit row.
  // Additive, brand-new table, idempotent.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_beta_enrollment (
        vertical TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active','opted_out','interested')),
        opted_in_at TEXT,
        opted_out_at TEXT,
        terms_version TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (vertical, agent_id)
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_owner_beta_enrollment_status ON owner_beta_enrollment(vertical, status)`);
  } catch (err) {
    console.error("Migration owner_beta_enrollment failed:", err);
  }

  // ─── product_import_offer_dismissed (dev-request 2026-11-24-rfb-vareopphenting-til-alle-eiere, point 4) ──
  // One row per profile whose owner pressed «Ikke nå» on the offer card at the top of the portal. Additive,
  // brand-new table; INSERT OR IGNORE keeps it idempotent. dismissed_at is ISO-8601.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_import_offer_dismissed (
        agent_id TEXT PRIMARY KEY,
        dismissed_at TEXT NOT NULL
      )
    `);
  } catch (err) {
    console.error("Migration product_import_offer_dismissed failed:", err);
  }

  // ─── owner_get_started (dev-request 2026-11-29-eiersider-enklere-kom-i-gang-og-innstillinger, skive 1+2) ──
  // The «Kom i gang» card's own state per profile: dismissed_at («Lukk dette kortet») and ready_shown_at
  // («Du er klar» shown once). Written only by owner-ui/get-started.ts behind OWNER_SIMPLE_PAGES_ENABLED.
  // Additive, brand-new table; CREATE IF NOT EXISTS keeps it idempotent. Times are ISO-8601.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_get_started (
        agent_id TEXT PRIMARY KEY,
        dismissed_at TEXT,
        ready_shown_at TEXT
      )
    `);
  } catch (err) {
    console.error("Migration owner_get_started failed:", err);
  }

  // ─── rfb_stock_field_checks (dev-request 2026-11-30-rfb-gammelt-lager-om-oss-og-telefon-repareres, point 1) ──
  // The read-only stock count: one row per (RFB profile, field) the field
  // spot-check judged — outcome match | mismatch (+ mismatch_kind) |
  // unverifiable. value_hash is the sha256 of the stored value that was
  // checked, so a profile whose value changed since is a candidate again
  // (resume). Written only by services/rfb-stock-field-check.ts; no profile
  // table is ever written by that job. Additive, brand-new table, idempotent.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rfb_stock_field_checks (
        agent_id TEXT NOT NULL,
        field_name TEXT NOT NULL CHECK (field_name IN ('about','phone')),
        selection_reason TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('match','mismatch','unverifiable')),
        mismatch_kind TEXT,
        judge TEXT,
        value_hash TEXT NOT NULL,
        source_date TEXT,
        source_url TEXT,
        checked_url TEXT,
        matched_page_kind TEXT,
        reason TEXT,
        run_id TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, field_name)
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_rfb_stock_field_checks_outcome ON rfb_stock_field_checks(field_name, outcome)`);
    // Spec point 4 (AK2): repair bookkeeping for `about` rows with outcome
    // mismatch, written by the nightly content step (services/rfb-stock-
    // about-repair.ts). repair_status NULL (never attempted) | 'repaired' |
    // 'waiting'. Additive, nullable columns, idempotent.
    const have = new Set(
      (db.prepare(`PRAGMA table_info(rfb_stock_field_checks)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const [col, type] of [
      ["repair_status", "TEXT"],
      ["repair_reason", "TEXT"],
      ["repair_attempted_at", "TEXT"],
      ["repair_attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["repaired_at", "TEXT"],
      ["repair_run_id", "TEXT"],
    ] as const) {
      if (!have.has(col)) db.exec(`ALTER TABLE rfb_stock_field_checks ADD COLUMN ${col} ${type}`);
    }
  } catch (err) {
    console.error("Migration rfb_stock_field_checks failed:", err);
  }

  // ─── rfb_stock_about_names_person (dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, point 5) ──
  // Read-only stock count: one row per RFB profile — does the STORED about
  // name a private person (the about_names_person rule of
  // services/about-text-guard.ts)? outcome names_person | clean | empty;
  // source = the about text's recorded source; matched_names = how many
  // distinct names (the names themselves are never stored). Written only by
  // services/rfb-stock-about-names-person.ts, which never writes a profile.
  // Additive, brand-new table, idempotent.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rfb_stock_about_names_person (
        agent_id TEXT PRIMARY KEY,
        outcome TEXT NOT NULL CHECK (outcome IN ('names_person','clean','empty')),
        source TEXT NOT NULL,
        matched_names INTEGER NOT NULL DEFAULT 0,
        run_id TEXT NOT NULL,
        checked_at TEXT NOT NULL
      )
    `);
  } catch (err) {
    console.error("Migration rfb_stock_about_names_person failed:", err);
  }

  // ─── enrichment_write_pause_exceptions (dev-request "stikkprøven leser kildesiden og pause på ferske skrivinger", B5) ──
  // One row per write that passed a live RFB enrichment write pause as the
  // one narrow exception: an `about` in the stock count's repair queue
  // replaced by the nightly content step (services/rfb-write-pause-repair-
  // exception.ts). Written inside the write's own transaction. Additive,
  // brand-new table, idempotent.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS enrichment_write_pause_exceptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        vertical TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        field_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        run_id TEXT,
        old_value_hash TEXT NOT NULL,
        pause_reason TEXT,
        created_at TEXT NOT NULL
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_enrichment_write_pause_exceptions_run ON enrichment_write_pause_exceptions(run_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_enrichment_write_pause_exceptions_agent ON enrichment_write_pause_exceptions(agent_id)`);
  } catch (err) {
    console.error("Migration enrichment_write_pause_exceptions failed:", err);
  }

  // ─── contact_form_survey_runs / contact_form_survey_results (dev-request
  // 2026-10-03-rfb-kontaktskjema-henvendelser, slice 2: kartlegging) ───────
  // The contact-form survey (POST /admin/contact-form-survey, switch
  // RFB_CONTACT_FORM_SURVEY_ENABLED, services/contact-form-survey.ts) stores
  // its runs and one row per checked producer here — and NOWHERE else: agents,
  // agent_knowledge and the CRM are only read. No column holds an e-mail
  // address (every stored string is redacted). Additive; brand-new tables.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS contact_form_survey_runs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'running',
        params_json TEXT NOT NULL DEFAULT '{}',
        candidates_total INTEGER NOT NULL DEFAULT 0,
        candidates_done INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        finished_at TEXT
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS contact_form_survey_results (
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT,
        website TEXT,
        outcome TEXT NOT NULL,
        own_host TEXT,
        pages_fetched INTEGER NOT NULL DEFAULT 0,
        forms_found INTEGER NOT NULL DEFAULT 0,
        own_site_forms INTEGER NOT NULL DEFAULT 0,
        captcha INTEGER NOT NULL DEFAULT 0,
        usable INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        result_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (run_id, agent_id)
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_contact_form_survey_results_agent ON contact_form_survey_results(agent_id)`);
  } catch (err) {
    console.error("Migration contact_form_survey failed:", err);
  }

  // ─── profile_requests («Produsentløftet» P4, A2A dev-request 2026-12-15-
  // produsentloftet-p4-sjekk-og-lavere-terskel-inn) ──────────────────────
  // The queue behind «Vi lager profilen for deg» and «Tips oss om en
  // produsent» (services/profile-requests.ts). Additive; a brand-new table.
  // A tip has no column about the person who sent it, and a request's
  // reply_email is NULL once the row is closed (both are CHECK constraints).
  try {
    (require("../services/profile-requests") as typeof import("../services/profile-requests")).ensureProfileRequestsTable(db);
    // P4-1: one number per day for the check on /selger (AK7). Nothing about who checked.
    db.exec(`CREATE TABLE IF NOT EXISTS ai_sjekk_daily (day TEXT PRIMARY KEY, checks INTEGER NOT NULL DEFAULT 0)`);
  } catch (err) {
    console.error("Migration profile_requests failed:", err);
  }

  // ─── rfb_sidemaaling_daily (A2A dev-request 2026-12-22-rfb-nye-forsider-
  // kjopere-og-produsenter, S5 part 3) ───────────────────────────────────
  // Numbers per day from the two new pages: 3D or still picture, and how soon
  // the page could be used. Additive; nothing about who visited.
  try {
    (require("../services/rfb-sidemaaling") as typeof import("../services/rfb-sidemaaling")).ensureSidemaalingTable(db);
  } catch (err) {
    console.error("Migration rfb_sidemaaling_daily failed:", err);
  }

  // rfb_veien_dit_daily (A2A dev-request 2026-12-25-veien-dit-kart-paa-profilene, S3a): how often «Veien dit» is
  // opened on a profile and left for Google Maps, per day. Additive; nothing about who, and no position.
  try {
    (require("../services/rfb-veien-tall") as typeof import("../services/rfb-veien-tall")).ensureVeienTallTable(db);
  } catch (err) {
    console.error("Migration rfb_veien_dit_daily failed:", err);
  }

  // ─── S3 of 2026-10-09-rfb-grunnmur-wal-backup-fts-spillbok ──────────────
  // agents_name_fts (FTS5 trigram over agents.name) + its three sync triggers,
  // populated here only when empty or out of step with agents (one INSERT …
  // SELECT; measured ~12 ms for 2,000 rows, ~130 ms for 20,000, file DB with
  // a cold page cache; otherwise two COUNT(*)s, < 1 ms at 2,000 rows).
  // Last in initSchema so every agents column migration above has run first.
  // Never throws; without FTS5 the name search keeps using the full scan.
  try {
    ensureAgentsNameFts(db);
  } catch (err) {
    console.error("Migration agents_name_fts failed:", err);
  }
}

export function closeDb(): void {
  if (db) {
    db.close();
  }
}
