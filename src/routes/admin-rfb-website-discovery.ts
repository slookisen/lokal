// ─── POST /admin/rfb-website-discovery + GET /admin/rfb-website-review-queue ─
//
// dev-requests/2026-08-06-rfb-website-discovery-slice.md (interactive-session
// intake, per CLAUDE.md's "Dev-request intake" flow — L4 confirmed by Daniel
// same day). RFB has ~981 producer `agents` rows stuck in
// verification_status IN ('pending_verify','review_required') with no
// website on file (agent_knowledge.website blank) — without a website the
// enrichment/verification chain can never gather enough corroborating
// sources to promote them into the outreach-ready pool. This route is
// DISCOVERY + QUEUEING ONLY: for each candidate row, it guesses likely
// domain names from the producer's own name (gardssalgWebsiteCandidateHosts,
// services/experience-store.ts — one of the few pure, DB-independent helpers
// from the opplevagent/gårdssalg website-discovery mechanism that is safe to
// reuse directly by import; everything else here — fetch, host exclusion,
// shared-host guard — is a fresh, RFB-scoped re-implementation, NOT a call
// into opplevelser.ts, per the dev-request's explicit scoping instruction),
// fetches each candidate, and verifies the page is really that producer's
// site (org_nr / name / place evidence, gardssalgWebsiteEvidenceMatch)
// before proposing it.
//
// This route NEVER writes agent_knowledge.website or any other pre-existing
// column — the ONLY write it ever performs is an INSERT/upsert into the new
// `agents_website_review_queue` table, lazily created by
// ensureRfbWebsiteReviewQueueTable() below (mirrors ensureFindingsTable,
// services/search-enrich-sweep.ts — src/database/init.ts is out of scope for
// this slice and is never touched), status 'pending'. "dry-run" framing does
// not apply here the way it does to the
// gårdssalg sibling route: there is no live field this route could apply a
// change to even if it wanted to — queueing a reversible proposal (fully
// undone via `DELETE FROM agents_website_review_queue`) is the entire
// effect, every call. Approval/apply (writing agent_knowledge.website from a
// queued, human-approved candidate) is explicitly out of scope for this
// slice — a future slice, mirroring POST /admin/agents/org-nr-review-approve.
//
// Target cohort mirrors POST /admin/agents/org-nr-backfill's scoping exactly
// (admin-agents.ts, dev-request 2026-07-26-rfb-outreach-tilsig-
// blokkerdiagnose-og-orgnr) — the SAME 959/981-agent RFB cohort this route's
// sibling slice already measured: role='producer', COALESCE(vertical_id,
// 'rfb')='rfb'. Real column names (verified against src/database/init.ts,
// never guessed): `website`/`verification_status`/`postal_code`/`address`/
// `phone` live on `agent_knowledge` (agent_id FK), NOT on `agents` —
// `agents` itself only carries `org_nr` (added by ALTER, PR org-nr-gate) and
// `city` (no separate kommune/poststed column exists on this table, so
// `agents.city` is used as the evidence target's `kommune`).
//
// Auth: X-Admin-Key header (requireAdmin), same pattern as every other admin
// route file in this codebase (e.g. admin-agents.ts, admin-dental-hjemmeside-
// cleanup.ts) — deliberately re-defined locally rather than imported; no
// admin route file in this codebase shares that function via import.

import { Router, Request, Response } from "express";
import { v4 as uuid } from "uuid";
import { getDb } from "../database/init";
import {
  gardssalgWebsiteCandidateHosts,
  gardssalgPageText,
  gardssalgWebsiteEvidenceMatch,
  gardssalgWebsiteSearchQuery,
  gardssalgWebsiteSearchCandidateHosts,
} from "../services/experience-store";
import { fetchPage, DEFAULT_FETCH_TIMEOUT_MS } from "../services/fetch-page";
import { renderPage, shouldEscalateToRender } from "../services/render-page";
// Grep 4d fix-up (review finding 3): reuse the existing punycode decoder +
// Norwegian transliterator -- read-only reuse, not reimplemented -- for the
// IDN-host marker-check normalization in rfbWdPageReferencesOwnHost below.
import { decodePunycodeLabel, transliterateNorwegian } from "../services/cross-source-validator";
import { braveSearch, pageLooksLikeThemeSpam, type BraveResult } from "../services/search-enrich";
import { mergeFieldProvenance } from "./admin-knowledge";
import { catalogHiddenIdExclusionSql } from "../services/agent-visibility";
// dev-request 2026-08-20-enrichment-write-pause-mekanisk-gjerde — the
// mechanical fence. `getDb` is passed as a THUNK (never `getDb()`) so a
// getDb() that throws fails closed as a 423 instead of escaping as a 500.
import {
  assertEnrichmentWriteAllowedForAgentsOrThrow,
  ENRICHMENT_WRITE_PAUSE_HTTP_STATUS,
  enrichmentWritePauseBlockForAgents,
  sendEnrichmentWritePausedIfPaused,
} from "../services/enrichment-write-pause";
// Grep 3 slice 2 (dev-request 2026-08-24-grep3-website-judge-tier): the
// SHARED LLM-judge + deterministic-backstop module (src/services/
// contact-candidate-judge.ts) — reused as-is, NOT reimplemented, for the
// new POST /admin/rfb-website-review-judge route below. That module's
// `fieldType: "website"` branch already exists (dev-request 2026-08-22-
// rfbweb-about-guard) and is generic; this is simply its third call site.
import {
  classifyContactCandidateDefect,
  judgeContactCandidate,
  type ContactCandidateJudgeVerdict,
} from "../services/contact-candidate-judge";

// ─── agents_website_review_queue (lazy, ensureXTable pattern) ──────────────
//
// src/database/init.ts is out of scope for this slice — mirrors
// ensureFindingsTable (services/search-enrich-sweep.ts) exactly: a
// CREATE TABLE IF NOT EXISTS run from inside this route file, called at the
// top of each handler (same call-site convention as admin-search-enrich.ts's
// `const db = getDb(); ensureFindingsTable(db);`) so the table is guaranteed
// to exist on a fresh main checkout without any edit to init.ts.
// agent_id is UNIQUE — this route re-runs "refresh, don't pile up" (a repeat
// discovery call for an already-queued agent replaces its pending proposal
// via ON CONFLICT(agent_id), never accumulates duplicates).
export function ensureRfbWebsiteReviewQueueTable(db: ReturnType<typeof getDb>): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents_website_review_queue (
      id             TEXT PRIMARY KEY,
      agent_id       TEXT NOT NULL UNIQUE,
      agent_name     TEXT,
      candidate_url  TEXT NOT NULL,
      final_url      TEXT,
      evidence       TEXT,
      confidence     REAL,
      reason         TEXT,
      batch_id       TEXT,
      status         TEXT NOT NULL DEFAULT 'pending',
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_website_review_queue_status ON agents_website_review_queue(status)`);

  // Additive migration: `existing_url` (nullable) was added for the
  // "aggregator_replace" discovery mode, which needs to record the
  // producer's CURRENT (aggregator/directory) website alongside the newly
  // proposed candidate — the "blank" mode leaves this column NULL, since
  // there was never a prior website to record. SQLite has no
  // `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so this is guarded by
  // checking PRAGMA table_info first, making the migration idempotent
  // across repeated calls (this function runs at the top of every handler).
  const existingCols = db.prepare(`PRAGMA table_info(agents_website_review_queue)`).all() as Array<{ name: string }>;
  if (!existingCols.some((c) => c.name === "existing_url")) {
    db.exec(`ALTER TABLE agents_website_review_queue ADD COLUMN existing_url TEXT`);
  }
}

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

// Batch/limit convention: task instructions point at GS_WD_HARD_CAP-style
// caps (opplevelser.ts) — that family runs 30-48 depending on the
// endpoint's own total-cohort size. This route's cohort (~981 RFB producer
// agents) is closer in scale to admin-agents.ts's own org-nr-backfill
// sibling (AGENTS_ORGNR_BACKFILL_DEFAULT_LIMIT=25 / MAX_LIMIT=100) than to
// gårdssalg's 48-74-total-provider cohort, but the dev-request explicitly
// named the 30-48 GS_WD range, so this route takes the top of that named
// range (48) rather than the RFB-sibling's 100 — each call also performs a
// live network fetch per candidate host, unlike org-nr-backfill's DB/Brreg
// lookups, so keeping the per-call cap smaller bounds wall-clock cost too.
export const RFB_WD_DEFAULT_LIMIT = 25;
export const RFB_WD_HARD_CAP = 48;

const RFB_WD_USER_AGENT = "Lokal-RFB-WebsiteDiscovery/1.0";

// ─── Headless-render fallback (dev-request 2026-08-14-rfb-wd-headless-
// fallback) ──────────────────────────────────────────────────────────────
//
// Daniel measured 2026-08-13: 5/5 manually-checked website-discovery
// candidates were wrongly rejected `no_candidate_verified` even though the
// sites are real and live in a browser — the plain fetcher
// (services/fetch-page.ts) only ever sees the pre-script HTML, and a
// JS-built producer site (Wix/Squarespace-class) renders its actual content
// client-side, so evidence-matching against the raw fetch finds nothing to
// match against. services/render-page.ts (merged 2026-08-13, commits
// 8a51d85/f79ea4b) exists exactly for this: a headless-browser re-fetch of
// the SAME url, gated behind shouldEscalateToRender() so it only fires on
// pages that actually look like a JS shell (big + scripted + near-empty
// visible text), never on every miss.
//
// Flag-gated, default OFF — mirrors this codebase's existing boolean-env-
// flag idiom exactly (grep `process.env.\w+ === "true"`, e.g.
// admin-homepage-provenance-cohort.ts's HOMEPAGE_PARKING_DISABLED,
// admin-agents.ts's BRREG_VERIFY_ON_REGISTER). Unset/anything-other-than-
// the-literal-string-"true" = disabled = today's exact behaviour, zero
// regression risk — this is the "flag off = byte-identical to before" claim
// the dev-request makes.
function rfbWdHeadlessFallbackEnabled(): boolean {
  return process.env.RFB_WD_HEADLESS_FALLBACK_ENABLED === "true";
}

// Deliberately BELOW render-page.ts's own DEFAULT_RENDER_TIMEOUT_MS (20s).
// A single discovery call can walk up to RFB_WD_HARD_CAP (48) targets, each
// trying several name-guessed hosts before giving up, and the fallback can
// in principle fire more than once per call — a smaller per-render bound
// caps the worst-case wall-clock this still-rare, opt-in path can add to one
// batch without touching render-page.ts's own tested default (which other,
// future, non-batched callers may still want in full).
export const RFB_WD_RENDER_TIMEOUT_MS = 12_000;

// Short-term wall-clock mitigation (dev-request
// 2026-09-02-rfb-website-discovery-timeout-tier1-uten-url): the shared
// auto-select/agentIds loop below can try up to 10 tier-1 name-guessed
// hosts + 5 tier-2 (Brave) hosts PER TARGET via tryRfbWebsiteCandidateHost,
// and with RFB_WD_HEADLESS_FALLBACK_ENABLED=true in prod a single host
// attempt can cost up to ~44s worst case (10s fetch + 10s contamination
// retry + 12s headless render + 12s render retry). With 25-50 targets
// processed sequentially and no overall budget, one stubborn "no_website"
// target could alone burn multiple minutes, which is exactly what produced
// the observed 0-bytes/60s timeout at both limit=50 and limit=25.
// Long-term fix is parallelizing host attempts — explicitly out of scope
// for this mitigation (see the dev-request's own FUNN TIL OPPFØLGING).
//
// 15 s (was 30 s): a prod probe on 2026-11-06 (see BM_HARVEST_TIME_BUDGET_MS,
// admin-bm-producer-harvest.ts) showed the caller→route response window is
// ~30 s, not ~60 s, and a 30 s budget plus one in-flight host attempt (up to
// ~44 s) came back as HTTP 502 "upstream request failed". The budget now
// bounds the in-flight work too: a host attempt or a Brave search that is
// still running when the remaining budget is spent is abandoned (raced
// against the remaining budget, see raceRfbWdBudget) — its late result is
// ignored, it never writes or proposes anything, and the target lands in
// skipped_due_to_time_budget. Worst-case response ≈ budget + a small margin.
export const RFB_WD_TIME_BUDGET_MS = 15_000;

// Test-only injection point for the wall-clock used by the time-budget
// check above (mirrors __setRfbWdRenderPageImplForTesting /
// __setRfbWdSearchForTesting just below): production code always leaves
// this null and gets the real Date.now() — a test installs a deterministic
// override so budget-exceeded behavior can be exercised without actually
// waiting RFB_WD_TIME_BUDGET_MS of real wall-clock time.
let rfbWdNowForTesting: (() => number) | null = null;
export function __setRfbWdNowForTesting(fn: (() => number) | null): void {
  rfbWdNowForTesting = fn;
}
function effectiveRfbWdNowMs(): number {
  return rfbWdNowForTesting ? rfbWdNowForTesting() : Date.now();
}

/** Budget left (ms) for a run that started at `startedAt` (effectiveRfbWdNowMs clock). */
function rfbWdRemainingBudgetMs(startedAt: number): number {
  return RFB_WD_TIME_BUDGET_MS - (effectiveRfbWdNowMs() - startedAt);
}

const RFB_WD_ABANDONED: unique symbol = Symbol("rfb_wd_abandoned");

/**
 * Starts `startWork` and races it against `remainingMs` of real time (the remaining budget, read
 * from the injectable clock, so a test can make it short). Returns
 * RFB_WD_ABANDONED when the timer wins; the timer is always cleared. The
 * abandoned promise keeps running but its result (or rejection) is dropped —
 * callers must never act on it.
 */
async function raceRfbWdBudget<T>(startWork: () => Promise<T>, remainingMs: number): Promise<T | typeof RFB_WD_ABANDONED> {
  // No budget left: never start the work at all.
  if (remainingMs <= 0) return RFB_WD_ABANDONED;
  const work = startWork();
  // A late rejection after abandonment must not surface as an unhandled
  // rejection; a rejection that wins the race still reaches the caller.
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof RFB_WD_ABANDONED>((resolve) => {
    timer = setTimeout(() => resolve(RFB_WD_ABANDONED), remainingMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Per-call fallback counters, threaded through tryRfbWebsiteCandidateHost by
// mutable reference so both response shapes that call it (the external-
// candidates path and the auto-select/agentIds path) can report the same
// two numbers without a second code path to keep in sync.
// Exported (dev-request 2026-08-14-bm-fullhoest-katalogbred, slice 5) so
// admin-bm-producer-harvest.ts's apply-mode loop can thread its OWN
// fallback-counter accumulator through evaluateRfbWebsiteCandidate (below),
// same shared-across-the-whole-call convention this route's own external-
// candidates branch already uses — no behavior here is altered.
export interface RfbWdFallbackCounters {
  attempted: number;
  verified: number;
}

// Test-only injection point for renderPage (mirrors __setRfbCxRowDelayForTesting,
// admin-rfb-contact-extraction.ts): this codebase's esbuild/tsx toolchain
// compiles `import { renderPage } from ...` to a live binding that cannot be
// monkeypatched from OUTSIDE this module (see the file-header note in
// opplevelser-content-refresh-errors-by-persistence.test.ts) — a reference
// held INSIDE the module can still be swapped, though, same trick
// render-page.ts's own `renderImpl` option uses one level down. Production
// code always leaves this null and gets the real renderPage (and therefore
// the real, lazily-imported playwright-core — `renderer_unavailable`
// wherever it isn't installed, exactly as documented in render-page.ts).
let renderPageImplForTesting: typeof renderPage | null = null;
export function __setRfbWdRenderPageImplForTesting(impl: typeof renderPage | null): void {
  renderPageImplForTesting = impl;
}

// ─── injectable search seam for this route's own tier-2 (Brave Search)
// fallback leg ───────────────────────────────────────────────────────────
// Mirrors dentalWdSearchImpl/__setDentalWdSearchForTesting/
// effectiveDentalWdSearchImpl (admin-dental-hjemmeside-discovery.ts) exactly,
// adapted to rfb naming — that file is the primary template for this leg
// (see file header). Tier 2 is genuinely OPTIONAL in production (unlike
// tier 1's name-guessing, which always runs), so this override slot starts
// at null rather than at a real implementation. Production code never calls
// the setter; the real wiring lives in effectiveRfbWdSearchImpl() below,
// which is evaluated FRESH on every call (never cached at module-load
// time) — when a test override is set it always wins, otherwise production
// wires the real braveSearch(query, key, RFB_WD_SEARCH_MAX_CANDIDATES) when
// a Brave key is configured (BRAVE_API_KEY / BRAVE_SEARCH_API_KEY) or stays
// null — tier 2 silently skipped, tier 1's own result is used unchanged —
// when neither is set.
export type RfbWdSearchFn = (query: string) => Promise<BraveResult[]>;
let rfbWdSearchImpl: RfbWdSearchFn | null = null;
export function __setRfbWdSearchForTesting(impl: RfbWdSearchFn | null): void {
  rfbWdSearchImpl = impl;
}

// Mirrors DENTAL_WD_SEARCH_MAX_CANDIDATES's naming/role exactly — caps both
// the braveSearch `count` param and the number of hosts extracted from its
// results.
export const RFB_WD_SEARCH_MAX_CANDIDATES = 5;

function effectiveRfbWdSearchImpl(): RfbWdSearchFn | null {
  if (rfbWdSearchImpl) return rfbWdSearchImpl;
  const braveKey = process.env.BRAVE_API_KEY || process.env.BRAVE_SEARCH_API_KEY || "";
  return braveKey ? (query: string) => braveSearch(query, braveKey, RFB_WD_SEARCH_MAX_CANDIDATES) : null;
}

// ─── Local, RFB-scoped re-implementation of the aggregator/directory +
// social-media host exclusion opplevelser.ts's gardssalg website-discovery
// keeps as LOCAL (non-exported) helpers — deliberately re-implemented here
// rather than imported (see file header), mirroring the shape of
// isDirectoryOrAggregatorHost / gardssalgSocialMediaHostReason
// (cross-source-validator.ts / experience-store.ts) but kept small and
// scoped to what this route needs. Suffix-walks the host down to its eTLD+1
// so a subdomain (e.g. "m.facebook.com") still matches its family entry.
export const RFB_WD_SOCIAL_HOSTS: ReadonlySet<string> = new Set([
  "facebook.com",
  "instagram.com",
  "tiktok.com",
  "twitter.com",
  "x.com",
  "youtube.com",
  "linkedin.com",
  "pinterest.com",
  "snapchat.com",
]);

export const RFB_WD_DIRECTORY_HOSTS: ReadonlySet<string> = new Set([
  "1881.no",
  "gulesider.no",
  "proff.no",
  "brreg.no",
  "hanen.no",
  "hanen.com",
  "bondensmarked.no",
  "rekonorge.no",
  "reko.no",
  "lokalmat.no",
  "kortreistmat.no",
  "godtlokalt.no",
  "matprat.no",
  "matarena.no",
  "osteloypa.no",
  "visitnorway.no",
  "visitnorway.com",
  "tripadvisor.com",
  "yelp.com",
  "google.com",
  "google.no",
  "bing.com",
  "wikipedia.org",
]);

// Individually-known-bad hosts — NOT aggregators/directories (those live in
// RFB_WD_DIRECTORY_HOSTS above) and NOT social platforms (RFB_WD_SOCIAL_HOSTS)
// but specific producer-owned-looking domains independently confirmed to be
// hijacked, dead, or now belonging to a different entity than the RFB
// producer the domain name suggests. First entry: storbuktgard.no (Storbukt
// Gård — Balsfjord, agent 711c3807-17ab-4742-b13f-3c0162176a94) — its former
// site now 308-redirects to a spam site (correos.se.cemeterybook.com), per
// enrichment-reports/2026-08-10-hjemmesidejakt-pilot-20-rfb.md (row 12, §5
// F3) and the accompanying kandidater.json (slookisen/A2A, ~lines 205-219).
// This agent's agent_knowledge.website is currently blank (not wrongly set)
// — this entry is preventative, defense in depth, so no future
// discovery/verification pass can ever write this hijacked domain as the
// producer's own site even though today's evidence-match gate already
// happens to reject it independently.
export const RFB_WD_KNOWN_BAD_HOSTS: ReadonlySet<string> = new Set([
  "storbuktgard.no",
]);

// Exported (dev-request rfb-contact-extraction slice) so the sibling
// POST /admin/rfb-contact-extraction route (admin-rfb-contact-extraction.ts)
// can apply the SAME aggregator/social-media host exclusion to its own,
// differently-shaped cohort (rows that already have a website but a blank or
// DNS-dead contact_email) without re-implementing or drifting from this
// curated list. Export-only change — no behavior here is altered.
export function rfbWebsiteHostExclusionReason(host: string | null): string | null {
  if (!host) return null;
  const h = host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  const labels = h.split(".").filter(Boolean);
  if (labels.length < 2) return null;
  for (let i = 0; i + 2 <= labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    if (RFB_WD_SOCIAL_HOSTS.has(suffix)) return "social_media_host";
  }
  for (let i = 0; i + 2 <= labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    if (RFB_WD_DIRECTORY_HOSTS.has(suffix)) return "blocklisted_directory_domain";
  }
  for (let i = 0; i + 2 <= labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    if (RFB_WD_KNOWN_BAD_HOSTS.has(suffix)) return "known_hijacked_domain";
  }
  return null;
}

// Small, local host-from-URL helper (mirrors hostFromUrlLike's shape,
// cross-source-validator.ts, but re-implemented rather than imported — see
// file header). Used both for the initial candidate host and to re-check the
// FINAL host after a fetch follows a redirect.
function rfbWdHostFromUrl(raw: string): string | null {
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

interface RfbWdTargetRow {
  id: string;
  name: string;
  org_nr: string | null;
  city: string | null;
  postal_code: string | null;
  phone: string | null;
  address: string | null;
  website: string | null;
}

// Shared SELECT shape for both the auto-select batch and the agentIds
// override lookup — real column names verified against src/database/init.ts
// (website/verification_status/postal_code/address/phone live on
// agent_knowledge, joined by agent_id; org_nr/city live directly on agents).
// `a.umbrella_type IS NULL` mirrors the canonical Phase 5.11 A4.1 umbrella-
// agent exclusion verbatim (src/database/init.ts, outreach_ready_pool view,
// ~line 2081) — an umbrella/venue row (REKO-ring, Bondens marked/torg) can
// structurally never have its own producer website, so it should never have
// been a discovery candidate. Measured 2026-08-13
// (enrichment-reports/2026-08-13-websoek-jakt-wrong-contact-og-wilsgaard.md,
// Funn A): 64% of the then-current discovery queue (30/47) were such rows.
// dev-request 2026-11-01-rfb-kravflyt-tal-eiere-fra-e-post (AC6): the
// catalog_hidden test rows (the order fixture and the unclaimed claim-test
// fixture) are never selected — not by the batch modes, not by an agentIds
// override — so no website (and through it no harvested e-mail) is ever
// proposed for them. catalogHiddenIdExclusionSql, the verifier's own
// exclusion; "" (the exact SQL as before) when no row is hidden.
function rfbWdSelectSql(db: ReturnType<typeof getDb>, extraWhere: string): string {
  return `
    SELECT a.id AS id, a.name AS name, a.org_nr AS org_nr, a.city AS city,
           k.postal_code AS postal_code, k.phone AS phone, k.address AS address,
           k.website AS website
      FROM agents a
      JOIN agent_knowledge k ON k.agent_id = a.id
     WHERE a.role = 'producer'
       AND COALESCE(a.vertical_id, 'rfb') = 'rfb'
       AND a.umbrella_type IS NULL  /* Phase 5.11 A4.1: exclude umbrella agents from marketing outreach */${catalogHiddenIdExclusionSql(db, "a")}
       ${extraWhere}
  `;
}

// Pick strategy: ORDER BY RANDOM() (mirrors the getRelatedBySameCity /
// dental "recently-enriched" / marketplace "recently-enriched" precedent —
// grep `ORDER BY RANDOM()` in src/ — SQLite's native random ordering, no new
// helper needed) rather than oldest-first. Measured 2026-08-13
// (enrichment-reports/2026-08-13-websoek-jakt-wrong-contact-og-wilsgaard.md,
// Funn B): oldest-first concentrated the head of the queue on old
// Oslo-market-era rows, tanking the discovery hit-rate from 60% (random
// sample) to 6% (auto-select head). Deliberately scoped to THIS function
// only — selectRfbWebsiteReplacementTargets (aggregator_replace mode) keeps
// its own a.created_at ASC ordering untouched.
function selectRfbWebsiteDiscoveryTargets(db: ReturnType<typeof getDb>, limit: number): RfbWdTargetRow[] {
  return db
    .prepare(
      `${rfbWdSelectSql(db,
        `AND k.verification_status IN ('pending_verify','review_required')
         AND (k.website IS NULL OR TRIM(k.website) = '')`,
      )} ORDER BY RANDOM() LIMIT ?`,
    )
    .all(limit) as RfbWdTargetRow[];
}

// Request-body mode selector: "blank" (default, unchanged) targets producer
// rows with NO website on file; "aggregator_replace" targets a DIFFERENT
// cohort — rows that DO have a website, but that website is itself a
// directory/aggregator/social host (rfbWebsiteHostExclusionReason) rather
// than the producer's own real site. The host-exclusion check can't be
// expressed in SQL (it walks eTLD+1 suffixes against the curated sets), so
// this selects every non-blank-website row (same rfbWdSelectSql shape as the
// blank-mode selector) and filters/limits in application code — the cohort
// this route operates on (~981 RFB producer agents) is small enough that
// this costs nothing that matters. Never selects blank-website rows (the
// WHERE clause enforces that up front, same as the blank-mode selector's
// inverse).
function selectRfbWebsiteReplacementTargets(db: ReturnType<typeof getDb>, limit: number): RfbWdTargetRow[] {
  const rows = db
    .prepare(
      `${rfbWdSelectSql(db, `AND k.website IS NOT NULL AND TRIM(k.website) != ''`)} ORDER BY a.created_at ASC, a.id ASC`,
    )
    .all() as RfbWdTargetRow[];
  const out: RfbWdTargetRow[] = [];
  for (const r of rows) {
    const host = rfbWdHostFromUrl(r.website as string);
    if (host && rfbWebsiteHostExclusionReason(host)) {
      out.push(r);
      if (out.length >= limit) break;
    }
  }
  return out;
}

// agentIds override: scoped to role/vertical only (NOT the verification-
// status/blank-website filters) — mirrors getAgentOrgNrBackfillTarget's own
// override semantics (admin-agents.ts): an admin can force a lookup attempt
// on any RFB producer agent; already-has-a-website is still enforced, just
// reported as `already_has_website` rather than silently omitted.
function getRfbWebsiteDiscoveryTarget(db: ReturnType<typeof getDb>, agentId: string): RfbWdTargetRow | null {
  const row = db.prepare(`${rfbWdSelectSql(db, "AND a.id = @id")}`).get({ id: agentId }) as RfbWdTargetRow | undefined;
  return row ?? null;
}

// rfbWdSelectSql INNER JOINs agent_knowledge, so a producer with no knowledge
// row at all is invisible to this whole route — it 404s out of the external-
// candidate intake as `not_found` even though the agents row is a fully valid
// target. Measured 2026-08-13 (Bondens marked cross-match): 8 of 24 webless
// producers had no agent_knowledge row, i.e. a third of that cohort could
// never receive a website through the governed lever. Every agent_knowledge
// column except the PK is nullable or defaulted (database/init.ts), so the
// missing row is created EMPTY for an eligible producer and the evidence gate
// then decides on the merits. Only the external-candidate path calls this —
// auto-select SELECTs from knowledge state and has no candidate URL that
// would justify manufacturing rows.
function ensureKnowledgeRowForExternalCandidate(db: ReturnType<typeof getDb>, agentId: string): boolean {
  const eligible = db
    .prepare(
      `SELECT a.id AS id
         FROM agents a
        WHERE a.id = ?
          AND a.role = 'producer'
          AND COALESCE(a.vertical_id, 'rfb') = 'rfb'
          AND NOT EXISTS (SELECT 1 FROM agent_knowledge k WHERE k.agent_id = a.id)`,
    )
    .get(agentId) as { id: string } | undefined;
  if (!eligible) return false;
  db.prepare(`INSERT OR IGNORE INTO agent_knowledge (agent_id) VALUES (?)`).run(agentId);
  return true;
}

// Batch counterpart to ensureKnowledgeRowForExternalCandidate just above —
// same "knowledge-less rows are invisible to rfbWdSelectSql's INNER JOIN"
// reasoning, but for the auto-select/blank-mode path (dev-request
// 2026-08-22-rfb-website-email-selvforsyning, punkt 4b), which previously had
// no equivalent safety net. verification_status is set explicitly to
// 'pending_verify' (rather than left at the schema default 'unverified') so
// the row also clears rfbWdSelectSql's own
// `k.verification_status IN ('pending_verify','review_required')` filter —
// without that, the row would exist but still be invisible to the very
// SELECT this function exists to unblock. Returns the number of rows
// actually inserted.
// `a.umbrella_type IS NULL` mirrors rfbWdSelectSql's own umbrella-agent
// exclusion (see that function's doc comment above, ~line 329) — without it
// this batch-insert manufactures pending_verify agent_knowledge rows for
// umbrella/venue agents too, pulling them into the platform-wide verifier
// sweep's pending_verify cohort even though they can structurally never have
// a producer website.
function ensureRfbKnowledgeRowsForAutoSelectCohort(db: ReturnType<typeof getDb>): number {
  return db
    .prepare(
      `INSERT OR IGNORE INTO agent_knowledge (agent_id, verification_status)
       SELECT a.id, 'pending_verify' FROM agents a
        WHERE a.role = 'producer'
          AND COALESCE(a.vertical_id, 'rfb') = 'rfb'
          AND a.umbrella_type IS NULL
          AND NOT EXISTS (SELECT 1 FROM agent_knowledge k WHERE k.agent_id = a.id)`,
    )
    .run().changes;
}

// All hosts already carried by some OTHER agent's live agent_knowledge.website
// — a candidate landing on one of these is never this row's own site (mirrors
// gardssalgSharedHostCounts' role, re-implemented locally per the file
// header's scoping instruction). Exported (slice 5) so
// admin-bm-producer-harvest.ts's apply-mode loop can build the SAME
// existingHosts snapshot evaluateRfbWebsiteCandidate expects, once per call,
// rather than re-implementing this query — ground-rule "export, don't
// duplicate".
export function rfbWdExistingWebsiteHosts(db: ReturnType<typeof getDb>): Set<string> {
  const rows = db
    .prepare(`SELECT website FROM agent_knowledge WHERE website IS NOT NULL AND TRIM(website) != ''`)
    .all() as Array<{ website: string }>;
  const hosts = new Set<string>();
  for (const r of rows) {
    const h = rfbWdHostFromUrl(r.website);
    if (h) hosts.add(h);
  }
  return hosts;
}

// Exported (slice 5, see RfbWdFallbackCounters note above) — needed for
// evaluateRfbWebsiteCandidate's/RfbWdCandidateOutcome's own signatures.
export interface RfbWdEvidence {
  org_nr_found: boolean;
  name_found: boolean;
  place_found: boolean;
  phone_found: boolean;
  address_found: boolean;
  postnr_found: boolean;
  verified: boolean;
}

export interface RfbWdHit {
  host: string;
  finalUrl: string;
  evidence: RfbWdEvidence;
}

// Tries ONE candidate host: pre-fetch exclusion (social/directory + shared-
// host-in-catalog + shared-host-already-proposed-this-batch) -> fetch
// (services/fetch-page.ts's shared, already-SSRF-guarded, classified fetcher
// — reused rather than reinvented, per the dev-request's own "check for a
// shared fetch-with-timeout helper before reinventing one" instruction; this
// module is explicitly the shared fetcher for "every enrichment pipeline
// (rfb, dental, experiences)", not an opplevagent-vertical file, so importing
// it does not violate the "don't call into opplevelser.ts" scoping rule) ->
// final-host re-check after any redirect -> ownership-evidence match.
// Shared "final host after a redirect" exclusion re-check — used after BOTH
// a plain-fetch redirect and (headless fallback) a render redirect, so the
// two paths can never drift apart. Pushes the rejection reason into
// excludedHere and returns true when the host must be rejected.
function rfbWdCheckFinalHostExclusion(
  finalHost: string,
  existingHosts: Set<string>,
  hostsProposedThisBatch: Set<string>,
  excludedHere: Array<{ host: string; reason: string }>,
): boolean {
  const finalReason = rfbWebsiteHostExclusionReason(finalHost);
  if (finalReason) {
    excludedHere.push({ host: finalHost, reason: finalReason });
    return true;
  }
  if (existingHosts.has(finalHost)) {
    excludedHere.push({ host: finalHost, reason: "host_already_in_use" });
    return true;
  }
  if (hostsProposedThisBatch.has(finalHost)) {
    excludedHere.push({ host: finalHost, reason: "host_already_proposed_this_batch" });
    return true;
  }
  return false;
}

// Grep 4d (dev-request 2026-08-22-rfb-website-email-selvforsyning, Pilot-
// FUNN 2026-08-22 P1): a lightweight, mechanical self-reference "content
// marker" check -- does the fetched HTML mention its own host ANYWHERE
// (<link rel="canonical">, og:url, absolute links, footer copyright text,
// <title>, etc. -- deliberately broad, since the goal is "does the page
// mention itself at all", not one specific tag format)? Guards against a
// proxy/cache returning a completely different site's content, which
// otherwise either false-positive-matches as evidence or false-rejects as
// evidence_mismatch (masking the real cause) -- contamination measured in
// 4/10 research batches in the pilot. `host` is normalized the same "label"
// way gardssalgWebsiteCandidateHosts (services/experience-store.ts)
// already does for host variants: strip an optional "www." prefix, then
// take the second-level-domain label (everything before the first ".").
// Plain case-insensitive string .includes() only, deliberately no regex --
// avoid any regex-engine risk on attacker/scraper-controlled HTML.
export function rfbWdPageReferencesOwnHost(html: string, host: string): boolean {
  const bareHost = host.toLowerCase().replace(/^www\./, "");
  const label = bareHost.split(".")[0] || "";
  // Fail-OPEN when the normalized label is too short to safely match on
  // (bare IP, TLD-only edge case) -- conservative, avoids false
  // fetch_contaminated rejections on valid-but-unusual hostnames; the real
  // evidence-matching step downstream is still the actual gate.
  if (label.length < 3) return true;
  const htmlLower = html.toLowerCase();
  if (htmlLower.includes(label)) return true;
  // Grep 4d fix-up (review finding 3): a genuine IDN/punycode-registered
  // producer host (label starting "xn--", e.g. real in-production Norwegian
  // producers like svanøylaks.no) will essentially never appear as its raw
  // ACE string in the page's real Unicode HTML -- decode it to Unicode
  // first, and also check a Norwegian-transliterated ASCII variant (æ/ø/å ->
  // ae/oe/aa), since Norwegian registrants commonly render either form on
  // the page -- before concluding the marker is genuinely absent. Reuses
  // cross-source-validator.ts's existing decoder/transliterator (no
  // reimplementation); still .includes()-only, still no regex, still
  // preprocessing the label rather than changing the matching strategy.
  if (label.startsWith("xn--")) {
    const unicodeLabel = decodePunycodeLabel(label).toLowerCase();
    // decodePunycodeLabel fails safe by returning the input unchanged on
    // malformed/truncated input -- `unicodeLabel !== label` also guards
    // against re-checking the exact same raw string we already just missed.
    if (unicodeLabel !== label && unicodeLabel.length >= 3 && htmlLower.includes(unicodeLabel)) return true;
    const transliterated = transliterateNorwegian(unicodeLabel);
    if (transliterated !== unicodeLabel && transliterated.length >= 3 && htmlLower.includes(transliterated)) return true;
  }
  return false;
}

async function tryRfbWebsiteCandidateHost(
  host: string,
  evidenceTarget: Parameters<typeof gardssalgWebsiteEvidenceMatch>[1],
  existingHosts: Set<string>,
  hostsProposedThisBatch: Set<string>,
  tried: string[],
  excludedHere: Array<{ host: string; reason: string }>,
  fallbackCounters: RfbWdFallbackCounters,
): Promise<RfbWdHit | null> {
  const preReason = rfbWebsiteHostExclusionReason(host);
  if (preReason) {
    excludedHere.push({ host, reason: preReason });
    return null;
  }
  if (existingHosts.has(host)) {
    excludedHere.push({ host, reason: "host_already_in_use" });
    return null;
  }
  if (hostsProposedThisBatch.has(host)) {
    excludedHere.push({ host, reason: "host_already_proposed_this_batch" });
    return null;
  }

  tried.push(host);
  let result = await fetchPage(`https://${host}`, {
    userAgent: RFB_WD_USER_AGENT,
    timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
  });
  // Grep 4f (dev-request 2026-08-22-rfb-website-email-selvforsyning): the
  // site never answered at all -- distinct from `evidence_mismatch` below
  // (site answered, page just didn't carry matching evidence). `result.reason`
  // is fetch-page.ts's own truthful classifier (dns_not_found/timeout/http_404/
  // etc.), so this is a real, site-side diagnostic, not a guess.
  if (!result.ok) {
    excludedHere.push({ host, reason: `fetch_failed:${result.reason}` });
    return null;
  }
  // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-beskrivelser:
  // a candidate host that serves online-casino copy is a hijacked/lapsed
  // domain, never the producer's site — exclude it BEFORE the evidence match
  // and the LLM judge ever see it, so a squatter page that still carries the
  // old brand name in its title cannot be GODKJENT back onto the profile.
  if (pageLooksLikeThemeSpam(result.html)) {
    excludedHere.push({ host, reason: "theme_spam_page" });
    return null;
  }

  let finalHost = rfbWdHostFromUrl(result.finalUrl) || host;
  if (finalHost !== host) {
    if (rfbWdCheckFinalHostExclusion(finalHost, existingHosts, hostsProposedThisBatch, excludedHere)) {
      return null;
    }
  }

  // Grep 4d: content-marker guard against proxy/cache contamination -- see
  // rfbWdPageReferencesOwnHost's doc comment. Exactly ONE sequential
  // re-fetch of the SAME url on a miss, never a retry loop. If the retry
  // also fails the marker check (or fails outright), reject as
  // fetch_contaminated -- a third, distinct reason class from
  // fetch_failed:*/evidence_mismatch -- and never let the contaminated
  // content reach evidence matching or the review queue.
  if (!rfbWdPageReferencesOwnHost(result.html, finalHost)) {
    const retryResult = await fetchPage(`https://${host}`, {
      userAgent: RFB_WD_USER_AGENT,
      timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
    });
    if (!retryResult.ok) {
      excludedHere.push({ host: finalHost, reason: "fetch_contaminated" });
      return null;
    }
    // A redirect could differ between the two calls, so recompute finalHost
    // for the retry the same way the original fetch above does.
    const retryFinalHost = rfbWdHostFromUrl(retryResult.finalUrl) || host;
    // Grep 4d fix-up (review finding 1): the retry's OWN redirect target
    // needs the same dedup/exclusion re-check the ORIGINAL fetch's redirect
    // gets above (rfbWdCheckFinalHostExclusion) -- otherwise a retry that
    // happens to land on an already-in-use/already-proposed-this-batch/
    // excluded host could sail past the marker check below and reach the
    // review queue with none of this function's other dedup/exclusion
    // guards ever applied to it.
    if (retryFinalHost !== finalHost) {
      if (rfbWdCheckFinalHostExclusion(retryFinalHost, existingHosts, hostsProposedThisBatch, excludedHere)) {
        return null;
      }
    }
    if (!rfbWdPageReferencesOwnHost(retryResult.html, retryFinalHost)) {
      excludedHere.push({ host: retryFinalHost, reason: "fetch_contaminated" });
      return null;
    }
    // Retry passed the marker check: use ITS content/finalHost for
    // everything downstream -- the first, contaminated fetch is discarded,
    // never used as evidence.
    result = retryResult;
    finalHost = retryFinalHost;
  }

  const pageText = gardssalgPageText(result.html);
  const evidence = gardssalgWebsiteEvidenceMatch(pageText, evidenceTarget);
  if (evidence.verified) {
    return { host: finalHost, finalUrl: result.finalUrl, evidence };
  }

  // ── Headless-render fallback ──────────────────────────────────────────
  // Only for a page that (a) really did fetch, (b) really did fail plain
  // evidence-matching, and (c) really does look like a JS shell — never a
  // blanket retry of every miss. A genuinely unreachable host never reaches
  // here at all (the `!result.ok` return above already left).
  if (rfbWdHeadlessFallbackEnabled() && shouldEscalateToRender(result.html)) {
    fallbackCounters.attempted++;
    const renderFn = renderPageImplForTesting ?? renderPage;
    let rendered = await renderFn(`https://${finalHost}`, {
      userAgent: RFB_WD_USER_AGENT,
      timeoutMs: RFB_WD_RENDER_TIMEOUT_MS,
    });
    if (rendered.ok) {
      let renderedFinalHost = rfbWdHostFromUrl(rendered.finalUrl) || finalHost;
      if (renderedFinalHost !== finalHost) {
        if (rfbWdCheckFinalHostExclusion(renderedFinalHost, existingHosts, hostsProposedThisBatch, excludedHere)) {
          return null;
        }
      }

      // Grep 4d: same content-marker guard/one-retry pattern as the plain
      // fetch above -- "any fetch used as evidence" explicitly covers this
      // render-fallback path too, matching the same renderer-agnostic
      // discipline the evidence_mismatch fall-through below already
      // follows in this function.
      let renderMarkerOk = rfbWdPageReferencesOwnHost(rendered.html, renderedFinalHost);
      if (!renderMarkerOk) {
        const retryRendered = await renderFn(`https://${finalHost}`, {
          userAgent: RFB_WD_USER_AGENT,
          timeoutMs: RFB_WD_RENDER_TIMEOUT_MS,
        });
        if (!retryRendered.ok) {
          // Grep 4d fix-up (review finding 2): return immediately after this
          // push, matching the plain-fetch retry path above -- otherwise
          // execution falls through to this function's bottom, which pushes
          // a SECOND, contradictory evidence_mismatch entry for the same
          // rejected attempt.
          excludedHere.push({ host: renderedFinalHost, reason: "fetch_contaminated" });
          return null;
        }
        const retryRenderedFinalHost = rfbWdHostFromUrl(retryRendered.finalUrl) || finalHost;
        // Grep 4d fix-up (review finding 1): re-check the retry's OWN
        // redirect target against the same dedup/exclusion guard, mirroring
        // the plain-fetch retry fix above.
        if (retryRenderedFinalHost !== renderedFinalHost) {
          if (rfbWdCheckFinalHostExclusion(retryRenderedFinalHost, existingHosts, hostsProposedThisBatch, excludedHere)) {
            return null;
          }
        }
        renderMarkerOk = rfbWdPageReferencesOwnHost(retryRendered.html, retryRenderedFinalHost);
        if (!renderMarkerOk) {
          // Grep 4d fix-up (review finding 2): return immediately -- see the
          // comment on the !retryRendered.ok branch above.
          excludedHere.push({ host: retryRenderedFinalHost, reason: "fetch_contaminated" });
          return null;
        }
        // Retry passed the marker check: use ITS content/finalHost for
        // everything downstream -- the first, contaminated render is
        // discarded, never used as evidence.
        rendered = retryRendered;
        renderedFinalHost = retryRenderedFinalHost;
      }

      if (renderMarkerOk) {
        const renderedPageText = gardssalgPageText(rendered.html);
        const renderedEvidence = gardssalgWebsiteEvidenceMatch(renderedPageText, evidenceTarget);
        if (renderedEvidence.verified) {
          fallbackCounters.verified++;
          return { host: renderedFinalHost, finalUrl: rendered.finalUrl, evidence: renderedEvidence };
        }
      }
    }
    // !rendered.ok (including `renderer_unavailable` — this machine simply
    // cannot render, never a statement about the site) or render succeeded
    // but still didn't verify: fall through to the same `no candidate`
    // outcome as if no fallback had ever been attempted. Never a throw,
    // never a negative signal recorded against the producer.
  }

  // Grep 4f: the page DID answer (fetch, and — when attempted — render, both
  // succeeded) but never carried matching evidence. Deliberately generic and
  // non-renderer-specific even when a render attempt was involved, so a
  // machine-side `renderer_unavailable` can never surface as a signal about
  // the site (see the fall-through comment above this).
  excludedHere.push({ host: finalHost, reason: "evidence_mismatch" });
  return null;
}

/**
 * tryRfbWebsiteCandidateHost bounded by the remaining time budget. The
 * attempt gets PRIVATE tried/excluded/fallback-counter state, merged into the
 * caller's only when the attempt finished in time — so an abandoned attempt
 * that resolves later cannot change anything the caller reports or writes.
 * existingHosts/hostsProposedThisBatch are only read by the attempt (the
 * caller adds a host to hostsProposedThisBatch only for a hit it accepted).
 */
async function tryRfbWebsiteCandidateHostWithinBudget(
  host: string,
  evidenceTarget: Parameters<typeof gardssalgWebsiteEvidenceMatch>[1],
  existingHosts: Set<string>,
  hostsProposedThisBatch: Set<string>,
  tried: string[],
  excludedHere: Array<{ host: string; reason: string }>,
  fallbackCounters: RfbWdFallbackCounters,
  remainingMs: number,
): Promise<{ abandoned: true } | { abandoned: false; hit: RfbWdHit | null }> {
  const attemptTried: string[] = [];
  const attemptExcluded: Array<{ host: string; reason: string }> = [];
  const attemptCounters: RfbWdFallbackCounters = { attempted: 0, verified: 0 };
  const outcome = await raceRfbWdBudget(
    () =>
      tryRfbWebsiteCandidateHost(
        host,
        evidenceTarget,
        existingHosts,
        hostsProposedThisBatch,
        attemptTried,
        attemptExcluded,
        attemptCounters,
      ),
    remainingMs,
  );
  if (outcome === RFB_WD_ABANDONED) return { abandoned: true };
  tried.push(...attemptTried);
  excludedHere.push(...attemptExcluded);
  fallbackCounters.attempted += attemptCounters.attempted;
  fallbackCounters.verified += attemptCounters.verified;
  return { abandoned: false, hit: outcome };
}

function rfbWdConfidence(evidence: RfbWdEvidence): number {
  if (evidence.org_nr_found) return 1.0;
  if (evidence.phone_found) return 0.95;
  if (evidence.address_found || evidence.postnr_found) return 0.92;
  return 0.9; // name + place
}

// The ONLY write this route ever performs. Upsert-in-place on agent_id
// (UNIQUE) — "refresh, don't pile up", the same idiom this codebase already
// uses for agents_org_nr_review_queue / gardssalg_website_review_queue: a
// re-run of this route for an already-queued agent replaces its pending
// proposal rather than accumulating duplicates. Fully reversible — nothing
// else in this route or elsewhere reads this table yet (a future
// approve/apply slice would), and `DELETE FROM agents_website_review_queue`
// undoes every effect of every call.
// A row the judge closed as 'rejected' stays rejected (verdict kept in
// `reason`) when discovery re-proposes the SAME candidate_url — otherwise
// every re-discovery would reopen it and the judge would re-judge it daily.
// A different candidate_url is new evidence and reopens the row as 'pending'.
// (In SQLite every SET expression sees the row's OLD values, so the
// candidate_url comparison is against the stored URL.)
function upsertRfbWebsiteReviewQueue(
  db: ReturnType<typeof getDb>,
  entry: {
    agent_id: string;
    agent_name: string;
    candidate_url: string;
    final_url: string;
    evidence: RfbWdEvidence;
    confidence: number;
    batch_id: string;
    // "blank" mode omits both — default reason preserves today's row shape
    // exactly; existing_url stays NULL since there was no prior website.
    reason?: string;
    existing_url?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO agents_website_review_queue
       (id, agent_id, agent_name, candidate_url, final_url, evidence, confidence, reason, existing_url, batch_id, status, created_at, updated_at)
     VALUES (@id, @agent_id, @agent_name, @candidate_url, @final_url, @evidence, @confidence,
             @reason, @existing_url, @batch_id, 'pending', datetime('now'), datetime('now'))
     ON CONFLICT(agent_id) DO UPDATE SET
       agent_name = excluded.agent_name,
       candidate_url = excluded.candidate_url,
       final_url = excluded.final_url,
       evidence = excluded.evidence,
       confidence = excluded.confidence,
       reason = CASE
         WHEN agents_website_review_queue.status = 'rejected'
              AND agents_website_review_queue.candidate_url = excluded.candidate_url
         THEN agents_website_review_queue.reason
         ELSE excluded.reason END,
       existing_url = excluded.existing_url,
       batch_id = excluded.batch_id,
       status = CASE
         WHEN agents_website_review_queue.status = 'rejected'
              AND agents_website_review_queue.candidate_url = excluded.candidate_url
         THEN 'rejected'
         ELSE 'pending' END,
       updated_at = datetime('now')`,
  ).run({
    id: uuid(),
    agent_id: entry.agent_id,
    agent_name: entry.agent_name,
    candidate_url: entry.candidate_url,
    final_url: entry.final_url,
    evidence: JSON.stringify(entry.evidence),
    confidence: entry.confidence,
    reason: entry.reason ?? "website_discovery_candidate",
    existing_url: entry.existing_url ?? null,
    batch_id: entry.batch_id,
  });
}

// ─── evaluateRfbWebsiteCandidate (dev-request 2026-08-14-bm-fullhoest-
// katalogbred, slice 5) ─────────────────────────────────────────────────────
//
// Pure extraction of the external-candidate intake's per-item body below
// (originally inline in POST /rfb-website-discovery's `candidates` branch,
// ~L720-795 before this slice) — mechanical, zero behavior change: target
// lookup/knowledge-row-creation, already-has-website check, host resolution,
// tryRfbWebsiteCandidateHost's evidence-gating, and (on a verified hit)
// upsertRfbWebsiteReviewQueue — the SAME "review-kø, aldri auto-skriv"
// discipline every call into this route already followed. NEVER writes
// agent_knowledge.website or any other pre-existing column; the queue upsert
// is the only side effect, exactly as before. Exported so
// admin-bm-producer-harvest.ts's apply-mode loop can reuse this EXACT
// evidence-gating logic for its own `record.website` candidates via
// import — never a copy/paste, never a self-HTTP round-trip (ground rules).
//
// `existingHosts`/`hostsProposedThisBatch`/`fallbackCounters` are threaded
// by the CALLER across its whole batch (this route's own candidates branch
// builds them once per request, same as before this slice; the BM harvest
// route builds its own equivalents once per apply-mode call) — this function
// never constructs or resets them itself, so the shared-host-dedup guarantee
// is identical regardless of which caller drives it.
export type RfbWdCandidateOutcome =
  | {
      outcome: "proposed";
      agent_id: string;
      agent_name: string;
      candidate_url: string;
      final_url: string;
      evidence: RfbWdEvidence;
      confidence: number;
    }
  | {
      outcome: "rejected";
      agent_id: string;
      agent_name: string;
      reason: string;
      tried: string[];
      excluded: Array<{ host: string; reason: string }>;
    }
  | { outcome: "already_has_website"; agent_id: string; agent_name: string }
  | { outcome: "not_found"; agent_id: string };

// `reason` (dev-request 2026-08-22-rfb-website-email-selvforsyning) —
// additive optional 7th param, defaulting to the exact literal this
// function's only caller-so-far already hardcoded inline
// ("website_discovery_candidate_external"). Omitting it (every call site
// that existed before this dev-request) is byte-identical to before —
// this is the ONLY planned change to this shared function, kept additive
// per the same discipline this codebase already used for the digraph-
// folding precedent (2026-08-01-gardssalg-profilkomplett-og-soekbar-foer-
// outreach). Lets the new selvforsyning route tag its own Brreg-sourced
// candidates with a distinct queue `reason` (e.g. "brreg_register_candidate")
// so provenance shows WHICH intake produced a given queued row.
//
// `contactOverride` (same dev-request) — additive optional 8th param. This
// function has always hardcoded `mobil: null` in the evidenceTarget it
// builds below (see that literal a few lines down) even though
// gardssalgWebsiteEvidenceMatch (services/experience-store.ts) has accepted
// a separate `mobil` field on its `target` all along — RFB agents' own
// telefon/mobil were simply never threaded in from anywhere but `t.phone`.
// A caller holding BETTER contact evidence (e.g. Brreg's own registered
// telefon/mobil, which fetchBrregContact returns) can now pass it through
// here instead of settling for the row's own (possibly blank or stale)
// agent_knowledge.phone. `undefined` on either sub-field (the default,
// every existing call site) falls back to today's exact values
// (`t.phone`/`null`) — zero behavior change for the existing caller.
export async function evaluateRfbWebsiteCandidate(
  db: ReturnType<typeof getDb>,
  candidate: { agentId: string; url: string },
  existingHosts: Set<string>,
  hostsProposedThisBatch: Set<string>,
  fallbackCounters: RfbWdFallbackCounters,
  batchId: string,
  reason: string = "website_discovery_candidate_external",
  contactOverride?: { telefon?: string | null; mobil?: string | null; kommune?: string | null },
  budget?: { remainingMs: () => number },
): Promise<RfbWdCandidateOutcome> {
  let t = getRfbWebsiteDiscoveryTarget(db, candidate.agentId);
  if (!t && ensureKnowledgeRowForExternalCandidate(db, candidate.agentId)) {
    t = getRfbWebsiteDiscoveryTarget(db, candidate.agentId);
  }
  if (!t) {
    return { outcome: "not_found", agent_id: candidate.agentId };
  }
  if (t.website && t.website.trim() !== "") {
    return { outcome: "already_has_website", agent_id: t.id, agent_name: t.name };
  }

  const host = rfbWdHostFromUrl(candidate.url);
  if (!host) {
    return { outcome: "rejected", agent_id: t.id, agent_name: t.name, reason: "invalid_candidate_url", tried: [], excluded: [] };
  }

  const evidenceTarget = {
    orgNr: t.org_nr,
    navn: t.name,
    kommune: contactOverride?.kommune !== undefined ? contactOverride.kommune : t.city,
    poststed: null as string | null,
    telefon: contactOverride?.telefon !== undefined ? contactOverride.telefon : t.phone,
    mobil: contactOverride?.mobil !== undefined ? contactOverride.mobil : (null as string | null),
    adresse: t.address,
    postnummer: t.postal_code,
  };
  const tried: string[] = [];
  const excludedHere: Array<{ host: string; reason: string }> = [];
  let hit: RfbWdHit | null;
  if (budget) {
    // Only this route's external-candidates branch passes a budget: an
    // attempt still running when it is spent is abandoned — nothing is
    // queued from it, whenever it resolves.
    const attempt = await tryRfbWebsiteCandidateHostWithinBudget(
      host,
      evidenceTarget,
      existingHosts,
      hostsProposedThisBatch,
      tried,
      excludedHere,
      fallbackCounters,
      budget.remainingMs(),
    );
    if (attempt.abandoned) {
      return { outcome: "rejected", agent_id: t.id, agent_name: t.name, reason: "time_budget_exceeded", tried: [], excluded: [] };
    }
    hit = attempt.hit;
  } else {
    hit = await tryRfbWebsiteCandidateHost(
      host,
      evidenceTarget,
      existingHosts,
      hostsProposedThisBatch,
      tried,
      excludedHere,
      fallbackCounters,
    );
  }

  if (hit) {
    hostsProposedThisBatch.add(hit.host);
    let candidateUrl: string;
    try {
      const u = new URL(hit.finalUrl);
      candidateUrl = `${u.protocol}//${u.host.toLowerCase()}`;
    } catch {
      candidateUrl = `https://${hit.host}`;
    }
    const confidence = rfbWdConfidence(hit.evidence);
    upsertRfbWebsiteReviewQueue(db, {
      agent_id: t.id,
      agent_name: t.name,
      candidate_url: candidateUrl,
      final_url: hit.finalUrl,
      evidence: hit.evidence,
      confidence,
      batch_id: batchId,
      reason,
    });
    return {
      outcome: "proposed",
      agent_id: t.id,
      agent_name: t.name,
      candidate_url: candidateUrl,
      final_url: hit.finalUrl,
      evidence: hit.evidence,
      confidence,
    };
  }

  let rejectReason: string;
  if (excludedHere.length > 0) rejectReason = excludedHere[0].reason;
  else rejectReason = "no_candidate_verified";
  return { outcome: "rejected", agent_id: t.id, agent_name: t.name, reason: rejectReason, tried, excluded: excludedHere };
}

// ─── findRfbWebsiteForUnregisteredCandidate (dev-request 2026-11-29-
// discovery-oftere-og-kravgjennomgang, slice 2b / K9) ─────────────────────────
//
// The same two-tier search this route's auto-select loop runs per target —
// tier 1 the name-guessed hosts (gardssalgWebsiteCandidateHosts), tier 2 one
// Brave search (gardssalgWebsiteSearchQuery, only on a tier-1 miss, only when
// a search impl is wired: a Brave key or __setRfbWdSearchForTesting) — and
// every host through the SAME tryRfbWebsiteCandidateHostWithinBudget (host
// exclusions, shared-host guards, contamination guard, evidence match), but
// for a candidate that is NOT a registered agent (a stored Brreg hit). It
// writes NOTHING: no agent_knowledge row, no review-queue row; the caller
// stores the result on its own candidate row.
//
// Evidence bar (the discovery routine's Step 2c item 3): the page must show
// the org.nr, or the name AND the place (kommune/poststed). The target passes
// no phone, address or postnr, so gardssalgWebsiteEvidenceMatch can only
// verify on those two branches; the hit is re-checked here as well.
//
// `remainingMs` is the caller's budget, read before every host attempt and
// before the search; an in-flight attempt or search still running when it
// runs out is abandoned — the outcome is then `abandoned` and nothing is
// concluded about the candidate.
export type RfbWdUnregisteredSearchOutcome =
  | { outcome: "found"; host: string; final_url: string; candidate_url: string; evidence: RfbWdEvidence; search_attempted: boolean }
  | {
      outcome: "not_found";
      reason: string;
      tried: string[];
      excluded: Array<{ host: string; reason: string }>;
      search_attempted: boolean;
    }
  | { outcome: "abandoned"; search_attempted: boolean };

/** True when evidence meets Step 2c item 3: org.nr, or name AND place. */
export function rfbWdEvidenceHasNameAndPlace(e: RfbWdEvidence): boolean {
  return e.org_nr_found || (e.name_found && e.place_found);
}

export async function findRfbWebsiteForUnregisteredCandidate(
  target: {
    name: string;
    orgNr: string | null;
    kommune: string | null;
    poststed: string | null;
    /** Hosts to try before the name-guessed ones (the domain of the business's own e-mail). Same evidence bar. */
    hintHosts?: readonly string[];
  },
  ctx: {
    existingHosts: Set<string>;
    hostsProposedThisBatch: Set<string>;
    fallbackCounters: RfbWdFallbackCounters;
    remainingMs: () => number;
  },
): Promise<RfbWdUnregisteredSearchOutcome> {
  const evidenceTarget = {
    orgNr: target.orgNr,
    navn: target.name,
    kommune: target.kommune,
    poststed: target.poststed,
    telefon: null as string | null,
    mobil: null as string | null,
    adresse: null as string | null,
    postnummer: null as string | null,
  };
  const tried: string[] = [];
  const excludedHere: Array<{ host: string; reason: string }> = [];
  let searchAttempted = false;

  const tryHosts = async (hosts: string[]): Promise<RfbWdHit | "abandoned" | null> => {
    for (const host of hosts) {
      if (ctx.remainingMs() <= 0) return "abandoned";
      const attempt = await tryRfbWebsiteCandidateHostWithinBudget(
        host,
        evidenceTarget,
        ctx.existingHosts,
        ctx.hostsProposedThisBatch,
        tried,
        excludedHere,
        ctx.fallbackCounters,
        ctx.remainingMs(),
      );
      if (attempt.abandoned) return "abandoned";
      if (attempt.hit) {
        if (rfbWdEvidenceHasNameAndPlace(attempt.hit.evidence)) return attempt.hit;
        excludedHere.push({ host: attempt.hit.host, reason: "evidence_without_name_and_place" });
      }
    }
    return null;
  };

  const tier1 = await tryHosts([...new Set([...(target.hintHosts ?? []), ...gardssalgWebsiteCandidateHosts(target.name)])]);
  if (tier1 === "abandoned") return { outcome: "abandoned", search_attempted: false };
  let hit: RfbWdHit | null = tier1;

  if (!hit) {
    const searchImpl = effectiveRfbWdSearchImpl();
    if (searchImpl) {
      if (ctx.remainingMs() <= 0) return { outcome: "abandoned", search_attempted: false };
      searchAttempted = true;
      try {
        const query = gardssalgWebsiteSearchQuery({ navn: target.name, kommune: target.kommune, poststed: target.poststed });
        const results = await raceRfbWdBudget(() => searchImpl(query), ctx.remainingMs());
        if (results === RFB_WD_ABANDONED) return { outcome: "abandoned", search_attempted: true };
        const tier2 = await tryHosts(gardssalgWebsiteSearchCandidateHosts(results, RFB_WD_SEARCH_MAX_CANDIDATES));
        if (tier2 === "abandoned") return { outcome: "abandoned", search_attempted: true };
        hit = tier2;
      } catch {
        // A search failure is "tier 2 found nothing" — same as the route.
      }
    }
  }

  if (hit) {
    ctx.hostsProposedThisBatch.add(hit.host);
    let candidateUrl: string;
    try {
      const u = new URL(hit.finalUrl);
      candidateUrl = `${u.protocol}//${u.host.toLowerCase()}`;
    } catch {
      candidateUrl = `https://${hit.host}`;
    }
    return { outcome: "found", host: hit.host, final_url: hit.finalUrl, candidate_url: candidateUrl, evidence: hit.evidence, search_attempted: searchAttempted };
  }
  const reason = excludedHere.length > 0 ? excludedHere[0].reason : tried.length > 0 ? "no_candidate_verified" : "no_candidate_hosts";
  return { outcome: "not_found", reason, tried, excluded: excludedHere, search_attempted: searchAttempted };
}

const router = Router();

// External-candidate intake item shape (dev-request 2026-08-10-rfb-
// hjemmesidejakt-full-loype, punkt 4a): a caller (web-search session/routine)
// proposes a SPECIFIC url for a SPECIFIC agent instead of relying on this
// route's own name-guessed hosts. The proposed url gets the EXACT same
// treatment a guessed host gets — host exclusion (social/directory),
// shared-host guards, server-side fetch, redirect re-check, ownership-
// evidence match — before it may enter the review queue. The 2026-08-10
// pilot measured why this intake is needed: name-guessing scored 0/25 and
// 0/9 on cohorts where interactive web search scored 12/20, but the searcher
// had no governed way to hand its finds to the queue.
interface RfbWdExternalCandidate {
  agentId: string;
  url: string;
  // Grep 4e (dev-request 2026-08-22-rfb-website-email-selvforsyning) —
  // additive optional field mirroring evaluateRfbWebsiteCandidate's
  // contactOverride 8th param (built for Grep 1c's BSS route). Lets an
  // external-candidate caller (e.g. a web-search session holding Brreg's
  // registered kommune/telefon/mobil for this agent) thread that evidence
  // through the shared evidenceTarget instead of relying solely on the
  // row's own (possibly NULL) city/phone. Omitted → undefined, never
  // coerced to null, so evaluateRfbWebsiteCandidate's `!== undefined`
  // fallback-to-t.city/t.phone logic is unaffected — byte-identical to
  // before for every existing caller.
  contactOverride?: { telefon?: string | null; mobil?: string | null; kommune?: string | null };
}

function parseExternalCandidates(raw: unknown): RfbWdExternalCandidate[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RfbWdExternalCandidate[] = [];
  for (const item of raw) {
    const o = item as { agentId?: unknown; url?: unknown; contactOverride?: unknown };
    const agentId = typeof o?.agentId === "string" ? o.agentId.trim() : "";
    const url = typeof o?.url === "string" ? o.url.trim() : "";
    if (!agentId || !url) return null; // malformed item poisons the whole call — 400, never a silent partial run
    let contactOverride: RfbWdExternalCandidate["contactOverride"];
    if (o?.contactOverride !== undefined) {
      if (typeof o.contactOverride !== "object" || o.contactOverride === null || Array.isArray(o.contactOverride)) {
        return null; // malformed contactOverride poisons the whole call — same 400-all-or-nothing convention as agentId/url above
      }
      const co = o.contactOverride as { telefon?: unknown; mobil?: unknown; kommune?: unknown };
      const isStringOrNullOrUndefined = (v: unknown) => v === undefined || v === null || typeof v === "string";
      if (!isStringOrNullOrUndefined(co.telefon) || !isStringOrNullOrUndefined(co.mobil) || !isStringOrNullOrUndefined(co.kommune)) {
        return null; // wrong sub-field type poisons the whole call — same convention
      }
      contactOverride = {
        telefon: co.telefon as string | null | undefined,
        mobil: co.mobil as string | null | undefined,
        kommune: co.kommune as string | null | undefined,
      };
    }
    out.push({ agentId, url, contactOverride });
  }
  return out;
}

router.post("/rfb-website-discovery", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const body = (req.body ?? {}) as { agentIds?: unknown; limit?: unknown; mode?: unknown; candidates?: unknown };
  // "blank" (default/omitted) — unchanged, byte-identical behaviour: targets
  // producer rows with NO website on file. "aggregator_replace" is the new
  // mode: targets rows whose CURRENT website is itself a directory/
  // aggregator/social host rather than the producer's own real site. Any
  // value other than the literal string "aggregator_replace" resolves to
  // "blank", so an omitted/unset mode is indistinguishable from today.
  const mode: "blank" | "aggregator_replace" = body.mode === "aggregator_replace" ? "aggregator_replace" : "blank";
  const batchId = `rfb-website-discovery-${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}`;

  const db = getDb();
  ensureRfbWebsiteReviewQueueTable(db);
  const notFound: string[] = [];
  const alreadyHasWebsite: Array<{ agent_id: string; agent_name: string; reason?: string }> = [];
  let targets: RfbWdTargetRow[] = [];
  // Only assigned in blank mode's auto-select branch below; every other path
  // (external_candidates, agentIds override, aggregator_replace) leaves this
  // at 0 — see ensureRfbKnowledgeRowsForAutoSelectCohort's doc comment.
  let knowledgeRowsCreated = 0;

  // ── External-candidate intake (punkt 4a) — mutually exclusive with every
  //    other selection path so a call's cohort is never ambiguous ───────────
  if (body.candidates !== undefined) {
    if (Array.isArray(body.agentIds) && body.agentIds.length > 0) {
      res.status(400).json({ error: "candidates og agentIds kan ikke kombineres i samme kall" });
      return;
    }
    if (mode === "aggregator_replace") {
      res.status(400).json({ error: "candidates støtter kun blank-modus (fill-only)" });
      return;
    }
    const candidates = parseExternalCandidates(body.candidates);
    if (candidates === null || candidates.length === 0) {
      res.status(400).json({ error: "candidates må være en ikke-tom array av {agentId, url}" });
      return;
    }
    if (candidates.length > RFB_WD_HARD_CAP) {
      res.status(400).json({ error: `Too many candidates (max ${RFB_WD_HARD_CAP} per call)` });
      return;
    }

    const existingHostsExt = rfbWdExistingWebsiteHosts(db);
    const hostsProposedExt = new Set<string>();
    const fallbackCountersExt: RfbWdFallbackCounters = { attempted: 0, verified: 0 };
    const proposedExt: Array<{
      agent_id: string;
      agent_name: string;
      candidate_url: string;
      final_url: string;
      evidence: RfbWdEvidence;
      confidence: number;
    }> = [];
    const rejectedExt: Array<{
      agent_id: string;
      agent_name: string;
      reason: string;
      tried: string[];
      excluded: Array<{ host: string; reason: string }>;
    }> = [];
    const seenAgentIds = new Set<string>();
    // Same time budget as the auto-select/agentIds loop below: no new
    // candidate starts once it is spent, and the one in flight is abandoned
    // (no queue write) when it runs past it.
    const extStartedAt = effectiveRfbWdNowMs();
    const skippedDueToTimeBudgetExt: string[] = [];
    let timeBudgetExceededExt = false;

    for (const c of candidates) {
      // timeBudgetExceededExt latches the budget as spent: once an
      // evaluation was abandoned (the race timer can fire while the clock
      // still reads ~1 ms left), no further candidate may start.
      if (timeBudgetExceededExt || rfbWdRemainingBudgetMs(extStartedAt) <= 0) {
        skippedDueToTimeBudgetExt.push(c.agentId);
        timeBudgetExceededExt = true;
        continue;
      }
      if (seenAgentIds.has(c.agentId)) {
        rejectedExt.push({ agent_id: c.agentId, agent_name: "", reason: "duplicate_agent_in_request", tried: [], excluded: [] });
        continue;
      }
      seenAgentIds.add(c.agentId);

      // Per-candidate evaluation is now the shared, exported
      // evaluateRfbWebsiteCandidate (slice 5) — this loop only translates its
      // discriminated-union return into the SAME proposedExt/rejectedExt/
      // alreadyHasWebsite/notFound buckets it always pushed into, so the
      // response shape below is byte-identical to before the extraction.
      const outcome = await evaluateRfbWebsiteCandidate(
        db,
        { agentId: c.agentId, url: c.url },
        existingHostsExt,
        hostsProposedExt,
        fallbackCountersExt,
        batchId,
        undefined,
        c.contactOverride,
        { remainingMs: () => (timeBudgetExceededExt ? 0 : rfbWdRemainingBudgetMs(extStartedAt)) },
      );

      switch (outcome.outcome) {
        case "not_found":
          notFound.push(outcome.agent_id);
          break;
        case "already_has_website":
          alreadyHasWebsite.push({ agent_id: outcome.agent_id, agent_name: outcome.agent_name });
          break;
        case "proposed":
          proposedExt.push({
            agent_id: outcome.agent_id,
            agent_name: outcome.agent_name,
            candidate_url: outcome.candidate_url,
            final_url: outcome.final_url,
            evidence: outcome.evidence,
            confidence: outcome.confidence,
          });
          break;
        case "rejected":
          if (outcome.reason === "time_budget_exceeded") {
            skippedDueToTimeBudgetExt.push(outcome.agent_id);
            timeBudgetExceededExt = true;
            break;
          }
          rejectedExt.push({
            agent_id: outcome.agent_id,
            agent_name: outcome.agent_name,
            reason: outcome.reason,
            tried: outcome.tried,
            excluded: outcome.excluded,
          });
          break;
      }
    }

    res.json({
      success: true,
      mode: "external_candidates",
      batch_id: batchId,
      scanned: seenAgentIds.size,
      proposed: proposedExt,
      rejected: rejectedExt,
      already_has_website: alreadyHasWebsite,
      not_found: notFound,
      headless_fallback_attempted: fallbackCountersExt.attempted,
      headless_fallback_verified: fallbackCountersExt.verified,
      knowledge_rows_created: 0,
      time_budget_exceeded: timeBudgetExceededExt,
      skipped_due_to_time_budget: skippedDueToTimeBudgetExt,
    });
    return;
  }

  if (Array.isArray(body.agentIds) && body.agentIds.length > 0) {
    const ids = (body.agentIds as unknown[])
      .filter((v): v is string => typeof v === "string" && v.trim() !== "")
      .map((v) => v.trim());
    if (ids.length > RFB_WD_HARD_CAP) {
      res.status(400).json({ error: `Too many agentIds (max ${RFB_WD_HARD_CAP} per call)` });
      return;
    }
    for (const id of ids) {
      const t = getRfbWebsiteDiscoveryTarget(db, id);
      if (!t) {
        notFound.push(id);
      } else if (mode === "aggregator_replace") {
        // Inverted-check idiom mirrored from blank mode's own
        // already-has-website check, but the semantics are inverted for
        // this cohort: a row only qualifies if its CURRENT website is a
        // known aggregator/directory/social host. Blank websites and
        // already-genuine sites are both rejected here, distinguished from
        // blank mode's rejection reason so a caller isn't guessing.
        const currentHost = t.website ? rfbWdHostFromUrl(t.website) : null;
        const exclusionReason = currentHost ? rfbWebsiteHostExclusionReason(currentHost) : null;
        if (!t.website || t.website.trim() === "" || !exclusionReason) {
          alreadyHasWebsite.push({ agent_id: t.id, agent_name: t.name, reason: "no_current_aggregator_website" });
        } else {
          targets.push(t);
        }
      } else if (t.website && t.website.trim() !== "") {
        alreadyHasWebsite.push({ agent_id: t.id, agent_name: t.name });
      } else {
        targets.push(t);
      }
    }
  } else {
    const limit = Math.min(
      typeof body.limit === "number" && body.limit > 0 ? Math.floor(body.limit) : RFB_WD_DEFAULT_LIMIT,
      RFB_WD_HARD_CAP,
    );
    if (mode === "aggregator_replace") {
      targets = selectRfbWebsiteReplacementTargets(db, limit);
      // Auto-select's own filtering already excludes rows that don't
      // qualify, but the check is repeated defensively (same convention as
      // blank mode below) so the two selection paths can never silently
      // diverge in behaviour.
      targets = targets.filter((t) => {
        const currentHost = t.website ? rfbWdHostFromUrl(t.website) : null;
        const exclusionReason = currentHost ? rfbWebsiteHostExclusionReason(currentHost) : null;
        if (!t.website || t.website.trim() === "" || !exclusionReason) {
          alreadyHasWebsite.push({ agent_id: t.id, agent_name: t.name, reason: "no_current_aggregator_website" });
          return false;
        }
        return true;
      });
    } else {
      knowledgeRowsCreated = ensureRfbKnowledgeRowsForAutoSelectCohort(db);
      targets = selectRfbWebsiteDiscoveryTargets(db, limit);
      // Auto-select's own WHERE already excludes non-blank website, but the
      // check is repeated defensively so the two selection paths can never
      // silently diverge in behaviour.
      targets = targets.filter((t) => {
        if (t.website && t.website.trim() !== "") {
          alreadyHasWebsite.push({ agent_id: t.id, agent_name: t.name });
          return false;
        }
        return true;
      });
    }
  }

  const wdStartedAt = effectiveRfbWdNowMs();
  const existingHosts = rfbWdExistingWebsiteHosts(db);
  const hostsProposedThisBatch = new Set<string>();
  const fallbackCounters: RfbWdFallbackCounters = { attempted: 0, verified: 0 };
  const skippedDueToTimeBudget: string[] = [];
  let timeBudgetExceeded = false;
  // Latched once an in-flight attempt/search is abandoned: the race timer
  // can fire while the clock still reads ~1 ms left, and no further target,
  // host attempt or search may start after that.
  let wdBudgetLatched = false;
  const wdBudgetSpent = (): boolean =>
    wdBudgetLatched || effectiveRfbWdNowMs() - wdStartedAt >= RFB_WD_TIME_BUDGET_MS;
  const wdRemainingMs = (): number => (wdBudgetLatched ? 0 : rfbWdRemainingBudgetMs(wdStartedAt));

  const proposed: Array<{
    agent_id: string;
    agent_name: string;
    candidate_url: string;
    final_url: string;
    evidence: RfbWdEvidence;
    confidence: number;
    existing_url?: string | null;
    search_attempted: boolean;
  }> = [];
  const rejected: Array<{
    agent_id: string;
    agent_name: string;
    reason: string;
    tried: string[];
    excluded: Array<{ host: string; reason: string }>;
    search_attempted: boolean;
  }> = [];

  for (const t of targets) {
    if (wdBudgetSpent()) {
      skippedDueToTimeBudget.push(t.id);
      timeBudgetExceeded = true;
      continue;
    }

    const evidenceTarget = {
      orgNr: t.org_nr,
      navn: t.name,
      kommune: t.city,
      poststed: null as string | null,
      telefon: t.phone,
      mobil: null as string | null,
      adresse: t.address,
      postnummer: t.postal_code,
    };

    const hosts = gardssalgWebsiteCandidateHosts(t.name);
    const tried: string[] = [];
    const excludedHere: Array<{ host: string; reason: string }> = [];

    let hit: RfbWdHit | null = null;
    let budgetHitForThisTarget = false;
    // An in-flight host attempt or Brave search abandoned at the budget: the
    // target was not evaluated to a conclusion, so it is reported in
    // skipped_due_to_time_budget (a later call retries it), never proposed.
    let abandonedForThisTarget = false;
    for (const host of hosts) {
      if (wdBudgetSpent()) {
        budgetHitForThisTarget = true;
        timeBudgetExceeded = true;
        break;
      }
      const attempt = await tryRfbWebsiteCandidateHostWithinBudget(
        host,
        evidenceTarget,
        existingHosts,
        hostsProposedThisBatch,
        tried,
        excludedHere,
        fallbackCounters,
        wdRemainingMs(),
      );
      if (attempt.abandoned) {
        abandonedForThisTarget = true;
        wdBudgetLatched = true;
        budgetHitForThisTarget = true;
        timeBudgetExceeded = true;
        break;
      }
      hit = attempt.hit;
      if (hit) break;
    }

    // ── Tier 2 (Brave Search fallback) ──────────────────────────────────
    // Only when tier 1 exhausted every name-guessed host without a verified
    // hit AND a search impl is actually wired (a Brave key configured, or a
    // test override via __setRfbWdSearchForTesting) — never runs when tier 1
    // already found something, and RFB_WD_DEFAULT_LIMIT/RFB_WD_HARD_CAP are
    // the only cost guard needed (at most one Brave call per row, only on a
    // tier-1 miss). The hosts this leg finds are run through the EXACT same
    // tryRfbWebsiteCandidateHost() tier 1 uses, threaded through the SAME
    // tried/excludedHere/existingHosts/hostsProposedThisBatch/fallbackCounters
    // state — no separate evidence-matching or exclusion path.
    //
    // Ordering note: the searchImpl-existence check runs BEFORE the budget
    // check here, deliberately. If no searchImpl is configured (no Brave
    // key, no test override), tier 2 was never going to run for this target
    // regardless of the clock — reading the budget first would set
    // budgetHitForThisTarget on a target whose real problem is "no search
    // impl wired", masking that with a misleading time_budget_exceeded. Only
    // once we know a search WOULD have been attempted does the budget check
    // get to decide whether it actually gets skipped.
    let searchAttempted = false;
    if (!hit && !budgetHitForThisTarget) {
      const searchImpl = effectiveRfbWdSearchImpl();
      if (searchImpl) {
        if (wdBudgetSpent()) {
          budgetHitForThisTarget = true;
          timeBudgetExceeded = true;
        } else {
          searchAttempted = true;
          try {
            const query = gardssalgWebsiteSearchQuery({ navn: t.name, kommune: t.city });
            const results = await raceRfbWdBudget(() => searchImpl(query), wdRemainingMs());
            if (results === RFB_WD_ABANDONED) {
              abandonedForThisTarget = true;
              wdBudgetLatched = true;
              budgetHitForThisTarget = true;
              timeBudgetExceeded = true;
            } else {
              const searchHosts = gardssalgWebsiteSearchCandidateHosts(results, RFB_WD_SEARCH_MAX_CANDIDATES);
              for (const host of searchHosts) {
                if (wdBudgetSpent()) {
                  budgetHitForThisTarget = true;
                  timeBudgetExceeded = true;
                  break;
                }
                const attempt = await tryRfbWebsiteCandidateHostWithinBudget(
                  host,
                  evidenceTarget,
                  existingHosts,
                  hostsProposedThisBatch,
                  tried,
                  excludedHere,
                  fallbackCounters,
                  wdRemainingMs(),
                );
                if (attempt.abandoned) {
                  abandonedForThisTarget = true;
                  wdBudgetLatched = true;
                  budgetHitForThisTarget = true;
                  timeBudgetExceeded = true;
                  break;
                }
                hit = attempt.hit;
                if (hit) break;
              }
            }
          } catch {
            // A search failure (network/HTTP error) must not abort the row —
            // tier 2 simply found nothing, exactly as if the search response
            // had been empty. No retry, mirrors braveSearch's own no-retry
            // contract; never a 500 propagated to the caller.
          }
        }
      }
    }

    if (!hit && abandonedForThisTarget) {
      skippedDueToTimeBudget.push(t.id);
    } else if (hit) {
      hostsProposedThisBatch.add(hit.host);
      let candidateUrl: string;
      try {
        const u = new URL(hit.finalUrl);
        candidateUrl = `${u.protocol}//${u.host.toLowerCase()}`;
      } catch {
        candidateUrl = `https://${hit.host}`;
      }
      const confidence = rfbWdConfidence(hit.evidence);
      // Reason + existing_url are mode-scoped: blank mode omits both (undefined
      // existing_url, default reason inside upsertRfbWebsiteReviewQueue) so its
      // queue-row shape and this response are unchanged from before this mode
      // existed; aggregator_replace records the producer's CURRENT (bad)
      // website alongside the newly proposed candidate.
      const isReplacement = mode === "aggregator_replace";
      const existingUrl = isReplacement ? t.website : undefined;
      upsertRfbWebsiteReviewQueue(db, {
        agent_id: t.id,
        agent_name: t.name,
        candidate_url: candidateUrl,
        final_url: hit.finalUrl,
        evidence: hit.evidence,
        confidence,
        batch_id: batchId,
        reason: isReplacement ? "website_discovery_candidate_replacement" : undefined,
        existing_url: existingUrl,
      });
      proposed.push({
        agent_id: t.id,
        agent_name: t.name,
        candidate_url: candidateUrl,
        final_url: hit.finalUrl,
        evidence: hit.evidence,
        confidence,
        existing_url: existingUrl,
        search_attempted: searchAttempted,
      });
    } else {
      // No verified candidate. Reason, in priority order:
      //   1. hosts.length === 0 — no candidate host could even be generated,
      //      so tier 1 never meaningfully entered its loop. This is NEVER a
      //      budget-caused outcome, no matter when/whether a budget check
      //      happens to fire elsewhere for this target — it wins even over
      //      a genuine budgetHitForThisTarget below.
      //   2. budgetHitForThisTarget — but ONLY true when a budget check
      //      itself caused hosts that would otherwise have been tried to be
      //      skipped: a break inside the tier-1 loop, the tier-2 entry gate
      //      (after confirming a searchImpl is actually configured — see
      //      the ordering note above tier 2), or a break inside the tier-2
      //      loop. A target whose tier-1 loop (and tier 2, if attempted)
      //      ran to its own natural, non-budget-triggered completion never
      //      sets this flag, even if the wall clock happens to read past
      //      budget by the time a later, unrelated check gets around to
      //      looking — such a target's own work already concluded on its
      //      merits and must report that outcome, not a generic budget
      //      reason that would discard real diagnostic signal.
      //   3. excludedHere — ANY generated host that was excluded (curated
      //      aggregator/social host, or a shared-host guard hit): that
      //      specific, actionable reason dominates — a human reviewing
      //      "host_already_in_use" does not need to also know a different,
      //      less-likely candidate host separately failed the evidence
      //      check.
      //   4. no_candidate_verified — real candidates were fetched (tier 1
      //      and/or tier 2) and none carried matching evidence, and none of
      //      the above applied.
      let reason: string;
      if (hosts.length === 0) reason = "no_candidate_hosts";
      else if (budgetHitForThisTarget) reason = "time_budget_exceeded";
      else if (excludedHere.length > 0) reason = excludedHere[0].reason;
      else reason = "no_candidate_verified";
      rejected.push({ agent_id: t.id, agent_name: t.name, reason, tried, excluded: excludedHere, search_attempted: searchAttempted });
    }
  }

  res.json({
    success: true,
    mode,
    batch_id: batchId,
    scanned: targets.length,
    proposed,
    rejected,
    already_has_website: alreadyHasWebsite,
    not_found: notFound,
    headless_fallback_attempted: fallbackCounters.attempted,
    headless_fallback_verified: fallbackCounters.verified,
    knowledge_rows_created: knowledgeRowsCreated,
    time_budget_exceeded: timeBudgetExceeded,
    skipped_due_to_time_budget: skippedDueToTimeBudget,
  });
});

router.get("/rfb-website-review-queue", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const db = getDb();
  ensureRfbWebsiteReviewQueueTable(db);
  const rows = db
    .prepare(`SELECT * FROM agents_website_review_queue WHERE status = 'pending' ORDER BY created_at DESC`)
    .all();
  res.json({ success: true, count: rows.length, queue: rows });
});

// ─── POST /admin/rfb-website-review-approve (punkt 4b — the apply slice) ────
//
// The adoption lever for queued website candidates — the RFB mirror of
// POST /api/opplevelser/admin/gardssalg-website-review-approve
// (routes/opplevelser.ts), same strict confirmation-surface contract:
// ONLY the queued (agent_id, candidate_url) pair can be approved; a
// different URL is rejected (mismatch_with_queued_candidate), a non-queued
// agent is rejected (not_in_review_queue). Never an arbitrary-write surface.
//
// Writes go through applyRfbAgentWebsite below: fill-only (the row's
// agent_knowledge.website must STILL be blank at write time), owner-claim
// lock (agents.claimed_at), per-field curated lock
// (agent_knowledge.curated_fields.website), host-exclusion re-check, and
// shared-host re-check — all re-read from a FRESH row snapshot inside the
// write's own transaction (same re-check-before-write convention as the
// contact-write-guard retro-sweep). A confirmed write also merges a
// field_provenance record (source_type "homepage" — the evidence WAS the
// producer's own live page, verified at queue time) via the SAME
// mergeFieldProvenance every other provenance writer uses, appends an
// agent_knowledge_audit row, and flips the queue entry to status='applied'.
//
// Dry-run by default (apply === true/1/"1"/"true" in body, or ?apply=1/true
// — the exact truthy-check every other approve lever uses). NOTE the
// enrichment write-pause discipline (controller/enrichment-write-pause.yaml,
// slookisen/A2A): while a vertical's pause is enabled, callers must not
// invoke this lever with apply=true — the discipline lives in WHO calls it,
// same as the retro-sweep's own apply contract.

type RfbWdApplyResult =
  | { written: true }
  | { written: false; reason: string };

export function applyRfbAgentWebsite(
  db: ReturnType<typeof getDb>,
  agentId: string,
  candidateUrl: string,
  finalUrl: string,
  batchId: string | null,
): RfbWdApplyResult {
  // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
  // pause-mekanisk-gjerde; PR review finding 1) ─────────────────────────────
  // On the SHARED primitive, not only on the route below, so any future reuse
  // (admin-bm-producer-harvest's harvest path is the one already named in this
  // repo) inherits the fence instead of having to remember its own gate call.
  // Vertical comes from this agent's own `agents.vertical_id`, same resolution
  // as every other gated surface; a lookup that cannot answer fails CLOSED.
  //
  // THROWS rather than returning a {written:false, reason} — deliberately. A
  // per-item reason would turn a live pause into a partial-batch outcome, and
  // the promise this dev-request makes is ZERO writes while a pause is live,
  // for the whole request. The route below catches it and answers 423.
  assertEnrichmentWriteAllowedForAgentsOrThrow(db, [agentId]);

  const host = rfbWdHostFromUrl(candidateUrl);
  if (!host) return { written: false, reason: "invalid_candidate_url" };
  const exclusion = rfbWebsiteHostExclusionReason(host);
  if (exclusion) return { written: false, reason: exclusion };

  let result: RfbWdApplyResult = { written: false, reason: "write_skipped_by_guards" };
  const tx = db.transaction(() => {
    // Fresh snapshot inside the transaction — never trust the queue row's
    // vintage for lock/fill state.
    const fresh = db
      .prepare(
        `SELECT a.claimed_at AS claimed_at, k.website AS website,
                k.curated_fields AS curated_fields, k.field_provenance AS field_provenance
           FROM agents a
           JOIN agent_knowledge k ON k.agent_id = a.id
          WHERE a.id = ?`,
      )
      .get(agentId) as
      | { claimed_at: string | null; website: string | null; curated_fields: string | null; field_provenance: string | null }
      | undefined;
    if (!fresh) {
      result = { written: false, reason: "agent_not_found" };
      return;
    }
    if (fresh.claimed_at !== null) {
      result = { written: false, reason: "owner_claimed_row_locked" };
      return;
    }
    let curated: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(fresh.curated_fields || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) curated = parsed;
    } catch {
      /* malformed curated_fields → treat as no locks (matches canCorrectFactualField's tolerance) */
    }
    if (Object.prototype.hasOwnProperty.call(curated, "website")) {
      result = { written: false, reason: "curated_field_locked" };
      return;
    }
    if (fresh.website && fresh.website.trim() !== "") {
      result = { written: false, reason: "no_longer_blank" };
      // Permanently unwritable (another writer already filled the field) —
      // unlike owner_claimed_row_locked/curated_field_locked/host_already_in_use,
      // this can never resolve itself, so leaving the row 'pending' only makes
      // every future auto-call re-pick and re-reject it forever (dev-request
      // 2026-08-22-rfb-website-email-selvforsyning, Grep 3-nit).
      db.prepare(
        `UPDATE agents_website_review_queue
            SET status = 'superseded', updated_at = datetime('now')
          WHERE agent_id = ? AND status = 'pending'`,
      ).run(agentId);
      return;
    }
    // Shared-host re-check at write time: the host must not have been taken
    // by ANOTHER agent between queue time and now. rfbWdExistingWebsiteHosts
    // collects every non-blank website host; this row's own is blank (checked
    // above), so a hit here is always another agent's.
    if (rfbWdExistingWebsiteHosts(db).has(host)) {
      result = { written: false, reason: "host_already_in_use" };
      return;
    }

    const upd = db
      .prepare(
        `UPDATE agent_knowledge
            SET website = ?, updated_at = datetime('now')
          WHERE agent_id = ? AND (website IS NULL OR TRIM(website) = '')`,
      )
      .run(candidateUrl, agentId);
    if (upd.changes !== 1) {
      result = { written: false, reason: "no_longer_blank" };
      // Same permanent-unwritable case as the pre-check above, reached via
      // the race window instead (Grep 3-nit).
      db.prepare(
        `UPDATE agents_website_review_queue
            SET status = 'superseded', updated_at = datetime('now')
          WHERE agent_id = ? AND status = 'pending'`,
      ).run(agentId);
      return;
    }

    // Provenance: same merge helper as every other provenance writer.
    let existingProv: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(fresh.field_provenance || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existingProv = parsed;
    } catch {
      /* malformed → start clean; merge helper rebuilds well-formed shape */
    }
    const merged = mergeFieldProvenance(existingProv, {
      website: {
        sources: [
          {
            source_type: "homepage",
            value: candidateUrl,
            source_url: finalUrl,
            fetched_at: new Date().toISOString(),
          },
        ],
      },
    });
    db.prepare(`UPDATE agent_knowledge SET field_provenance = ? WHERE agent_id = ?`).run(
      JSON.stringify(merged),
      agentId,
    );

    db.prepare(
      `INSERT INTO agent_knowledge_audit
         (id, agent_id, field_name, old_value, new_value, changed_by, changed_by_email, changed_at, notes)
       VALUES (?, ?, 'website', NULL, ?, 'admin', NULL, datetime('now'), ?)`,
    ).run(uuid(), agentId, candidateUrl, `batch:${batchId ?? "manual"} source:rfb-website-review-approve`);

    db.prepare(
      `UPDATE agents_website_review_queue
          SET status = 'applied', updated_at = datetime('now')
        WHERE agent_id = ? AND status = 'pending'`,
    ).run(agentId);

    result = { written: true };
  });
  tx();
  return result;
}

// Auto-select mode (dev-request 2026-08-22-rfb-website-review-auto-approve):
// a mutually-exclusive `{"auto": true, "apply"?, "min_confidence"?}` request
// mode that server-side-selects queued candidates instead of trusting a
// client-supplied `approvals` list, then runs them through the SAME
// unchanged write loop below — mirrors the gårdssalg twin
// (POST /admin/gardssalg-website-review-approve, opplevelser.ts,
// GARDSSALG_AUTO_APPROVE_BATCH_CAP) byte-for-byte in shape, adapted to this
// route's own agent_id/candidate_url/final_url/batch_id naming. `min_confidence`
// defaults to 0.95 (NOT the gårdssalg twin's 1.0) — rfbWdConfidence's own
// scale for THIS table grants 1.0 for org.nr evidence and 0.95 for phone
// evidence, so a >=0.95 floor captures BOTH tiers, exactly the backlog
// dev-request's own bar: "konfidens ≥0.95 (org.nr- eller telefon-evidens på
// siden) auto-approves".
// Capped to RFB_WD_AUTO_APPROVE_BATCH_CAP so one call's blast radius stays
// bounded even though each item here is only a DB write.
export const RFB_WD_AUTO_APPROVE_BATCH_CAP = 30;

router.post("/rfb-website-review-approve", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const body = (req.body ?? {}) as { approvals?: unknown; apply?: unknown; auto?: unknown; min_confidence?: unknown };
  const apply =
    body.apply === true ||
    body.apply === 1 ||
    body.apply === "1" ||
    body.apply === "true" ||
    req.query?.apply === "1" ||
    req.query?.apply === "true";
  const dryRun = !apply;

  const auto = body.auto === true;
  if (auto && Array.isArray(body.approvals) && body.approvals.length > 0) {
    res.status(400).json({ error: "cannot combine 'auto' and 'approvals' in the same call" });
    return;
  }

  let minConfidence = 0.95;
  if (auto) {
    if (body.min_confidence !== undefined) {
      const mc = body.min_confidence;
      if (typeof mc !== "number" || !Number.isFinite(mc) || mc < 0 || mc > 1) {
        res.status(400).json({ error: "min_confidence must be a number in [0,1]" });
        return;
      }
      minConfidence = mc;
    }
  } else {
    if (!Array.isArray(body.approvals) || body.approvals.length === 0) {
      res.status(400).json({ error: "Body must contain a non-empty 'approvals' array of {agent_id, url}" });
      return;
    }
    if (body.approvals.length > 200) {
      res.status(400).json({ error: "Too many approvals (max 200 per call)" });
      return;
    }
  }

  // Queue queried BEFORE the write-pause gate (reordered from the pre-auto
  // version of this route) so `auto` mode has a `pending` cohort to select
  // from before the pause check needs the selected agent_ids to check
  // against — non-auto mode's pause check still runs over the same
  // client-supplied `body.approvals` it always did, just after this query
  // instead of before it (the query itself has no side effect either mode
  // needs gated).
  const db = getDb();
  ensureRfbWebsiteReviewQueueTable(db);
  const pending = db
    .prepare(`SELECT * FROM agents_website_review_queue WHERE status = 'pending'`)
    .all() as Array<{
    agent_id: string;
    candidate_url: string;
    final_url: string | null;
    batch_id: string | null;
    confidence: number | null;
    updated_at: string;
  }>;
  const byAgent = new Map(pending.map((q) => [q.agent_id, q]));

  // Server-side selection for auto mode — NEVER a client-supplied list in
  // this mode.
  let candidatesConsidered = 0;
  let approvalsInput: unknown[];
  if (auto) {
    const qualifying = pending
      .filter((q) => q.confidence !== null && q.confidence !== undefined && q.confidence >= minConfidence)
      .sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : 0));
    candidatesConsidered = qualifying.length;
    approvalsInput = qualifying
      .slice(0, RFB_WD_AUTO_APPROVE_BATCH_CAP)
      .map((q) => ({ agent_id: q.agent_id, url: q.candidate_url }));
  } else {
    approvalsInput = body.approvals as unknown[];
  }

  // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
  // pause-mekanisk-gjerde; PR review finding 1) ─────────────────────────────
  // `lokal-agent-enrichment` calls this with apply=1 (SKILL PHASE 3:
  // `POST $BASE/admin/rfb-website-review-approve?apply=1`). Gated on the
  // APPLY path only — a dry run performs no write at all, and leaving it
  // reachable during a pause is what lets an operator still MEASURE the queue
  // while writes are frozen. Gated per-REQUEST over every agent_id in
  // `approvalsInput` (the auto-selected list in auto mode, the client-
  // supplied list otherwise), so a batch spanning a paused vertical is
  // blocked whole: zero writes, not a partially-applied batch. `getDb`
  // passed as a thunk so a getDb() throw also fails closed here.
  if (apply) {
    const pauseBlock = enrichmentWritePauseBlockForAgents(
      getDb,
      approvalsInput.map((raw) => {
        const id = (raw as { agent_id?: unknown } | null)?.agent_id;
        return typeof id === "string" ? id : "";
      }),
    );
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  const seen = new Set<string>();
  const approved: Array<{ agent_id: string; url: string }> = [];
  const written: Array<{ agent_id: string; url: string }> = [];
  const rejected: Array<{ agent_id: string; reason: string }> = [];

  for (const raw of approvalsInput) {
    const a = raw as { agent_id?: unknown; url?: unknown };
    const aid = typeof a?.agent_id === "string" ? a.agent_id.trim() : "";
    const url = typeof a?.url === "string" ? a.url.trim() : "";
    if (!aid || !url) {
      rejected.push({ agent_id: aid || "(missing)", reason: "invalid_item" });
      continue;
    }
    if (seen.has(aid)) {
      rejected.push({ agent_id: aid, reason: "duplicate_in_request" });
      continue;
    }
    seen.add(aid);
    const q = byAgent.get(aid);
    if (!q) {
      rejected.push({ agent_id: aid, reason: "not_in_review_queue" });
      continue;
    }
    if (q.candidate_url !== url) {
      rejected.push({ agent_id: aid, reason: "mismatch_with_queued_candidate" });
      continue;
    }
    approved.push({ agent_id: aid, url });
    if (!dryRun) {
      try {
        const w = applyRfbAgentWebsite(db, aid, q.candidate_url, q.final_url || q.candidate_url, q.batch_id);
        if (w.written) {
          written.push({ agent_id: aid, url: q.candidate_url });
        } else {
          rejected.push({ agent_id: aid, reason: w.reason });
        }
      } catch (err: any) {
        // A pause that went live between this request's gate and this item's
        // write: applyRfbAgentWebsite's own gate caught it. Abort the WHOLE
        // remaining batch with the shared 423 rather than degrading it into a
        // per-item `write_failed:` reason — a live pause is never a per-item
        // outcome. Items already written before the pause landed stand; that
        // is a genuine race, and stopping here is the narrowest response to it.
        if (sendEnrichmentWritePausedIfPaused(err, res)) return;
        rejected.push({ agent_id: aid, reason: `write_failed: ${err?.message ?? String(err)}` });
      }
    }
  }

  res.json({
    dry_run: dryRun,
    approved_count: approved.length,
    approved,
    written_count: written.length,
    written,
    rejected,
    ...(auto ? { mode: "auto" as const, min_confidence: minConfidence, candidates_considered: candidatesConsidered } : {}),
  });
});

// ─── POST /admin/rfb-website-review-judge (Grep 3 slice 2) ──────────────────
//
// dev-request 2026-08-24-grep3-website-judge-tier. The >=0.95 auto-approve
// route above (rfb-website-review-approve, `auto: true`) already drains
// org_nr/phone-evidence rows. Everything in [0.90, 0.95) — the "name+place"
// (0.90, rfbWdConfidence's floor) and "address_found || postnr_found"
// (0.92) tiers — currently just sits `pending` forever: not confident
// enough for the deterministic auto-approve bar, but too costly to review
// by hand at RFB's ~981-agent scale. This route adds an LLM-judge tier for
// EXACTLY that band, reusing contact-candidate-judge.ts's shared
// classify+judge pair rather than writing a second LLM-calling function —
// this codebase's own "one shared judge module, many call sites" discipline
// (see that module's own file-header comment).
//
// On GODKJENN: writes through applyRfbAgentWebsite — the SAME function
// (and therefore the SAME terminal state) the >=0.95 auto=true path already
// uses. Confirmed by reading applyRfbAgentWebsite's body in full (above):
// on a successful write it sets agents_website_review_queue.status =
// 'applied' (the exact string asserted by this file's own auto-approve
// tests, e.g. "aa10: qualifying queue row flipped to applied") — a
// judge-approved row lands in that identical state, not a parallel one.
//
// On a real AVVIS (the structural backstop, or an actual model answer from
// the LLM judge — an explicit AVVIS or an ambiguous answer): the row is
// CLOSED — `status = 'rejected'`
// with the verdict in `reason`; the row is never deleted (dev-request
// 2026-10-31 S2: while it stayed `pending`, the same rows were re-judged
// every day and counted as stale forever). `still_pending` and GET
// /rfb-website-review-queue-staleness count only `pending`, so a rejected
// row drops out of both. A judge-call infrastructure failure (verdict
// `infraFailure`: missing API key, network error, timeout, non-2xx, bad
// JSON, or a thrown error) is NOT a verdict: the row stays 'pending' and
// only `reason` is updated, so it is judged again on a later run.
// "GODKJENN but write blocked/threw" is not a judge rejection:
// applyRfbAgentWebsite decides the status there, as before.
export const RFB_WD_JUDGE_MIN_CONFIDENCE = 0.9;
export const RFB_WD_JUDGE_MAX_CONFIDENCE_EXCLUSIVE = 0.95;

// The stored `evidence` column (upsertRfbWebsiteReviewQueue, above) is
// JSON.stringify(RfbWdEvidence) — ONLY the boolean match flags
// (org_nr_found/name_found/place_found/phone_found/address_found/
// postnr_found/verified). The raw fetched page text that satisfied those
// flags (tryRfbWebsiteCandidateHost's `pageText`/`result.html`, above) is
// NEVER persisted anywhere on this row or elsewhere — confirmed by reading
// upsertRfbWebsiteReviewQueue's INSERT column list in full. Re-fetching the
// candidate page here just to hand the judge raw text would add a second
// live network round-trip to every judge run (this route already avoids
// that cost the auto-approve tier also avoids); the structured evidence
// flags already tell the judge WHICH ownership signals matched — the same
// summary a human reviewer of this queue sees in the `evidence` column
// today — so this constructs a compact synthetic Norwegian context
// sentence from those flags instead of the unavailable raw text.
function rfbWdJudgeSourceContext(row: {
  final_url: string | null;
  candidate_url: string;
  evidence: string | null;
  confidence: number | null;
}): string {
  const url = row.final_url || row.candidate_url;
  let evidence: Partial<RfbWdEvidence> = {};
  try {
    const parsed = JSON.parse(row.evidence || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) evidence = parsed;
  } catch {
    // malformed/missing evidence JSON -> treat as no matched signals; the
    // judge still gets the URL and confidence, just no signal list.
  }
  const matched: string[] = [];
  if (evidence.org_nr_found) matched.push("organisasjonsnummer");
  if (evidence.name_found) matched.push("produsentnavn");
  if (evidence.place_found) matched.push("sted/kommune");
  if (evidence.phone_found) matched.push("telefonnummer");
  if (evidence.address_found) matched.push("adresse");
  if (evidence.postnr_found) matched.push("postnummer");
  const matchedText = matched.length > 0 ? matched.join(", ") : "ingen strukturerte treff";
  const confidenceText = typeof row.confidence === "number" ? row.confidence.toFixed(2) : "ukjent";
  return (
    `Automatisk nettside-oppdagelse fant kandidat-URL-en ${url} og verifiserte følgende ` +
    `eierskapssignaler på siden mot produsentens registrerte data: ${matchedText} ` +
    `(evidensbasert konfidens: ${confidenceText}). Selve sidens rå tekstinnhold er ikke ` +
    `lagret her — kun disse strukturerte treffene fra det opprinnelige sidebesøket.`
  );
}

interface RfbWdJudgeQueueRow {
  id: string;
  agent_id: string;
  agent_name: string | null;
  candidate_url: string;
  final_url: string | null;
  evidence: string | null;
  confidence: number | null;
  reason: string | null;
  batch_id: string | null;
}

function rfbWdJudgeAppendReason(db: ReturnType<typeof getDb>, rowId: string, note: string): void {
  db.prepare(
    `UPDATE agents_website_review_queue SET reason = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'`,
  ).run(note, rowId);
}

/** The judge's AVVIS: close a still-pending row as 'rejected', keeping the verdict in `reason`. */
function rfbWdJudgeReject(db: ReturnType<typeof getDb>, rowId: string, note: string): void {
  db.prepare(
    `UPDATE agents_website_review_queue SET status = 'rejected', reason = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'`,
  ).run(note, rowId);
}

router.post("/rfb-website-review-judge", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const body = (req.body ?? {}) as { limit?: unknown };
  let limit = RFB_WD_AUTO_APPROVE_BATCH_CAP;
  if (body.limit !== undefined) {
    const l = body.limit;
    if (typeof l !== "number" || !Number.isFinite(l) || !Number.isInteger(l) || l < 0) {
      res.status(400).json({ error: "limit must be a non-negative integer" });
      return;
    }
    limit = Math.min(l, RFB_WD_AUTO_APPROVE_BATCH_CAP);
  }

  // `limit: 0` — a safe true no-op for a post-deploy smoke probe: query
  // nothing, mutate nothing. Returned BEFORE touching the DB at all.
  if (limit === 0) {
    res.json({ processed: 0, approved: 0, rejected: 0, still_pending: 0, results: [] });
    return;
  }

  const db = getDb();
  ensureRfbWebsiteReviewQueueTable(db);

  const pending = db
    .prepare(
      `SELECT id, agent_id, agent_name, candidate_url, final_url, evidence, confidence, reason, batch_id
         FROM agents_website_review_queue
        WHERE status = 'pending' AND confidence >= ? AND confidence < ?
        ORDER BY updated_at ASC
        LIMIT ?`,
    )
    .all(RFB_WD_JUDGE_MIN_CONFIDENCE, RFB_WD_JUDGE_MAX_CONFIDENCE_EXCLUSIVE, limit) as RfbWdJudgeQueueRow[];

  // Enrichment write-pause gate (same discipline as POST
  // /rfb-website-review-approve's `apply` path, above) — gated over the
  // WHOLE selected batch before any write, so a paused vertical blocks the
  // batch whole: zero writes, never a partially-applied one. This route has
  // no dry-run mode (every GODKJENN writes), so the gate always runs here,
  // unlike the approve route's `apply`-conditional check.
  if (pending.length > 0) {
    const pauseBlock = enrichmentWritePauseBlockForAgents(
      getDb,
      pending.map((q) => q.agent_id),
    );
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  let approved = 0;
  let rejected = 0;
  const results: Array<{ agent_id: string; verdict: "GODKJENN" | "AVVIS"; reason: string }> = [];

  for (const q of pending) {
    // Cheap structural backstop first — cost control, same ordering
    // contact-candidate-judge.ts's own gateContactCandidates uses: a
    // structurally-defective candidate never spends an LLM call.
    const defect = classifyContactCandidateDefect("website", q.candidate_url);
    if (defect.defective) {
      const note = `judge backstop AVVIS: ${defect.reason ?? "flagged defective"}`;
      rfbWdJudgeReject(db, q.id, note);
      rejected++;
      results.push({ agent_id: q.agent_id, verdict: "AVVIS", reason: note });
      continue;
    }

    let verdict: ContactCandidateJudgeVerdict;
    try {
      verdict = await judgeContactCandidate({
        fieldType: "website",
        candidate: q.candidate_url,
        sourceContext: rfbWdJudgeSourceContext(q),
        businessName: q.agent_name || q.agent_id,
      });
    } catch (err: any) {
      // judgeContactCandidate's own contract never throws, but this loop
      // must fail-closed even if that contract is ever violated — never let
      // one row's unexpected error crash the rest of the batch. No verdict
      // was obtained, so this is an infrastructure failure, not an AVVIS.
      verdict = {
        approved: false,
        reason: `uventet dommerfeil — avvist fail-closed: ${err?.message ?? String(err)}`,
        infraFailure: true,
      };
    }

    if (!verdict.approved) {
      const note = `LLM judge AVVIS: ${verdict.reason ?? "avvist"}`;
      if (verdict.infraFailure) {
        // No model verdict (missing key, network, timeout, non-2xx, bad
        // JSON, thrown error): keep the row 'pending' so a later run can
        // judge it — only the reason is recorded.
        rfbWdJudgeAppendReason(db, q.id, note);
      } else {
        rfbWdJudgeReject(db, q.id, note);
      }
      rejected++;
      results.push({ agent_id: q.agent_id, verdict: "AVVIS", reason: note });
      continue;
    }

    try {
      const w = applyRfbAgentWebsite(db, q.agent_id, q.candidate_url, q.final_url || q.candidate_url, q.batch_id);
      if (w.written) {
        approved++;
        results.push({ agent_id: q.agent_id, verdict: "GODKJENN", reason: verdict.reason ?? "godkjent av LLM-dommer" });
      } else {
        // The judge said GODKJENN, but a write-time guard (fill-only race,
        // owner claim, host already in use, …) still blocked the write —
        // applyRfbAgentWebsite itself already left the row in whatever
        // status that guard implies ('pending' or 'superseded'); this route
        // only layers the judge's own reasoning on top via `reason`.
        const note = `judge GODKJENN but write blocked: ${w.reason}`;
        db.prepare(`UPDATE agents_website_review_queue SET reason = ? WHERE id = ?`).run(note, q.id);
        rejected++;
        results.push({ agent_id: q.agent_id, verdict: "AVVIS", reason: note });
      }
    } catch (err: any) {
      // A pause that went live between this request's batch-level gate and
      // this item's write: applyRfbAgentWebsite's own internal gate caught
      // it. Abort the WHOLE remaining batch with the shared 423, exactly
      // like POST /rfb-website-review-approve does for the same race.
      if (sendEnrichmentWritePausedIfPaused(err, res)) return;
      const note = `judge GODKJENN but write threw: ${err?.message ?? String(err)}`;
      rfbWdJudgeAppendReason(db, q.id, note);
      rejected++;
      results.push({ agent_id: q.agent_id, verdict: "AVVIS", reason: note });
    }
  }

  const stillPendingRow = db
    .prepare(
      `SELECT COUNT(*) AS c FROM agents_website_review_queue
        WHERE status = 'pending' AND confidence >= ? AND confidence < ?`,
    )
    .get(RFB_WD_JUDGE_MIN_CONFIDENCE, RFB_WD_JUDGE_MAX_CONFIDENCE_EXCLUSIVE) as { c: number };

  res.json({
    processed: pending.length,
    approved,
    rejected,
    still_pending: stillPendingRow.c,
    results,
  });
});

// ─── GET /admin/rfb-website-review-queue-staleness (Grep 3 slice 2) ─────────
//
// Read-only queue-age report over ALL `pending` agents_website_review_queue
// rows (every confidence tier, not just the judge band above — a stuck
// >=0.95 row that never got auto-approved, e.g. because auto-approve simply
// hasn't run recently, is just as much an operational staleness signal as a
// stuck judge-band row). Mirrors opplevelser.ts's
// computeGardssalgQueueAgeReport in SHAPE (count/stale_count/oldest_first)
// but is a fresh, LOCAL, RFB-scoped implementation — per this file's own
// header rule ("a fresh, RFB-scoped re-implementation, NOT a call into
// opplevelser.ts") and the explicit instruction not to import
// GS_VTP_QUEUE_STALE_DAYS: this queue's own SLA is 48h (2 days), not
// gårdssalg's 7-day bar, so it needs and gets its own threshold constant.
// Adds `p95_age_days` on top of the gårdssalg report shape — not present
// there today.
export const RFB_WD_REVIEW_QUEUE_STALE_DAYS = 2;

// SQLite `datetime('now')` UTC string -> epoch ms. Local re-implementation
// (not imported) of the same shape as opplevelser.ts's own
// gsVtpParseSqliteUtcMs, per this file's no-opplevelser.ts-imports rule.
function rfbWdParseSqliteUtcMs(raw: string): number {
  const iso = raw.includes("T") ? raw : raw.replace(" ", "T");
  const withZone = /[zZ]$|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(withZone);
  return Number.isFinite(ms) ? ms : NaN;
}

// Pure p95 helper — sort ages ascending, p95 = ages[ceil(0.95*n)-1] for
// n>0, else null (no rows -> no percentile to report; distinct from `0`,
// which would misleadingly claim "queue is instantly fresh"). Exported for
// direct unit testing.
export function rfbWdQueueP95AgeDays(sortedAscendingAges: number[]): number | null {
  const n = sortedAscendingAges.length;
  if (n === 0) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  return sortedAscendingAges[idx];
}

router.get("/rfb-website-review-queue-staleness", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const db = getDb();
  ensureRfbWebsiteReviewQueueTable(db);
  const rows = db
    .prepare(`SELECT agent_id, agent_name, created_at FROM agents_website_review_queue WHERE status = 'pending'`)
    .all() as Array<{ agent_id: string; agent_name: string | null; created_at: string }>;

  const nowMs = Date.now();
  const withAge = rows.map((r) => {
    const createdMs = rfbWdParseSqliteUtcMs(r.created_at);
    const ageDays = Number.isFinite(createdMs) ? Math.max(0, Math.floor((nowMs - createdMs) / 86_400_000)) : 0;
    return { agent_id: r.agent_id, agent_name: r.agent_name, age_days: ageDays };
  });

  const ascendingAges = withAge.map((r) => r.age_days).sort((a, b) => a - b);
  const staleCount = withAge.filter((r) => r.age_days > RFB_WD_REVIEW_QUEUE_STALE_DAYS).length;

  const oldestFirst = [...withAge]
    .sort((a, b) => b.age_days - a.age_days)
    .slice(0, 20)
    .map((r) => ({ agent_id: r.agent_id, agent_name: r.agent_name, age_days: r.age_days }));

  res.json({
    count: withAge.length,
    stale_count: staleCount,
    stale_threshold_days: RFB_WD_REVIEW_QUEUE_STALE_DAYS,
    p95_age_days: rfbWdQueueP95AgeDays(ascendingAges),
    oldest_first: oldestFirst,
  });
});

export default router;
