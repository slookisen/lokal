// ─── Admin: outreach suppression gate + sent-log import (orch-pr-20260614-3) ─
//
// GET  /admin/outreach-candidates
//      Returns producers safe to email, enforcing ALL of:
//        1. verified + correct info: pulls from outreach_ready_pool VIEW for
//           mode=first (no sent_log rows). For mode=second, uses the same
//           underlying conditions but WITHOUT the VIEW's sent_log exclusion —
//           because the VIEW itself excludes all previously-contacted agents,
//           making mode=second impossible if we only query the VIEW.
//        2. cooldown / contacted (outreach_sent_log)
//        3. not replied (crm_contacts → crm_threads → crm_messages direction='in';
//           matched by agent_id AND by contact e-mail, see loadRfbRepliedContactEmails)
//        4. not opted-out (crm_contacts.status != 'active' OR
//                          agent_knowledge.verification_status = 'opt_out')
//        5. not a customer (customerRuleSql: claimed_at OR a verified agent_claims row)
//        6. hard-bounced (email_bounces table, Phase 4.14 / WO #6)
//        7. not on agent_blocklist (orch-pr-20260614-8) — JS post-filter via
//           isBlocked() to guarantee identical normalization to the write path
//        8. not wrong-entity (orch-pr-17) — field_provenance.website_ownership
//           .status == 'unverified' (PR-16 signal). suppressed_counts.website_unverified
//        9. not inference-only on a factual field (orch-pr-17) — products/address/
//           phone flagged in verification_review_reason.inference_only_fields (PR-16
//           signal). suppressed_counts.inference_only
//       10. belt-and-suspenders (2026-07-11 P0 fix): not already emailed per
//           crm_messages (raw outbound marketing sends, matched by RECIPIENT
//           EMAIL) within cooldown_days — independent of outreach_sent_log/
//           agent_id linkage. suppressed_counts.recent_crm_send_email_match.
//           Closes the gap that let a broken crm_contacts.agent_id link (see
//           crm-service.ts resolveContact) leave outreach_sent_log blind to a
//           real send, causing the SAME producer to resurface as "never
//           contacted" on the next batch (91 recipients re-mailed 2-4 days
//           running, 2026-07-04..09 — dev-request outreach-suppression-gate-
//           failure-P0).
//      8 & 9 are ADVISORY/defensive: a row missing the signal is never suppressed,
//      and free-mail (gmail/hotmail) is NEVER a suppression reason.
//
// POST /admin/outreach-sent-log/import
//      Backfill outreach_sent_log from legacy file-based contacted history.
//      Idempotent: rows with the same message_id are skipped.

import { Router, Request, Response } from "express";
import { getDb, isContentQualified, outreachReadyPoolWhereSql, humanAgentViewSql, LEGACY_AGENT_VIEW_SOURCE, POOL_RETAIL_SHOP_GATE_SQL, retailShopPoolBlockers } from "../database/init";
import { isBlocked } from "../services/blocklist-service";
import {
  LISTING_SEEN_AT_SQL,
  LISTING_SOURCE_KIND_SQL,
  LISTING_URL_SQL,
  listingPoolBranchSql,
  poolLinkFreshnessSql,
  rfbOutreachListingSourceEnabled,
} from "../services/rfb-outreach-listing-pool";
import { hasContactRetentionMarkers } from "../services/privacy-retention";
import { customerRuleSql } from "../services/customer-rule";
import { publicListableSql } from "../services/agent-visibility";
import {
  getRecentlyEmailedAddresses,
  getCrossPlatformSuppressors,
  getOpenExperiencesDb,
  agentsHasOrgNrColumn,
  outreachSentLogHasVerticalColumn,
} from "../services/outreach-suppression-signals";
import { buildCrossPlatformIdentity, type CrossPlatformMatch } from "../services/cross-platform-match";
import { dedupeByEmail } from "../services/marketing-dedupe";
import { countRecipientAddressTypes, isColdRecipientAllowed } from "../services/recipient-policy";
import { categoriesLackWebsiteCorroboration } from "../services/cross-source-validator";
import {
  getOutreachMaxTouchVernConfig,
  createMaxTouchStatusLookup,
  OUTREACH_MAX_TOUCH_VERN_DEFAULT_ENABLED,
  OUTREACH_MAX_TOUCH_VERN_DEFAULT_THRESHOLD,
} from "../services/outreach-max-touch-vern";
import { loadRfbPromiseGivenEmails } from "../services/rfb-outreach-promise";
import { loadRfbTwoTouchHeld } from "../services/rfb-outreach-two-touch";
import { loadExpiredHoldEmails } from "../services/expired-address-hold";
import {
  buildOtherPlatformReplyIndex,
  createOtherPlatformReplyShadow,
  otherPlatformHoldReason,
  recordOtherPlatformReplyShadow,
  rfbGateHoldNegativeOtherPlatformEnabled,
  type OtherPlatformReplyHoldReason,
  type OtherPlatformReplyIndex,
} from "../services/rfb-other-platform-replies";
import {
  buildRfbSiblingDomainIndex,
  createSiblingDomainShadow,
  recordSiblingDomainShadow,
  rfbOutreachSiblingDomainHoldEnabled,
  type RfbSiblingDomainIndex,
  type SiblingHoldReason,
} from "../services/rfb-domain-siblings";

import { isCategoryWord } from "./seo";
import { CATEGORY_LABEL_NO } from "./admin-knowledge";

const router = Router();

// dev-request 2026-10-08-outreach-sperre-generiske-produkter: true iff the
// agent_knowledge.products JSON is non-empty and EVERY product name (trimmed,
// case-insensitive) is a platform category display name — the page-facing
// names from routes/seo.ts (isCategoryWord) plus the labels the enrichment
// writes into products[].name (admin-knowledge CATEGORY_LABEL_NO, e.g.
// "Bakervarer"). Empty / absent / malformed → false (never suppresses).
const CATEGORY_LABEL_NAMES: ReadonlySet<string> = new Set(
  Object.values(CATEGORY_LABEL_NO).map((n) => n.trim().toLowerCase()),
);
export function productsAreGenericCategoryNames(productsJson: string | null | undefined): boolean {
  if (!productsJson) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(productsJson);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return false;
  for (const p of parsed) {
    const name = typeof p === "string" ? p : p && typeof (p as any).name === "string" ? (p as any).name : "";
    const norm = name.trim().toLowerCase();
    if (!norm) return false;
    if (!isCategoryWord(norm) && !CATEGORY_LABEL_NAMES.has(norm)) return false;
  }
  return true;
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

// ── Global outreach kill-switch (P0-2026-07-11) ──────────────────────────────
// Single source of truth for "is cold outreach paused". Read by the candidate
// gate (returns 0 candidates) and by the compose cold-outreach send path (blocks
// the send). Exported so both enforce the same flag. Env is read live (not
// cached) so toggling the secret takes effect on the next request without a
// redeploy beyond Fly's secret-set restart.
export function isOutreachPaused(): boolean {
  return String(process.env.OUTREACH_PAUSED ?? "").toLowerCase() === "true";
}

// ── orch-pr-17: data-quality suppression (wrong-entity + inference-only) ──────
//
// Two ADVISORY data-quality signals that PR-16's verifier writes onto each
// agent_knowledge row are read here to keep two classes of bad producers OUT of
// outreach — WITHOUT depending on PR-16 being merged and WITHOUT touching how
// free-mail (gmail/hotmail) producers are handled:
//
//   1. website_ownership = "unverified"  (wrong-entity site, e.g. Grette
//      Andelslandbruk anchored to grettegaard.no). PR-16 stamps this at
//      field_provenance.website_ownership.status. Emailing a producer whose
//      site we could not confirm is theirs risks contacting the wrong business.
//
//   2. inference_only on a FACTUAL field (products / address / phone). PR-16's
//      verifier records the set of factual fields whose only "source" was AI
//      inference (category_inference / seasonal_knowledge / name_analysis /
//      web_search) under verification_review_reason.inference_only_fields, and
//      also tags `inference_only_field:<field>` in its flags. A producer whose
//      factual data is fabricated guesswork must be re-enriched, not emailed.
//
// Both are READ-ONLY here and fully defensive: if the column/JSON/flag is absent
// or malformed on a row, the signal is treated as ABSENT (no suppression) — so a
// row that pre-dates PR-16 is never affected. Free-mail is deliberately NOT a
// suppression reason: a gmail producer with a verified own-site and real factual
// sources stays a candidate. (This is the entire point of orch-pr-17.)

// Factual fields where an inference-only source is a fabrication risk worth
// suppressing on. (products/address/phone per orch-pr-17; "about" is descriptive
// prose, not a factual claim that mis-targets outreach, so it is excluded here.)
const FACTUAL_INFERENCE_FIELDS: ReadonlySet<string> = new Set(["products", "address", "phone"]);

// ── dev-request 2026-09-09-rfb-kategori-og-beskrivelse-provenance-audit ──────
//
// A THIRD data-quality suppression reason, same ADVISORY/defensive family as
// #1/#2 above: `agents.categories` that has never been corroborated from the
// producer's own website. Real failure: "Soli Brug" (an art gallery/café) got
// category "fish" from a bare NACE-code guess, never checked against the real
// site, and outreach mailed them as a fish producer. The dev-request's own
// text names this gate "samme mekanisme som held-for-reenrichment" — that
// name does not exist anywhere in this codebase (grepped src/ — zero
// matches). This is the REAL analogous mechanism: the SAME suppression family
// #1/#2 already use, just with a THIRD read-only signal
// (categoriesLackWebsiteCorroboration, cross-source-validator.ts) —
// deliberately broader than #2's inference-only test (it also fires when
// field_provenance.categories has NO record at all, the common shape for a
// legacy/NACE-seeded row — see that function's own doc comment for why "no
// evidence" and "only-fabricated evidence" are the same claim here).
// suppressed_counts.categories_not_corroborated.

// True iff field_provenance.website_ownership.status === "unverified".
// `fieldProvenanceJson` is the raw agent_knowledge.field_provenance TEXT column.
export function websiteOwnershipUnverified(fieldProvenanceJson: string | null | undefined): boolean {
  if (!fieldProvenanceJson) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fieldProvenanceJson);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const wo = (parsed as Record<string, unknown>).website_ownership;
  if (!wo || typeof wo !== "object") return false;
  return (wo as Record<string, unknown>).status === "unverified";
}

// True iff the verifier flagged a FACTUAL field (products/address/phone) as
// inference-only. Reads PR-16's `inference_only_fields` array out of the
// agent_knowledge.verification_review_reason TEXT column (the persisted
// cross_source_reason JSON). Robust to the column being absent ('{}' / null /
// malformed) — returns false in every such case (no suppression).
export function hasInferenceOnlyFactualField(
  verificationReviewReasonJson: string | null | undefined,
): boolean {
  if (!verificationReviewReasonJson) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(verificationReviewReasonJson);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const fields = (parsed as Record<string, unknown>).inference_only_fields;
  if (!Array.isArray(fields)) return false;
  for (const f of fields) {
    if (typeof f === "string" && FACTUAL_INFERENCE_FIELDS.has(f)) return true;
  }
  return false;
}

// ── Fix 2 (2026-07-15 P0 gate-integrity, dev-request gate-integrity-unverified-
// agent-bypass): defense-in-depth re-verification of the CORE eligibility
// conditions the outreach_ready_pool VIEW enforces. Deliberately narrow — this
// re-checks ONLY verification_status / enrichment_status / email-present /
// non-umbrella, NOT URL-freshness/cooldown/replied/opted-out/etc (those are
// already applied earlier in this same request and are not re-derivable from
// this row shape alone). The point is to catch the row's core verification
// state having drifted between the initial SELECT (Step 1, above) and the
// moment of response, or any other latent divergence class between this
// endpoint and the pool not yet anticipated.
//
// Pure + exported so it's unit-testable in isolation, matching the
// websiteOwnershipUnverified / hasInferenceOnlyFactualField style above.
export interface CoreEligibilityRow {
  verification_status: string | null | undefined;
  enrichment_status: string | null | undefined;
  email: string | null | undefined;
  umbrella_type: string | null | undefined;
  // dev-request 2026-09-05-orch-pr-1-coreeligibility-partial: only needed to
  // decide whether a 'partial' row clears isContentQualified's threshold
  // (about>=80 chars OR products>=3, database/init.ts). A 'rich' row never
  // reads these — callers/fixtures that only ever pass 'rich' rows can omit
  // them entirely.
  about?: string | null | undefined;
  products?: string | unknown[] | null | undefined;
  // dev-request 2026-10-01-rfb-butikker-i-outreach-poolen: retail-shop gate
  // inputs (see retailShopPoolBlockers, database/init.ts). Omitted = unmarked.
  business_type?: string | null | undefined;
  retail_focus?: string | null | undefined;
  field_provenance?: string | null | undefined;
}

export function coreEligibilityCheck(
  row: CoreEligibilityRow | undefined | null,
): { ok: boolean; failedCondition: string | null } {
  if (!row) return { ok: false, failedCondition: "agent_or_knowledge_row_missing" };
  if (row.verification_status !== "verified") {
    return { ok: false, failedCondition: "verification_status_not_verified" };
  }
  // dev-request 2026-09-05-orch-pr-1-coreeligibility-partial: mirrors the
  // outreach_ready_pool VIEW's WIDENED gate (PR #796 / dev-request
  // 2026-09-02-rfb-pool-view-rich-vs-partial) — 'rich' always qualifies;
  // 'partial' also qualifies IFF it clears the same content threshold the
  // VIEW enforces (isContentQualified — the exact POOL_CONTENT_THRESHOLD_SQL
  // predicate mirrored in JS, database/init.ts). This used to be a hard
  // `!== 'rich'` check (dev-request 2026-07-30-outreach-gate-tynne-profiler),
  // which rejected EVERY 'partial' row unconditionally — including the ones
  // #796 deliberately made pool-eligible — so this route's own gate-integrity
  // re-verification (below) silently rejected all of them post-slice and, at
  // low `limit` values, returned an empty candidate list even though the VIEW
  // itself was returning dozens of eligible rows (2026-09-05 production P0).
  if (row.enrichment_status !== "rich") {
    const partialQualifies = row.enrichment_status === "partial" && isContentQualified(row);
    if (!partialQualifies) {
      // A genuinely non-rich, non-qualifying-partial status (thin/null/other)
      // keeps the ORIGINAL label; only a 'partial' row that fails the content
      // threshold gets the NEW label — the two failure reasons are distinct
      // and must not collapse back into one string.
      return {
        ok: false,
        failedCondition:
          row.enrichment_status === "partial" ? "content_threshold_not_met" : "enrichment_status_not_rich",
      };
    }
  }
  if (!row.email || row.email.trim() === "") {
    return { ok: false, failedCondition: "email_missing" };
  }
  if (row.umbrella_type !== null && row.umbrella_type !== undefined) {
    return { ok: false, failedCondition: "umbrella_type_not_null" };
  }
  const retailBlockers = retailShopPoolBlockers(row);
  if (retailBlockers.length > 0) {
    return { ok: false, failedCondition: retailBlockers[0] };
  }
  return { ok: true, failedCondition: null };
}

// ── GET /admin/outreach-candidates ───────────────────────────────────────────
//
// Query params:
//   mode           'first' | 'second'   (required)
//   cooldown_days  integer, default 60
//   limit          integer, 1–500, default 100
//
// mode=first  → agent has NO row in outreach_sent_log
//              (uses outreach_ready_pool VIEW directly — VIEW enforces this)
// mode=second → agent HAS a row whose EARLIEST sent_at is older than cooldown_days
//              (uses the pool base conditions WITHOUT the VIEW's sent_log exclusion)
//
// dev-request 2026-09-19-rfb-marketing-utsending-inn-i-plattformjobben: the
// selection itself lives in computeOutreachCandidates() below, extracted
// verbatim out of this route's handler, so the platform-side daily RFB send
// (services/rfb-marketing-daily.ts) runs the SAME gate this route serves —
// one implementation, not a parallel copy that could drift. The route keeps
// its auth, its mode validation (400) and its try/catch (500); the returned
// object is exactly the JSON body the route has always answered with.

export type OutreachCandidatesMode = "first" | "second";

export interface OutreachCandidatesParams {
  mode: OutreachCandidatesMode;
  /** Parsed exactly as the route parses ?cooldown_days — see parseOutreachCandidatesCooldownDays. */
  cooldownDays: number;
  /** Parsed exactly as the route parses ?limit — see parseOutreachCandidatesLimit. */
  limit: number;
  /**
   * Cap on data_quality_held.producers (default 100, the HTTP route's compact
   * answer). The RFB job passes a higher value so its re-enrichment list is
   * complete.
   */
  dataQualityHeldLimit?: number;
  /**
   * dev-request 2026-11-29-rfb-tynn-profil-egen-tekst-i-stedet-for-hold: when
   * true, a row held back ONLY by generic_products_only and/or
   * categories_not_corroborated (exactly the rows listed in data_quality_held)
   * is a candidate too, tagged with `data_quality_reasons`. Every other
   * suppression still applies. Default false — only the RFB daily job passes
   * it, and only while RFB_THIN_PROFILE_TEXT_ENABLED is on; the HTTP route
   * never does, so its body is unchanged.
   */
  admitDataQualityOnly?: boolean;
  /**
   * dev-request 2026-12-05-rfb-holder-igjen-ved-negativt-svar-paa-opplevagent:
   * the experiences (Opplevagent) database for the other-platform reply rule.
   * Omitted = the handle the server already opened (getOpenExperiencesDb());
   * null = unavailable (the rule holds nobody and the shadow says so).
   */
  experiencesDb?: any | null;
}

export interface OutreachCandidate {
  agent_id: string;
  name: string;
  email: string;
  /**
   * Present only with admitDataQualityOnly, on a candidate admitted although
   * the gate would otherwise hold it: the data-quality reasons it carries
   * (generic_products_only / categories_not_corroborated).
   */
  data_quality_reasons?: string[];
}

/**
 * The two data-quality hold reasons for one agent as its profile reads NOW
 * (same predicates as the gate). The RFB daily job re-reads them after its
 * pre-send homepage refresh, so a profile that got evidence goes back to the
 * ordinary text. Read-only.
 */
export function currentDataQualityHoldReasons(db: ReturnType<typeof getDb>, agentId: string): string[] {
  const row = db
    .prepare(
      `SELECT a.categories AS categories, k.products AS products, k.field_provenance AS field_provenance
         FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE a.id = ?`,
    )
    .get(agentId) as { categories: string | null; products: string | null; field_provenance: string | null } | undefined;
  if (!row) return [];
  const reasons: string[] = [];
  if (productsAreGenericCategoryNames(row.products)) reasons.push("generic_products_only");
  if (categoriesLackWebsiteCorroboration(row.categories, row.field_provenance)) reasons.push("categories_not_corroborated");
  return reasons;
}

/**
 * The JSON body GET /admin/outreach-candidates answers with (200). Typed
 * loosely beyond the fields a caller branches on — the rest of the body
 * (suppressed_counts, cross_platform_cooldown, max_touch_suppressed, …) is
 * reporting, returned as-is.
 */
export interface OutreachCandidatesResult {
  success: true;
  mode: OutreachCandidatesMode;
  paused?: true;
  cooldown_days: number;
  count: number;
  candidates: OutreachCandidate[];
  [key: string]: unknown;
}

/** ?cooldown_days → integer ≥ 1, default 60 (unchanged route semantics). */
/** True when crm_contacts carries the vertical_id column (added by a later migration). */
function crmContactsHasVerticalColumn(db: ReturnType<typeof getDb>): boolean {
  try {
    const cols = (db.prepare(`PRAGMA table_info(crm_contacts)`).all() as Array<{ name: string }>).map((c) => c.name);
    return cols.includes("vertical_id");
  } catch {
    return false;
  }
}

/**
 * Normalized (LOWER(TRIM())) e-mails of RFB crm_contacts that have replied:
 * an inbound crm_messages row through crm_threads, or — once the 24-month
 * retention job deleted the messages — retention_last_inbound_at set.
 * Keyed by e-mail, NOT agent_id, so a reply on a contact row that was never
 * (or only later) linked to the producer still counts. Same vertical only:
 * a contact in another vertical (e.g. experiences) with the same address is
 * a different relationship and does not suppress RFB outreach. Rows from
 * before the vertical_id migration are RFB (COALESCE(…,'rfb'), the same
 * default the schema uses). Read once per run (serverheng slice 5 pattern).
 */
export function loadRfbRepliedContactEmails(db: ReturnType<typeof getDb>): Set<string> {
  const out = new Set<string>();
  const verticalFilter = crmContactsHasVerticalColumn(db) ? "AND COALESCE(c.vertical_id, 'rfb') = 'rfb'" : "";
  for (const r of db
    .prepare(
      `SELECT DISTINCT LOWER(TRIM(c.email)) AS e
         FROM crm_messages m
         JOIN crm_threads t ON t.id = m.thread_id
         JOIN crm_contacts c ON c.id = t.contact_id
        WHERE m.direction = 'in'
          AND c.email IS NOT NULL
          ${verticalFilter}`,
    )
    .all() as Array<{ e: string | null }>) {
    if (r.e) out.add(r.e);
  }
  if (hasContactRetentionMarkers(db)) {
    for (const r of db
      .prepare(
        `SELECT DISTINCT LOWER(TRIM(c.email)) AS e
           FROM crm_contacts c
          WHERE c.retention_last_inbound_at IS NOT NULL
            AND c.email IS NOT NULL
            ${verticalFilter}`,
      )
      .all() as Array<{ e: string | null }>) {
      if (r.e) out.add(r.e);
    }
  }
  return out;
}

export function parseOutreachCandidatesCooldownDays(raw: unknown): number {
  return Math.max(1, parseInt(String(raw ?? "60"), 10) || 60);
}

/** ?limit → integer clamped to 1–500, default 100 (unchanged route semantics). */
export function parseOutreachCandidatesLimit(raw: unknown): number {
  const limitRaw = parseInt(String(raw ?? "100"), 10);
  return Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 100, 1), 500);
}

/**
 * The outreach suppression gate. Pure selection + read-only SQL (no writes).
 * Returns the exact body the route responds with, including the
 * OUTREACH_PAUSED short-circuit (zero candidates) — so every caller of the
 * gate honours the kill-switch the same way.
 *
 * `db` MUST be the getDb() singleton: every query here runs on `db`, but the
 * blocklist check (isBlocked(), services/blocklist-service.ts) reads getDb()
 * itself. A different handle would make the blocklist silently consult
 * another database than every other suppression — so that is refused.
 */
export function computeOutreachCandidates(
  db: ReturnType<typeof getDb>,
  params: OutreachCandidatesParams,
): OutreachCandidatesResult {
  if (db !== getDb()) {
    throw new Error("computeOutreachCandidates: db must be the getDb() singleton (isBlocked() reads getDb())");
  }
  const { mode, cooldownDays, limit } = params;
  const dataQualityHeldCap = params.dataQualityHeldLimit ?? 100;
  const admitDataQualityOnly = params.admitDataQualityOnly === true;

    // ── Global kill-switch (P0-2026-07-11) ──────────────────────────────────
    // OUTREACH_PAUSED=true makes the gate return zero candidates so no batch can
    // pull recipients, regardless of the pool state. Belt-and-suspenders with a
    // paused marketing Cloud Routine: a re-enabled/forgotten routine still gets
    // nothing to send. Reversible via secret (unset / set to anything but true).
    if (isOutreachPaused()) {
      return {
        success: true,
        mode,
        paused: true,
        cooldown_days: cooldownDays,
        count: 0,
        candidates: [],
        note: "outreach is paused (OUTREACH_PAUSED=true)",
      };
    }

    // ── Step 1: pull base pool rows ────────────────────────────────────────────
    //
    // For mode=first: use outreach_ready_pool VIEW (already excludes sent_log agents)
    // For mode=second: use the base SQL without the sent_log exclusion so we can
    //   find agents who were contacted and are now past their cooldown period.
    //
    // Both queries collect suppression metadata via CASE expressions:
    //   - has_replied: inbound crm_message linked via contact → thread → message
    //   - is_opted_out: crm blocked/archived OR verification_status=opt_out
    //   - is_customer: customerRuleSql() — claimed_at OR a verified agent_claims row
    //   - is_hard_bounced: email_bounces.bounce_type IN ('hard','complaint')

    const suppressionCols = `
      CASE WHEN EXISTS (
        SELECT 1
        FROM crm_contacts cc
        JOIN crm_threads ct ON ct.contact_id = cc.id
        JOIN crm_messages cm ON cm.thread_id = ct.id
        WHERE cc.agent_id = a.id
          AND cm.direction = 'in'
      )${
        // Slettefrist slice A: a reply whose messages the 24-month retention
        // job deleted is kept on the contact (retention_last_inbound_at).
        hasContactRetentionMarkers(db)
          ? `
      OR EXISTS (
        SELECT 1 FROM crm_contacts ccr
        WHERE ccr.agent_id = a.id
          AND ccr.retention_last_inbound_at IS NOT NULL
      )`
          : ""
      } THEN 1 ELSE 0 END AS has_replied,
      CASE WHEN (
        EXISTS (
          SELECT 1 FROM crm_contacts cc2
          WHERE cc2.agent_id = a.id
            AND cc2.status != 'active'
        )
        OR EXISTS (
          SELECT 1 FROM agent_knowledge ak2
          WHERE ak2.agent_id = a.id
            AND ak2.verification_status = 'opt_out'
        )
      ) THEN 1 ELSE 0 END AS is_opted_out,
      CASE WHEN ${customerRuleSql("a")} THEN 1 ELSE 0 END AS is_customer,
      -- serverheng slice 5: hard-bounce match is resolved ONCE per run from a
      -- single email_bounces scan (Set below) instead of an unindexed
      -- correlated EXISTS per pool row. email_norm is the SQL-side
      -- LOWER(TRIM()) so the match is byte-identical to the old predicate.
      -- TODO bounce-suppression: also cross-check by agent_id for non-direct-match bounces
      0 AS is_hard_bounced,
      LOWER(TRIM(k.email)) AS email_norm,
      -- orch-pr-17: raw data-quality columns read by the JS post-filter below.
      -- field_provenance carries website_ownership.status; verification_review_reason
      -- carries PR-16's inference_only_fields. Both default to '{}' so they are
      -- always present; the JS helpers treat any non-matching shape as "absent".
      k.field_provenance AS field_provenance,
      k.verification_review_reason AS verification_review_reason,
      -- dev-request 2026-09-09-rfb-kategori-og-beskrivelse-provenance-audit:
      -- raw column read by categoriesLackWebsiteCorroboration below.
      a.categories AS categories,
      k.products AS products,
      -- dev-request 2026-10-08-kryssplattform-karantene-produsent-og-domene:
      -- website + org number feed the cross-platform "same producer" match.
      a.url AS agent_url,
      ${agentsHasOrgNrColumn(db) ? "a.org_nr" : "NULL"} AS org_nr
    `;

    type PoolRow = {
      agent_id: string;
      name: string;
      email: string;
      website: string | null;
      outreach_eligible_at: string | null;
      has_replied: number;
      is_opted_out: number;
      is_customer: number;
      is_hard_bounced: number;
      email_norm: string | null;
      field_provenance: string | null;
      verification_review_reason: string | null;
      categories: string | null;
      products: string | null;
      agent_url: string | null;
      org_nr: string | null;
      // Fix 1 (gate-integrity dedupe tiebreak parity, 2026-07-15): these three
      // mirror admin-outreach-pool.ts exactly so dedupeByEmail()'s tiebreak sees
      // real engagement/rating data here too, instead of silently defaulting to
      // 0/0/0 and falling through to alphabetical-name order (a DIFFERENT winner
      // than outreach-ready-pool would pick for the same email collision).
      views_count: number | null;
      google_rating: number | null;
      google_review_count: number | null;
    };

    let rows: PoolRow[];

    if (mode === "first") {
      // Use the VIEW — it already excludes any agent with a sent_log entry.
      rows = db.prepare(`
        SELECT
          p.agent_id,
          p.name,
          p.email,
          k.website,
          p.outreach_eligible_at,
          k.google_rating,
          k.google_review_count,
          -- orch-pr-20260903-analytics-rollup-slice2: rollup + raw, see the
          -- same expression in admin-outreach-pool.ts. These two endpoints
          -- feed the SAME dedupe tiebreaker and are explicitly documented to
          -- agree on a collision winner, so both must count lifetime views the
          -- same way once pruned raw rows live on in agent_view_daily.
          -- 2026-10-04 (view-stats honesty): HUMAN views only on both halves
          -- (humanAgentViewSql / LEGACY_AGENT_VIEW_SOURCE in database/init.ts).
          0 AS views_count, -- filled once per run below (serverheng slice 5)
          ${suppressionCols}
        FROM outreach_ready_pool p
        INNER JOIN agents a ON a.id = p.agent_id
        INNER JOIN agent_knowledge k ON k.agent_id = p.agent_id
        ORDER BY p.outreach_eligible_at ASC NULLS LAST
      `).all() as PoolRow[];
    } else {
      // mode=second: use the underlying pool conditions WITHOUT sent_log exclusion.
      // We need agents who HAVE been contacted AND are past their cooldown.
      rows = db.prepare(`
        SELECT
          a.id AS agent_id,
          a.name,
          k.email,
          k.website,
          k.outreach_eligible_at,
          k.google_rating,
          k.google_review_count,
          -- orch-pr-20260903-analytics-rollup-slice2: rollup + raw, see above.
          0 AS views_count, -- filled once per run below (serverheng slice 5)
          ${suppressionCols}
        FROM agents a
        INNER JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE
          k.email IS NOT NULL AND k.email != ''
          AND a.umbrella_type IS NULL
          -- dev-request 2026-09-09-outreach-profilkvalitet: this query
          -- re-derives the outreach_ready_pool VIEW's own conditions rather
          -- than reading the VIEW (mode=second's whole point is to include
          -- rows the VIEW's NOT EXISTS outreach_sent_log exclusion would
          -- drop), so the VIEW's new profile-published gate (is_active,
          -- role, is_vetted — see database/init.ts's outreach_ready_pool
          -- comment) has to be mirrored here too, or a re-touch send could
          -- still target a producer whose page 404s.
          AND a.is_active = 1
          AND (a.role IS NULL OR a.role = 'producer')
          AND (a.is_vetted IS NULL OR a.is_vetted = 1)
          -- dev-request 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt:
          -- mirrors the VIEW's shared public-listability predicate too.
          AND ${publicListableSql("a")}
          -- dev-request 2026-10-01-rfb-butikker-i-outreach-poolen: mirrors the
          -- VIEW's retail-shop gate (a re-touch must not reach a shop either).
          AND ${POOL_RETAIL_SHOP_GATE_SQL}
          AND k.verification_status = 'verified'
          AND k.enrichment_status = 'rich'
          -- URL-probe freshness, verbatim as before; with
          -- RFB_OUTREACH_LISTING_SOURCE_ENABLED=true (read per call) also the
          -- VIEW's listing branch (services/rfb-outreach-listing-pool.ts,
          -- dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1, slice 4).
          AND ${poolLinkFreshnessSql()}
        ORDER BY k.outreach_eligible_at ASC NULLS LAST
      `).all() as PoolRow[];
    }

    // serverheng slice 5: lifetime human views (rollup + raw) and hard-bounce
    // emails are read ONCE per run (one GROUP BY each + one Set), not by a
    // correlated subquery per pool row. Same predicates as before, so the
    // per-row values are identical. Rows are only patched when present.
    let repliedEmailsForSiblings: Set<string> = new Set();
    // Addresses that asked for removal (complaint / unsubscribe), from the same
    // single email_bounces scan — read by the sibling hold (point 4) below.
    const removalEmailsForSiblings = new Set<string>();
    {
      const viewsByAgent = new Map<string, number>();
      for (const r of db.prepare(`
        SELECT d.agent_id AS agent_id, SUM(d.view_count) AS n
        FROM agent_view_daily d
        WHERE d.view_source != '${LEGACY_AGENT_VIEW_SOURCE}'
        GROUP BY d.agent_id
      `).all() as Array<{ agent_id: string; n: number | null }>) {
        viewsByAgent.set(r.agent_id, r.n ?? 0);
      }
      for (const r of db.prepare(`
        SELECT v.agent_id AS agent_id, COUNT(*) AS n
        FROM analytics_agent_views v
        WHERE ${humanAgentViewSql("v")}
        GROUP BY v.agent_id
      `).all() as Array<{ agent_id: string; n: number }>) {
        viewsByAgent.set(r.agent_id, (viewsByAgent.get(r.agent_id) ?? 0) + r.n);
      }
      const hardBouncedEmails = new Set<string>();
      for (const r of db.prepare(`
        SELECT LOWER(TRIM(email)) AS e,
               MAX(CASE WHEN bounce_type IN ('complaint', 'unsubscribe') THEN 1 ELSE 0 END) AS removal
        FROM email_bounces
        WHERE bounce_type IN ('hard', 'complaint', 'unsubscribe')
        GROUP BY LOWER(TRIM(email))
      `).all() as Array<{ e: string | null; removal: number }>) {
        if (r.e !== null) {
          hardBouncedEmails.add(r.e);
          if (r.removal === 1) removalEmailsForSiblings.add(r.e);
        }
      }
      // Reply suppression by e-mail (svarsperre): a reply can sit on a
      // crm_contacts row whose agent_id is still NULL (linked later, or never),
      // which the agent_id-keyed has_replied column above cannot see. Resolve
      // once per run the normalized e-mails of RFB contacts with an inbound
      // message (or a retention reply marker) and OR them into has_replied.
      // This can only hold MORE rows back, never let one in.
      const repliedEmails = loadRfbRepliedContactEmails(db);
      repliedEmailsForSiblings = repliedEmails;
      for (const row of rows) {
        row.views_count = viewsByAgent.get(row.agent_id) ?? 0;
        row.is_hard_bounced = row.email_norm !== null && hardBouncedEmails.has(row.email_norm) ? 1 : 0;
        if (row.has_replied !== 1 && row.email_norm !== null && repliedEmails.has(row.email_norm)) {
          row.has_replied = 1;
        }
      }
    }

    // ── Step 2: load outreach_sent_log data for mode-based filtering ──────────
    // P0-2026-07-11: key the cooldown lookup by BOTH agent_id AND recipient_email.
    // agent_id churn (duplicate/re-registered producer rows) means a send recorded
    // under one agent_id must still suppress a pool row that carries a different
    // agent_id but the SAME email. We take MAX(sent_at) over either key.
    const lastSentByAgent = new Map<string, string>();
    const lastSentByEmail = new Map<string, string>();

    if (mode === "second") {
      const sentByAgent = db.prepare(`
        SELECT agent_id, MAX(sent_at) AS last_sent_at
        FROM outreach_sent_log
        WHERE agent_id IS NOT NULL
        GROUP BY agent_id
      `).all() as Array<{ agent_id: string; last_sent_at: string }>;
      for (const r of sentByAgent) lastSentByAgent.set(r.agent_id, r.last_sent_at);

      const sentByEmail = db.prepare(`
        SELECT LOWER(recipient_email) AS email, MAX(sent_at) AS last_sent_at
        FROM outreach_sent_log
        WHERE recipient_email IS NOT NULL AND recipient_email != ''
        GROUP BY LOWER(recipient_email)
      `).all() as Array<{ email: string; last_sent_at: string }>;
      for (const r of sentByEmail) lastSentByEmail.set(r.email, r.last_sent_at);
    }

    const cutoff = new Date(Date.now() - cooldownDays * 86400 * 1000).toISOString();

    // ── steg 4, kriterium 4e: cross-platform cooldown, named ──────────────────
    //
    // dev-request 2026-07-27, 4e: «kampanjen rapporterer «N produsenter hoppet
    // over av kryss-plattform cooldown», med den undertrykkende vertical
    // navngitt. Skal ikke shippes claim-kampanje uten dette.»
    //
    // The 60-day cooldown is deliberately cross-platform: both platforms send
    // FROM the same verified address, so to the recipient and their spam filter
    // this is ONE sender, and a per-vertical cooldown would let us cold-mail the
    // same human twice in a week. Steg 3 kept that correct by stamping
    // outreach_sent_log.vertical_id and scoping only the POOL's exclusion to
    // `o.vertical_id = 'rfb'`.
    //
    // The consequence is invisible without this block. This gate serves RFB, so
    // a producer contacted only via Opplevagent is NOT excluded by the pool VIEW
    // — they arrive here as a candidate, the campaign mails them, and the
    // send-path invariant in crm.ts returns a 429 the campaign reports as a
    // generic failure. The overlap producers (gårdssalg people who are also RFB
    // agents) are exactly the claim campaign's best target list, so the group
    // that vanishes is the group that matters most.
    //
    // Skip them HERE, where the reason is still known, rather than letting them
    // fail one at a time at the send path with the cause erased. This can only
    // ever REMOVE candidates that the send path would refuse anyway — it never
    // admits one.
    //
    // vertical_id is added to outreach_sent_log by a migration (steg 3), so
    // every booted database has it. A database that has NOT run that migration
    // would make this SELECT throw and take the whole gate down with it — the
    // campaign would get no candidates at all, an outreach outage caused by a
    // schema detail. So the column is probed rather than assumed.
    //
    // The degraded path reports `unavailable: true` instead of `count: 0`.
    // A confident zero on a database that cannot answer the question is the
    // same silence 4e exists to remove, one level up.
    // dev-request 2026-09-16-run-verifier-agentids-og-pool-blocker-explain-
    // gate-felt: extracted, unchanged, into outreach-suppression-signals.ts
    // (getCrossPlatformSuppressors) so /admin/pool-blocker-explain can reuse
    // the identical check instead of a parallel reimplementation. Pure
    // extraction — same SQL, same cutoff, same shape.
    // dev-request 2026-10-08-kryssplattform-karantene-produsent-og-domene:
    // the index now matches the same producer (e-mail domain, website, org.nr)
    // and not only the exact address; Opplevagent's provider data is passed so
    // website / org.nr of its sends can match. Best effort — see the helper.
    const crossPlatformSuppressors = getCrossPlatformSuppressors(db, cooldownDays, { expDb: getOpenExperiencesDb() });
    const oslHasVertical = outreachSentLogHasVerticalColumn(db);
    const crossPlatformSkipped: Array<{
      agent_id: string;
      email: string;
      suppressed_by_vertical: string;
      last_sent_at: string;
      match: CrossPlatformMatch;
    }> = [];
    // dev-request 2026-10-10-rfb-homepage-refresh-kategorinavn-som-produkter:
    // rows stopped by a data-quality reason (generic_products_only /
    // categories_not_corroborated) and by nothing else — i.e. they would be
    // candidates if their content were re-enriched. Reporting only; the
    // suppression itself is unchanged.
    const dataQualityHeld: Array<{ agent_id: string; name: string; reasons: string[] }> = [];

    // Most-recent send for a candidate across BOTH keys — agent_id and the
    // immutable recipient_email (populated for every recorded send). Keying on
    // email survives agent_id churn / duplicate producer rows. (null = never
    // contacted.) Reads outreach_sent_log, which is now the complete ledger of
    // cold sends: the v2 triggers record any out/sent message on a no-inbound
    // thread — marketing-batch-* AND compose-* — plus the queued→sent confirm
    // path, and the v3 backfill filled in the historically-missing compose sends.
    // Accepts any row carrying agent_id + email (PoolRow, or a deduped candidate)
    // so it can drive both the cooldown check and the mode=second ordering below.
    const lastSentFor = (row: { agent_id: string; email: string }): string | null => {
      const byAgent = lastSentByAgent.get(row.agent_id) ?? null;
      const byEmail = row.email ? (lastSentByEmail.get(row.email.toLowerCase()) ?? null) : null;
      if (byAgent && byEmail) return byAgent > byEmail ? byAgent : byEmail;
      return byAgent ?? byEmail;
    };

    // ── Step 2b: belt-and-suspenders — independent recipient-email check ──────
    //
    // An invariant that survives EVERY variant of the outreach_sent_log-recording
    // bug class, by reading raw outbound sends straight from crm_messages by
    // RECIPIENT EMAIL — the one fact that's always correct, since it's literally
    // who Resend delivered to — independent of agent_id/crm_contacts linkage OR
    // the trigger firing.
    //
    // Two distinct recording bugs both caused the 2026-07-11 P0 incident:
    //   (a) #233: a broken crm_contacts.agent_id link left the PR-38 trigger
    //       (agent_id IS NOT NULL) blind to marketing-batch sends.
    //   (b) this PR: the marketing agent's phase-2 loop sends via compose-<uuid>
    //       threads (the MAJORITY of the incident — Beiarmat's 07-07/08/09
    //       re-sends were all compose; July: 189 compose vs 95 marketing-batch),
    //       which the old marketing-batch-% trigger never matched.
    // #233's original Step 2b only scanned thread_id LIKE 'marketing-batch-%', so
    // it did NOT cover (b). We broaden the scan to the SAME shape discriminator
    // the v2 trigger uses — an out/sent message on a thread with NO inbound (a
    // cold outreach) — so this independent guard now catches compose- sends too.
    // (marketing-batch threads have no inbound, so #233's cases still match.)
    //
    // dev-request 2026-09-16-run-verifier-agentids-og-pool-blocker-explain-
    // gate-felt: extracted, unchanged, into outreach-suppression-signals.ts
    // (getRecentlyEmailedAddresses) so /admin/pool-blocker-explain can reuse
    // the identical check instead of a parallel reimplementation. Pure
    // extraction — same SQL, same cutoff, same shape.
    const recentlyEmailedAddresses = getRecentlyEmailedAddresses(db, cooldownDays);

    // ── dev-request 2026-11-22-rfb-dubletter-samme-nettsted-sammenslaaing-og-
    // utsending, point 4: the gate sees the whole group ─────────────────────
    // A profile is held back when ANOTHER active RFB profile on the same
    // registrable website domain has replied, opted out / is blocklisted, or
    // was sent to inside cooldown_days (services/rfb-domain-siblings.ts —
    // same domain rule as GET /admin/agents/duplicate-groups; hosted
    // platforms and free-mail domains never group). The index is built once
    // per pass.
    //
    // SHADOW FIRST: enforcement sits behind RFB_OUTREACH_SIBLING_DOMAIN_HOLD_
    // ENABLED (default OFF, read per call). Flag off ⇒ the candidate list is
    // unchanged; sibling_domain_shadow (always returned) counts the profiles
    // that pass every OTHER suppression and that this rule holds / would hold,
    // with up to 20 examples (ids, name, domain, reason — never an address).
    // It can only REMOVE candidates. If the index cannot be built the gate
    // carries on without it and the shadow says `unavailable: true`.
    const siblingHoldEnabled = rfbOutreachSiblingDomainHoldEnabled();
    const siblingShadow = createSiblingDomainShadow(siblingHoldEnabled);
    let siblingIndex: RfbSiblingDomainIndex | null = null;
    try {
      siblingIndex = buildRfbSiblingDomainIndex(db, {
        cooldownDays,
        repliedEmails: repliedEmailsForSiblings,
        removalEmails: removalEmailsForSiblings,
        recentlyEmailedAddresses,
      });
      siblingShadow.shared_domains = siblingIndex.shared_domains;
    } catch (err) {
      siblingShadow.unavailable = true;
      console.error("[outreach-candidates] sibling-domain index failed (gate continues without it):", err);
    }
    const siblingDomainCounts: Record<SiblingHoldReason, number> = {
      replied: 0,
      opted_out: 0,
      blocklisted: 0,
      recently_sent: 0,
    };

    // ── dev-request 2026-12-05-rfb-holder-igjen-ved-negativt-svar-paa-
    // opplevagent: a NEGATIVE (or unclassified) reply in an Opplevagent
    // outreach thread from the same address, or from the same producer
    // (e-mail domain / website / org.nr — cross-platform-match.ts), holds the
    // RFB profile. A positive reply does not; the timed cross-platform
    // cooldown is unchanged. Classification only from what exists
    // (services/rfb-other-platform-replies.ts).
    //
    // SHADOW FIRST: enforcement behind RFB_GATE_HOLD_NEGATIVE_OTHER_PLATFORM
    // (default OFF, read per call). other_platform_reply_shadow (always
    // returned) counts the profiles that pass every OTHER suppression and this
    // rule holds / would hold, with names + reasons, never an address. It can
    // only REMOVE candidates. Without the experiences database, or if the index
    // fails, nobody is held and the shadow says `unavailable: true`.
    const otherPlatformHoldEnabled = rfbGateHoldNegativeOtherPlatformEnabled();
    let otherPlatformIndex: OtherPlatformReplyIndex | null = null;
    try {
      otherPlatformIndex = buildOtherPlatformReplyIndex(
        db,
        params.experiencesDb === undefined ? getOpenExperiencesDb() : params.experiencesDb,
        { removalEmails: removalEmailsForSiblings },
      );
    } catch (err) {
      console.error("[outreach-candidates] other-platform reply index failed (gate continues without it):", err);
    }
    const otherPlatformShadow = createOtherPlatformReplyShadow(otherPlatformHoldEnabled, otherPlatformIndex);
    const otherPlatformCounts: Record<OtherPlatformReplyHoldReason, number> = {
      replied_negative_other_platform: 0,
      replied_unsorted_other_platform: 0,
    };

    // ── Step 3: separate candidates from suppressed ───────────────────────────
    // Internal working shape carries the dedupe tiebreak fields (views_count,
    // google_rating, google_review_count) through dedupe + ordering + capping.
    // The public response never leaks these — they're stripped back out to
    // {agent_id, name, email} in the final .map() right before res.json().
    type InternalCandidate = {
      agent_id: string;
      name: string;
      email: string;
      views_count: number | null;
      google_rating: number | null;
      google_review_count: number | null;
      /** admitDataQualityOnly only — see OutreachCandidate.data_quality_reasons. */
      data_quality_reasons?: string[];
    };
    const candidates: InternalCandidate[] = [];
    let contactedOrCooldownCount = 0;
    let repliedCount = 0;
    let optedOutCount = 0;
    let customerCount = 0;
    let hardBouncedCount = 0;
    let blocklistedCount = 0;
    // orch-pr-17 data-quality counters
    let websiteUnverifiedCount = 0;
    let inferenceOnlyCount = 0;
    let categoriesNotCorroboratedCount = 0;
    // Step 2b belt-and-suspenders counter
    let recentCrmSendCount = 0;
    // dev-request 2026-08-29-outreach-max-touch-vern counter + detail list
    let maxTouchSuppressedCount = 0;
    // recipient-policy counter (lokal#997 key; malformed addresses only since 2026-10-08)
    let personalAddressCount = 0;
    let genericProductsOnlyCount = 0;
    // dev-request 2026-11-15-rfb-utsending-loftesetning-holdes (mode=second only)
    let promiseGivenCount = 0;
    const promiseGivenEmails = mode === "second" ? loadRfbPromiseGivenEmails(db) : null;
    // dev-request 2026-12-13-oppfolgingstekster-uten-loftet-rfb-og-opplevagent-
    // runde-2-3 (mode=second only): at most two cold RFB e-mails. The v5 second
    // touch is not promise_given and max_touch_suppressed holds only from its
    // threshold (3), so an address/agent that already had its second touch is
    // dropped HERE, before the limit cut — otherwise those rows (oldest contact
    // first) would fill the job's fetch limit and crowd out real second
    // touches. Same rule as the job's own re-check (services/rfb-outreach-two-touch.ts).
    let maxTwoTouchesCount = 0;
    const twoTouchHeld = mode === "second" ? loadRfbTwoTouchHeld(db) : null;
    // dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 8:
    // addresses whose mail expired undelivered («Message expired»), read once per
    // pass. Keyed on the exact address — a new address for the producer passes.
    let expiredHoldCount = 0;
    const expiredHoldEmails = loadExpiredHoldEmails(db);
    const maxTouchSuppressedList: Array<{
      agent_id: string;
      email: string;
      send_count: number;
      last_sent_at: string | null;
      threshold: number;
    }> = [];

    // ── dev-request 2026-08-29-outreach-max-touch-vern ────────────────────────
    // Never send new cold outreach to an address that already has >= threshold
    // prior outreach_sent_log rows (ANY vertical) AND zero inbound messages
    // EVER. Address-based, not mode-based (services/outreach-max-touch-vern.ts)
    // — mode=first rows are guaranteed 0 prior sends by construction
    // (outreach_ready_pool VIEW already excludes any sent_log agent), so BOTH
    // the config read and the per-row check are scoped to mode=second: this
    // changes nothing about mode=first's result set OR its query surface (a
    // literal "do not touch mode=first", not just a behaviorally-inert no-op).
    // Config read once — a live admin change (GET/POST /admin/outreach-max-
    // touch-vern) takes effect on the very next request, no restart.
    // The mode=first placeholder is purely cosmetic (the response's own
    // max_touch_suppressed.enabled/threshold fields) — mode=first never
    // computes a per-row suppressedForMaxTouch, so this value is never
    // actually enforced; it exists only so a mode=first caller sees a
    // sane, JSON-safe default rather than an unread DB config.
    const maxTouchConfig =
      mode === "second"
        ? getOutreachMaxTouchVernConfig(db)
        : {
            enabled: OUTREACH_MAX_TOUCH_VERN_DEFAULT_ENABLED,
            threshold: OUTREACH_MAX_TOUCH_VERN_DEFAULT_THRESHOLD,
            updated_at: null,
            updated_by: null,
            note: null,
            is_default: true,
          };
    let maxTouchLookup: ReturnType<typeof createMaxTouchStatusLookup> | null = null;

    for (const row of rows) {
      let isContactedOrCooldown = false;

      if (mode === "first") {
        // The VIEW guarantees no sent_log agents; this will always be false.
        // (Kept for clarity — if VIEW is ever replaced, this guard still works.)
        isContactedOrCooldown = false;
      } else {
        // mode=second: eligible only if contacted (by agent_id OR email) AND the
        // most-recent contact is OUTSIDE the cooldown window.
        const lastSent = lastSentFor(row);
        if (!lastSent) {
          // Never contacted — not eligible for second outreach
          isContactedOrCooldown = true;
        } else if (lastSent >= cutoff) {
          // Most-recent contact still within cooldown → suppress
          isContactedOrCooldown = true;
        }
        // else: last send is outside cooldown → eligible for second touch
      }

      const suppressedForContacted = isContactedOrCooldown;
      const suppressedForReplied = row.has_replied === 1;
      const suppressedForOptOut = row.is_opted_out === 1;
      const suppressedForCustomer = row.is_customer === 1;
      const suppressedForBounce = row.is_hard_bounced === 1;
      // Blocklist check: JS post-filter via isBlocked() to guarantee the same
      // normalization (normalizeDomain, normalizeName) as the write path. The
      // candidate set is small at this point so the per-row SELECT is cheap.
      const suppressedForBlocklist = isBlocked({
        agentId: row.agent_id,
        name: row.name,
        email: row.email,
        website: row.website ?? undefined,
      }).blocked;

      // ── orch-pr-17: wrong-entity site (website_ownership=unverified) ─────────
      // Read-only on the row's field_provenance JSON; absent/malformed → false.
      const suppressedForWebsiteUnverified = websiteOwnershipUnverified(row.field_provenance);
      // ── orch-pr-17: inference-only factual field (products/address/phone) ────
      // Read-only on PR-16's verification_review_reason.inference_only_fields;
      // absent/malformed → false. Free-mail is NEVER a reason here.
      const suppressedForInferenceOnly = hasInferenceOnlyFactualField(row.verification_review_reason);
      // ── dev-request 2026-09-09-rfb-kategori-og-beskrivelse-provenance-audit ──
      // Categories present but never corroborated from the producer's own
      // website (no website_homepage/owner record in field_provenance.categories
      // — see categoriesLackWebsiteCorroboration's own doc comment for why this
      // is broader than suppressedForInferenceOnly above). Read-only, advisory,
      // defensive: absent/malformed columns → false → never suppresses.
      const suppressedForCategoriesNotCorroborated = categoriesLackWebsiteCorroboration(
        row.categories,
        row.field_provenance,
      );
      // Belt-and-suspenders (Step 2b) — see comment above. Independent of
      // agent_id/outreach_sent_log; catches a producer we already emailed even if
      // that send's agent_id link is broken/missing.
      const suppressedForRecentCrmSend = recentlyEmailedAddresses.has(row.email.trim().toLowerCase());
      // dev-request 2026-08-29-outreach-max-touch-vern — address-based, so
      // only computed where it can ever fire (mode=second; mode=first is
      // guaranteed 0 prior sends, see the comment on maxTouchConfig above).
      // Serverheng skive 6: one batched read per call instead of two full
      // scans per row (createMaxTouchStatusLookup, identical results).
      if (mode === "second" && !maxTouchLookup) maxTouchLookup = createMaxTouchStatusLookup(db, maxTouchConfig);
      const maxTouchStatus = mode === "second" && maxTouchLookup ? maxTouchLookup(row.email) : null;
      const suppressedForMaxTouch = maxTouchStatus?.suppressed ?? false;
      if (suppressedForMaxTouch && maxTouchStatus) {
        maxTouchSuppressedList.push({
          agent_id: row.agent_id,
          email: row.email,
          send_count: maxTouchStatus.send_count,
          last_sent_at: maxTouchStatus.last_sent_at,
          threshold: maxTouchStatus.threshold,
        });
      }
      // Recipient policy (dev-request 2026-10-08-mottakerpolicy-alle-adresser):
      // every well-formed address may be mailed; only a malformed one is held
      // here. See services/recipient-policy.ts. Applies in both modes.
      const suppressedForPersonalAddress = !isColdRecipientAllowed(row.email);
      // steg 4 / 4e — see the map construction above.
      const crossPlatformFound = crossPlatformSuppressors.find(
        buildCrossPlatformIdentity({
          email: row.email,
          // RFB website of record: COALESCE(agent_knowledge.website, agents.url)
          website: (row.website ?? "").trim() || row.agent_url,
          orgNr: row.org_nr,
        }),
      );
      const suppressedForCrossPlatform = crossPlatformFound !== undefined;
      if (crossPlatformFound) {
        crossPlatformSkipped.push({
          agent_id: row.agent_id,
          email: row.email,
          suppressed_by_vertical: crossPlatformFound.hit.vertical,
          last_sent_at: crossPlatformFound.hit.last_sent_at,
          match: crossPlatformFound.match,
        });
      }

      // dev-request 2026-10-08-outreach-sperre-generiske-produkter: every
      // product is a bare category name → the profile shows obvious errors.
      const suppressedForGenericProducts = productsAreGenericCategoryNames(row.products);
      // dev-request 2026-11-15-rfb-utsending-loftesetning-holdes: this address
      // got a template that promises not to write again (services/rfb-outreach-promise.ts).
      const suppressedForPromiseGiven =
        promiseGivenEmails !== null && promiseGivenEmails.has(row.email.trim().toLowerCase());
      const suppressedForMaxTwoTouches = twoTouchHeld !== null && twoTouchHeld.has(row.email, row.agent_id);
      // Point 8: «Message expired» on this exact address (both modes).
      const suppressedForExpiredHold = expiredHoldEmails.has(row.email.trim().toLowerCase());

      // Point 4 (sibling hold) — see the index construction above.
      const siblingHit = siblingIndex
        ? siblingIndex.lookup({ agent_id: row.agent_id, website: row.website, agent_url: row.agent_url })
        : null;
      const suppressedForSiblingDomain = siblingHoldEnabled && siblingHit !== null;
      if (suppressedForSiblingDomain && siblingHit) siblingDomainCounts[siblingHit.reason]++;

      // Other-platform (Opplevagent) reply — see the index construction above.
      const otherPlatformHit =
        otherPlatformIndex && !otherPlatformIndex.unavailable
          ? otherPlatformIndex.find(
              buildCrossPlatformIdentity({
                email: row.email,
                website: (row.website ?? "").trim() || row.agent_url,
                orgNr: row.org_nr,
              }),
            ) ?? null
          : null;
      const otherPlatformReason = otherPlatformHit ? otherPlatformHoldReason(otherPlatformHit.hit.verdict) : null;
      const suppressedForOtherPlatformReply = otherPlatformHoldEnabled && otherPlatformReason !== null;
      if (suppressedForOtherPlatformReply && otherPlatformReason) otherPlatformCounts[otherPlatformReason]++;

      if (suppressedForContacted) contactedOrCooldownCount++;
      if (suppressedForReplied) repliedCount++;
      if (suppressedForOptOut) optedOutCount++;
      if (suppressedForCustomer) customerCount++;
      if (suppressedForBounce) hardBouncedCount++;
      if (suppressedForBlocklist) blocklistedCount++;
      if (suppressedForWebsiteUnverified) websiteUnverifiedCount++;
      if (suppressedForInferenceOnly) inferenceOnlyCount++;
      if (suppressedForCategoriesNotCorroborated) categoriesNotCorroboratedCount++;
      if (suppressedForRecentCrmSend) recentCrmSendCount++;
      if (suppressedForMaxTouch) maxTouchSuppressedCount++;
      if (suppressedForPersonalAddress) personalAddressCount++;
      if (suppressedForGenericProducts) genericProductsOnlyCount++;
      if (suppressedForPromiseGiven) promiseGivenCount++;
      if (suppressedForMaxTwoTouches) maxTwoTouchesCount++;
      if (suppressedForExpiredHold) expiredHoldCount++;

      // dev-request 2026-11-29-rfb-tynn-profil-egen-tekst-i-stedet-for-hold:
      // the data-quality reasons of a row held ONLY by them (set below), so
      // admitDataQualityOnly can let it through. Sibling hold included.
      let dataQualityOnlyReasons: string[] | null = null;
      if (suppressedForGenericProducts || suppressedForCategoriesNotCorroborated) {
        const otherReason =
          suppressedForContacted ||
          suppressedForReplied ||
          suppressedForOptOut ||
          suppressedForCustomer ||
          suppressedForBounce ||
          suppressedForBlocklist ||
          suppressedForWebsiteUnverified ||
          suppressedForInferenceOnly ||
          suppressedForRecentCrmSend ||
          suppressedForCrossPlatform ||
          suppressedForMaxTouch ||
          suppressedForPromiseGiven ||
          suppressedForMaxTwoTouches ||
          suppressedForExpiredHold ||
          suppressedForPersonalAddress ||
          suppressedForSiblingDomain ||
          suppressedForOtherPlatformReply;
        if (!otherReason) {
          const reasons: string[] = [];
          if (suppressedForGenericProducts) reasons.push("generic_products_only");
          if (suppressedForCategoriesNotCorroborated) reasons.push("categories_not_corroborated");
          dataQualityHeld.push({ agent_id: row.agent_id, name: row.name, reasons });
          dataQualityOnlyReasons = reasons;
        }
      }

      if (admitDataQualityOnly && dataQualityOnlyReasons) {
        // Held only by data quality (and not by an enforced sibling hold —
        // that is in otherReason above). The sibling shadow still records it.
        if (siblingHit) recordSiblingDomainShadow(siblingShadow, row, siblingHit);
        if (otherPlatformHit) recordOtherPlatformReplyShadow(otherPlatformShadow, row, otherPlatformHit);
        candidates.push({
          agent_id: row.agent_id,
          name: row.name,
          email: row.email,
          views_count: row.views_count,
          google_rating: row.google_rating,
          google_review_count: row.google_review_count,
          data_quality_reasons: dataQualityOnlyReasons,
        });
      } else if (
        !suppressedForContacted &&
        !suppressedForReplied &&
        !suppressedForOptOut &&
        !suppressedForCustomer &&
        !suppressedForBounce &&
        !suppressedForBlocklist &&
        !suppressedForWebsiteUnverified &&
        !suppressedForInferenceOnly &&
        !suppressedForCategoriesNotCorroborated &&
        !suppressedForRecentCrmSend &&
        !suppressedForCrossPlatform &&
        !suppressedForMaxTouch &&
        !suppressedForPromiseGiven &&
        !suppressedForMaxTwoTouches &&
        !suppressedForExpiredHold &&
        !suppressedForPersonalAddress &&
        !suppressedForGenericProducts
      ) {
        if (siblingHit) {
          // Otherwise a candidate: this is exactly what the sibling hold changes.
          recordSiblingDomainShadow(siblingShadow, row, siblingHit);
          if (suppressedForSiblingDomain) continue;
        }
        if (otherPlatformHit) {
          // Same for the other-platform reply rule (a positive reply is only counted).
          recordOtherPlatformReplyShadow(otherPlatformShadow, row, otherPlatformHit);
          if (suppressedForOtherPlatformReply) continue;
        }
        candidates.push({
          agent_id: row.agent_id,
          name: row.name,
          email: row.email,
          views_count: row.views_count,
          google_rating: row.google_rating,
          google_review_count: row.google_review_count,
        });
      }
    }

    // ── Email-level dedupe (parity with /admin/outreach-ready-pool, WO-20/PR-21).
    // Two DISTINCT agent records can share one recipient email (e.g. duplicate
    // producer rows "Finnskoghonning" + "Finnskogen Honning" both → post@finnskoghonning.no).
    // The suppression gate above is keyed per agent_id, so both pass and the human
    // receives two "Hei <agent>!" mails in a single batch (e48 incident 2026-06-20).
    // Collapse to one winner per email (highest views > Google score > name asc);
    // the rest stay eligible next batch. Pure in-memory selection, no DB write —
    // mirrors the outreach-ready-pool endpoint exactly.
    const deduped = dedupeByEmail(candidates);

    // ── mode=second: "eldst-kontaktet-først" ordering (2026-07-12, Daniel) ─────
    // Prioritize the producers whose last contact is LONGEST ago, so a limit-
    // capped second-touch batch reaches the most-overdue email-nr2 candidates
    // first. This changes ONLY the order — every suppression above (blocklist,
    // replied, opt-out, customer, hard-bounce, wrong-entity, inference-only,
    // cooldown, recent-crm-send) is already applied, so a blocklisted or
    // already-replied producer is never in `deduped.selected` to begin with.
    // mode=first keeps its outreach_eligible_at ASC order (never-contacted rows
    // have no last-contact date to sort on).
    let ordered = deduped.selected;
    if (mode === "second") {
      ordered = [...deduped.selected].sort((a, b) => {
        const la = lastSentFor(a);
        const lb = lastSentFor(b);
        if (la === lb) return 0;
        if (la === null) return 1;   // never-contacted (defensive) → last
        if (lb === null) return -1;
        // outreach_sent_log.sent_at holds mixed formats — app ISO ("…T…Z") and
        // the trigger/backfill SQLite fallback ("YYYY-MM-DD HH:MM:SS", space at
        // index 10). Normalize the separator so same-calendar-day ties order by
        // true time (space<'T' would otherwise sort a same-day SQLite row ahead
        // of an earlier-in-the-day ISO row). Cross-day order was already correct
        // (the YYYY-MM-DD prefix is uniform); this only tightens the tie-break.
        const na = la.replace(" ", "T");
        const nb = lb.replace(" ", "T");
        return na < nb ? -1 : na > nb ? 1 : 0; // ascending → oldest contact first
      });
    }

    // ── Fix 2 (2026-07-15 P0 gate-integrity): fresh, independent re-verification
    // pass over the FULL `ordered` list (not just the capped page). Genuinely
    // independent — a brand-new db.prepare(...).all(...) call, not a reuse of
    // the in-memory `rows`/`candidates` computed above — so it catches drift
    // between the initial SELECT and this moment. This can only REMOVE a
    // candidate from the response, never add one.
    //
    // dev-request 2026-09-05-orch-pr-1-coreeligibility-partial (item 5): this
    // now runs BEFORE the limit cap (was: cap first, then re-verify only the
    // capped page). Re-verifying only the top-`limit` slice meant a run of
    // rejected candidates at the front of `ordered` could return FEWER than
    // `limit` results — or zero — even when enough eligible candidates existed
    // further down the ranked list. Re-verifying the whole list first and
    // capping the survivors backfills from `ordered` for free.
    let gateIntegrityViolations = 0;
    let eligibleOrdered = ordered;
    if (ordered.length > 0) {
      const ids = ordered.map((c) => c.agent_id);
      const placeholders = ids.map(() => "?").join(",");
      const recheckRows = db.prepare(`
        SELECT
          a.id AS agent_id,
          k.verification_status,
          k.enrichment_status,
          k.email,
          a.umbrella_type,
          k.about,
          k.products,
          a.business_type,
          a.retail_focus,
          k.field_provenance
        FROM agents a
        LEFT JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE a.id IN (${placeholders})
      `).all(...ids) as Array<{
        agent_id: string;
        verification_status: string | null;
        enrichment_status: string | null;
        email: string | null;
        umbrella_type: string | null;
        about: string | null;
        products: string | null;
        business_type: string | null;
        retail_focus: string | null;
        field_provenance: string | null;
      }>;
      const recheckById = new Map(recheckRows.map((r) => [r.agent_id, r]));

      eligibleOrdered = ordered.filter((c) => {
        const fresh = recheckById.get(c.agent_id);
        const result = coreEligibilityCheck(fresh);
        if (!result.ok) {
          gateIntegrityViolations++;
          console.error(
            `P0-ALERT: gate-integrity re-verification failed — mode=${mode} agent_id=${c.agent_id} condition=${result.failedCondition}`,
          );
          return false;
        }
        return true;
      });
    }

    // Cap by limit AFTER suppression + dedupe + ordering + gate-integrity re-check.
    const finalCandidates = eligibleOrdered.slice(0, limit);

    return {
      success: true,
      mode,
      cooldown_days: cooldownDays,
      count: finalCandidates.length,
      candidates: finalCandidates.map((c) => ({
        agent_id: c.agent_id,
        name: c.name,
        email: c.email,
        ...(c.data_quality_reasons ? { data_quality_reasons: c.data_quality_reasons } : {}),
      })),
      dedupe_by_email: true,
      dedupe_suppressed_count: deduped.suppressed.length,
      dedupe_email_collision_groups: deduped.emails_with_collisions,
      gate_integrity_violations: gateIntegrityViolations,
      suppressed_counts: {
        contacted_or_cooldown: contactedOrCooldownCount,
        replied: repliedCount,
        opted_out: optedOutCount,
        customer: customerCount,
        hard_bounced: hardBouncedCount,
        blocklisted: blocklistedCount,
        // orch-pr-17: new data-quality suppression reasons
        website_unverified: websiteUnverifiedCount,
        inference_only: inferenceOnlyCount,
        // dev-request 2026-09-09-rfb-kategori-og-beskrivelse-provenance-audit
        categories_not_corroborated: categoriesNotCorroboratedCount,
        // Step 2b: belt-and-suspenders recipient-email match (agent_id-independent)
        recent_crm_send_email_match: recentCrmSendCount,
        // dev-request 2026-08-29-outreach-max-touch-vern
        max_touch_suppressed: maxTouchSuppressedCount,
        // dev-request 2026-11-15-rfb-utsending-loftesetning-holdes (mode=second; 0 in mode=first)
        promise_given: promiseGivenCount,
        // dev-request 2026-12-13-oppfolgingstekster-uten-loftet-rfb-og-opplevagent-
        // runde-2-3 (mode=second; 0 in mode=first): already had the second touch.
        max_two_touches: maxTwoTouchesCount,
        // dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 8:
        // the address's last mail expired undelivered («Message expired»).
        expired_hold: expiredHoldCount,
        // steg 4 / 4e: skipped because ANOTHER platform mailed this address
        // inside the window. Overlaps with contacted_or_cooldown in mode=second
        // (where lastSentFor already reads every vertical) — the counters are
        // reasons, not a partition, so they are not expected to sum to the
        // suppressed total.
        cross_platform_cooldown: crossPlatformSkipped.length,
        // Key kept from lokal#997. Under the 2026-10-08 policy (all valid
        // addresses) it only counts a malformed or empty address.
        personal_address: personalAddressCount,
        // dev-request 2026-10-08-outreach-sperre-generiske-produkter
        generic_products_only: genericProductsOnlyCount,
        // dev-request 2026-11-22 point 4: another active RFB profile on the same
        // website domain replied / opted out / is blocklisted / was sent to in
        // the cooldown. Counted only while RFB_OUTREACH_SIBLING_DOMAIN_HOLD_ENABLED
        // is on (it suppresses nothing otherwise — see sibling_domain_shadow).
        sibling_domain_replied: siblingDomainCounts.replied,
        sibling_domain_opted_out: siblingDomainCounts.opted_out,
        sibling_domain_blocklisted: siblingDomainCounts.blocklisted,
        sibling_domain_recently_sent: siblingDomainCounts.recently_sent,
        // dev-request 2026-12-05-rfb-holder-igjen-ved-negativt-svar-paa-opplevagent:
        // a negative / unclassified Opplevagent reply from the same producer.
        // Counted only while RFB_GATE_HOLD_NEGATIVE_OTHER_PLATFORM is on (it
        // suppresses nothing otherwise — see other_platform_reply_shadow).
        replied_negative_other_platform: otherPlatformCounts.replied_negative_other_platform,
        replied_unsorted_other_platform: otherPlatformCounts.replied_unsorted_other_platform,
      },
      // 4e proper: the count alone would still leave "hvorfor" unanswered, so
      // the suppressing platform is named per producer. Bounded at 100 so a wide
      // overlap cannot balloon the response; `truncated` says when it bit,
      // because a silently short list is the failure mode this criterion exists
      // to close.
      cross_platform_cooldown: {
        // Absent column → the question could not be asked. Say so rather than
        // answering 0, which reads as "no overlap producers were skipped".
        ...(oslHasVertical
          ? {}
          : {
              unavailable: true,
              unavailable_reason:
                "outreach_sent_log.vertical_id is missing on this database (the steg-3 migration has not run), " +
                "so the cross-platform breakdown could not be computed. This is NOT a measured zero.",
            }),
        count: crossPlatformSkipped.length,
        by_match: crossPlatformSkipped.reduce<Record<string, number>>((acc, s) => {
          acc[s.match] = (acc[s.match] ?? 0) + 1;
          return acc;
        }, {}),
        by_vertical: crossPlatformSkipped.reduce<Record<string, number>>((acc, s) => {
          acc[s.suppressed_by_vertical] = (acc[s.suppressed_by_vertical] ?? 0) + 1;
          return acc;
        }, {}),
        truncated: crossPlatformSkipped.length > 100,
        producers: crossPlatformSkipped.slice(0, 100),
        note:
          "Skipped because another platform cold-mailed this producer inside the cooldown window " +
          "(same address, same non-free-mail e-mail domain, same website or same org.nr — see `match`). " +
          "The cooldown is cross-platform on purpose: both platforms send from the same address, so " +
          "the recipient sees one sender. These are not lost — they become eligible when the window passes.",
      },
      // dev-request 2026-08-29-outreach-max-touch-vern: surfaced explicitly,
      // never silently dropped — an address hitting suppressed_counts.
      // max_touch_suppressed must be visible HERE with its reason, not just
      // absent from `candidates`. Bounded at 100, same truncation convention
      // as cross_platform_cooldown above.
      max_touch_suppressed: {
        enabled: maxTouchConfig.enabled,
        threshold: maxTouchConfig.threshold,
        count: maxTouchSuppressedList.length,
        truncated: maxTouchSuppressedList.length > 100,
        producers: maxTouchSuppressedList.slice(0, 100).map((p) => ({
          agent_id: p.agent_id,
          email: p.email,
          reason: "max_touch_suppressed",
          send_count: p.send_count,
          threshold: p.threshold,
          last_sent_at: p.last_sent_at,
        })),
        note:
          "Excluded because this address already has >= threshold prior outreach_sent_log rows " +
          "(any vertical) and has NEVER sent an inbound reply. An inbound reply lifts the suppression " +
          "without resetting the send-count history. Threshold/on-off are admin-configurable, no " +
          "deploy needed — GET/POST /admin/outreach-max-touch-vern.",
      },
      // dev-request 2026-10-08-mottakerpolicy-alle-adresser: what kind of
      // address each selected candidate has (reporting only, not a filter).
      // Last key, so the existing body key order is unchanged.
      recipient_address_types: countRecipientAddressTypes(finalCandidates.map((c) => c.email)),
      // dev-request 2026-10-10-rfb-homepage-refresh-kategorinavn-som-produkter:
      // named producers held back ONLY by generic_products_only /
      // categories_not_corroborated, so the RFB job can list them for
      // re-enrichment. Appended last — existing key order unchanged.
      data_quality_held: {
        count: dataQualityHeld.length,
        truncated: dataQualityHeld.length > dataQualityHeldCap,
        producers: dataQualityHeld.slice(0, dataQualityHeldCap),
      },
      // dev-request 2026-11-22 point 4: shadow report of the sibling hold,
      // returned regardless of the flag. Appended last — existing key order unchanged.
      sibling_domain_shadow: siblingShadow,
      // dev-request 2026-12-05-rfb-holder-igjen-ved-negativt-svar-paa-opplevagent:
      // shadow report of the other-platform reply rule, returned regardless of
      // the flag (names + reasons, no addresses). Appended last.
      other_platform_reply_shadow: otherPlatformShadow,
    };
}

router.get("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const db = getDb();

    const mode = String(req.query.mode ?? "").toLowerCase();
    if (mode !== "first" && mode !== "second") {
      res.status(400).json({ success: false, error: "mode must be 'first' or 'second'" });
      return;
    }

    res.json(
      computeOutreachCandidates(db, {
        mode,
        cooldownDays: parseOutreachCandidatesCooldownDays(req.query.cooldown_days),
        limit: parseOutreachCandidatesLimit(req.query.limit),
      }),
    );
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

// ── GET /admin/outreach-candidates/listing-source-preview ────────────────────
//
// dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-og-
// hanen, slice 4: before Daniel turns RFB_OUTREACH_LISTING_SOURCE_ENABLED on
// he sees who the listing branch would let into the outreach pool — name and
// source, NO addresses. Read-only, zero writes, works whether the flag is on
// or off (that is its purpose). The rows are exactly those the
// outreach_ready_pool VIEW's WHERE (outreachReadyPoolWhereSql, database/
// init.ts) admits through the listing branch: every other pool gate
// (e-mail present, umbrella, is_active/role/is_vetted, public-listable,
// verified, enrichment + content threshold, own-platform domain, retail gate,
// outreach_sent_log) applies unchanged. The send-time suppression checks of
// computeOutreachCandidates (replied, opt-out, bounce, blocklist, …) are not
// applied here. Never returns e-mail or phone.
export interface ListingSourcePreviewRow {
  agent_id: string;
  name: string | null;
  city: string | null;
  source: "bondensmarked" | "hanen";
  listing_url: string | null;
  listing_seen_at: string | null;
}

export function computeListingSourcePreview(db: any): {
  success: true;
  flag_enabled: boolean;
  count: number;
  rows: ListingSourcePreviewRow[];
} {
  const rows = db
    .prepare(
      `SELECT a.id AS agent_id,
              a.name AS name,
              a.city AS city,
              ${LISTING_SOURCE_KIND_SQL} AS source,
              ${LISTING_URL_SQL} AS listing_url,
              ${LISTING_SEEN_AT_SQL} AS listing_seen_at
         FROM agents a
   INNER JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE ${outreachReadyPoolWhereSql(listingPoolBranchSql())}
     ORDER BY a.name COLLATE NOCASE ASC, a.id ASC`,
    )
    .all() as ListingSourcePreviewRow[];
  return { success: true, flag_enabled: rfbOutreachListingSourceEnabled(), count: rows.length, rows };
}

router.get("/listing-source-preview", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    res.json(computeListingSourcePreview(getDb()));
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

// ── GET /admin/outreach-sent-log/audit ────────────────────────────────────────
//
// dev-request 2026-07-30-outreach-gate-tynne-profiler, item 2: the missing read
// path Daniel's observation ("flere outreach-eposter til korte/tynne profiler")
// couldn't be checked against — outreach_sent_log had no admin-GET at all before
// this. Read-only measurement tool, same shape as admin-contact-write-guard-
// audit.ts: full scan, zero writes, no `apply` mode.
//
// Joins every outreach_sent_log row to the agent's CURRENT agent_knowledge state
// (not a point-in-time snapshot — the log doesn't record enrichment_status at
// send time, so this answers "how thin are the profiles we've sent to, as of
// now", which is what the acceptance criterion needs: the count of already-sent
// thin/partial profiles, and confirmation it stops growing after the gate fix).
// `about_length`/`products_count` are the same raw depth signals
// computeEnrichmentStatus (lokal-agent-verifier.ts) classifies on — reported
// alongside the stored enrichment_status rather than recomputed, so a caller can
// see both "what depth class the row was assigned" and the underlying evidence,
// instead of this route inventing a second notion of "thin".
router.get("/audit", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const db = getDb();

    const total_sent_log_rows = (
      db.prepare(`SELECT COUNT(*) AS c FROM outreach_sent_log`).get() as { c: number }
    ).c;

    const rows = db
      .prepare(
        `SELECT o.id AS sent_log_id,
                o.agent_id AS agent_id,
                a.name AS agent_name,
                o.sent_at AS sent_at,
                k.enrichment_status AS enrichment_status,
                k.about AS about,
                k.products AS products,
                k.address AS address
           FROM outreach_sent_log o
           LEFT JOIN agents a ON a.id = o.agent_id
           LEFT JOIN agent_knowledge k ON k.agent_id = o.agent_id
       ORDER BY o.sent_at DESC`,
      )
      .all() as Array<{
        sent_log_id: number;
        agent_id: string;
        agent_name: string | null;
        sent_at: string;
        enrichment_status: string | null;
        about: string | null;
        products: string | null;
        address: string | null;
      }>;

    const by_enrichment_status: Record<string, number> = {};
    const thin_or_partial_sends: Array<{
      sent_log_id: number;
      agent_id: string;
      agent_name: string | null;
      sent_at: string;
      enrichment_status: string | null;
      about_length: number;
      products_count: number;
    }> = [];

    for (const row of rows) {
      const statusKey = row.enrichment_status ?? "null";
      by_enrichment_status[statusKey] = (by_enrichment_status[statusKey] ?? 0) + 1;

      if (row.enrichment_status !== "rich") {
        let productsCount = 0;
        try {
          const parsed = row.products ? JSON.parse(row.products) : [];
          productsCount = Array.isArray(parsed) ? parsed.length : 0;
        } catch {
          productsCount = 0;
        }
        thin_or_partial_sends.push({
          sent_log_id: row.sent_log_id,
          agent_id: row.agent_id,
          agent_name: row.agent_name,
          sent_at: row.sent_at,
          enrichment_status: row.enrichment_status,
          about_length: (row.about || "").length,
          products_count: productsCount,
        });
      }
    }

    res.json({
      success: true,
      total_sent_log_rows,
      by_enrichment_status,
      thin_or_partial_sends: {
        count: thin_or_partial_sends.length,
        rows: thin_or_partial_sends,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

// ── POST /admin/outreach-sent-log/import ─────────────────────────────────────
//
// Accepts:
//   { entries: [{ email, name, sentAt, batch, messageId }] }
//
// Resolves each email → agent via agent_knowledge.email.
// Upserts a row into outreach_sent_log (idempotent: skip if same message_id exists).
// Returns: { success, inserted, skipped, unmatched_emails: [...] }
router.post("/import", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const db = getDb();

    const body = req.body as { entries?: unknown };
    if (!body || !Array.isArray(body.entries)) {
      res.status(400).json({ success: false, error: "Body must be { entries: [...] }" });
      return;
    }

    interface ImportEntry {
      email?: string;
      name?: string;
      sentAt?: string;
      batch?: string;
      messageId?: string;
    }

    const entries = body.entries as ImportEntry[];

    let inserted = 0;
    let skipped = 0;
    const unmatchedEmails: string[] = [];

    for (const entry of entries) {
      const email = (entry.email ?? "").toString().toLowerCase().trim();
      if (!email) {
        unmatchedEmails.push("[empty email]");
        continue;
      }

      // Idempotency: skip if this message_id already exists in outreach_sent_log
      const messageId = entry.messageId ? String(entry.messageId) : null;
      if (messageId) {
        const existing = db.prepare(
          `SELECT 1 FROM outreach_sent_log WHERE message_id = ? LIMIT 1`
        ).get(messageId);
        if (existing) {
          skipped++;
          continue;
        }
      }

      // Resolve email → agent_id via agent_knowledge.email
      const agentRow = db.prepare(
        `SELECT ak.agent_id FROM agent_knowledge ak
         WHERE LOWER(ak.email) = ?
         LIMIT 1`
      ).get(email) as { agent_id: string } | undefined;

      if (!agentRow) {
        unmatchedEmails.push(email);
        continue;
      }

      const sentAt = entry.sentAt ? String(entry.sentAt) : new Date().toISOString();
      const notes = entry.batch ? `backfill:${entry.batch}` : "backfill";

      // Idempotency for entries WITHOUT a message_id: dedupe on (agent_id, sent_at,
      // channel) so re-importing the same legacy file does not create duplicate rows
      // (duplicates would corrupt the MAX(sent_at) cooldown calc). (reviewer fix)
      if (!messageId) {
        const dup = db.prepare(
          `SELECT 1 FROM outreach_sent_log
             WHERE agent_id = ? AND sent_at = ? AND channel = 'email' AND message_id IS NULL
             LIMIT 1`
        ).get(agentRow.agent_id, sentAt);
        if (dup) { skipped++; continue; }
      }

      db.prepare(`
        INSERT INTO outreach_sent_log (agent_id, sent_at, channel, message_id, notes)
        VALUES (?, ?, 'email', ?, ?)
      `).run(agentRow.agent_id, sentAt, messageId, notes);

      inserted++;
    }

    res.json({
      success: true,
      inserted,
      skipped,
      unmatched_emails: unmatchedEmails,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

// ── POST /admin/outreach-sent-log/reconcile ───────────────────────────────────
//
// File→DB reconciliation: the historical outreach_sent_log.json (~770 sends)
// never made it into the DB table, so the outreach_ready_pool VIEW's sent_log
// exclusion is blind to those sends. This endpoint makes the table reflect truth
// without touching the file.
//
// Accepts JSON body: array of records from outreach_sent_log.json.  Each record
// must have `agent_id` OR `agentId` (preferred, maps directly) or `email`
// (resolved via agent_knowledge). `sent_at` OR `sentAt` required.
// Optional: `message_id`/`messageId`, `batch`, `channel` (default 'email').
//
// Dedup strategy (natural key, idempotent re-runs):
//   - If message_id present: skip row if message_id already in table.
//   - If no message_id: skip row if (agent_id, sent_at, channel) already in table.
// Both paths guarantee ?apply=1 re-runs produce zero new inserts.
//
// Query param:
//   apply=1  → actually write; default is dry-run.
//
// Returns: { success, dry_run, would_insert, inserted, skipped_existing, invalid }
router.post("/reconcile", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const db = getDb();
    const dryRun = req.query.apply !== "1";

    const body = req.body;
    if (!body || !Array.isArray(body)) {
      res.status(400).json({
        success: false,
        error: "Body must be a JSON array of outreach_sent_log entries",
      });
      return;
    }

    const entries = body as Record<string, unknown>[];

    let wouldInsert = 0;
    let inserted = 0;
    let skippedExisting = 0;
    let invalid = 0;

    const processEntries = () => {
    for (const entry of entries) {
      // ── Resolve agent_id ──────────────────────────────────────────────────
      // Accept agent_id / agentId directly, or fall back to email→lookup.
      const rawAgentId =
        (entry.agent_id as string | undefined) ||
        (entry.agentId as string | undefined) ||
        null;

      let agentId: string | null = rawAgentId ?? null;

      if (!agentId) {
        const email = (entry.email as string | undefined)?.toString().toLowerCase().trim() || "";
        if (!email) {
          invalid++;
          continue;
        }
        const agentRow = db
          .prepare(
            `SELECT ak.agent_id FROM agent_knowledge ak
             WHERE LOWER(ak.email) = ? LIMIT 1`
          )
          .get(email) as { agent_id: string } | undefined;
        if (!agentRow) {
          invalid++;
          continue;
        }
        agentId = agentRow.agent_id;
      }

      // ── Guard: agent_id must exist in agents table ──────────────────────────
      const agentExists = db
        .prepare(`SELECT 1 FROM agents WHERE id = ? LIMIT 1`)
        .get(agentId as string);
      if (!agentExists) {
        invalid++;
        continue;
      }

      // ── Resolve sent_at ───────────────────────────────────────────────────
      const rawSentAt =
        (entry.sent_at as string | undefined) || (entry.sentAt as string | undefined) || "";
      if (!rawSentAt) {
        invalid++;
        continue;
      }
      const sentAt = String(rawSentAt);

      const messageId =
        (entry.message_id as string | undefined) ||
        (entry.messageId as string | undefined) ||
        null;
      const channel =
        (entry.channel as string | undefined) || "email";
      const batch = (entry.batch as string | undefined) || null;
      const notes = batch ? `reconcile:${batch}` : "reconcile";

      // ── Idempotency check ─────────────────────────────────────────────────
      if (messageId) {
        const existing = db
          .prepare(`SELECT 1 FROM outreach_sent_log WHERE message_id = ? LIMIT 1`)
          .get(messageId);
        if (existing) {
          skippedExisting++;
          continue;
        }
      } else {
        // Natural key: (agent_id, sent_at, channel)
        const existing = db
          .prepare(
            `SELECT 1 FROM outreach_sent_log
             WHERE agent_id = ? AND sent_at = ? AND channel = ?
               AND message_id IS NULL
             LIMIT 1`
          )
          .get(agentId, sentAt, channel);
        if (existing) {
          skippedExisting++;
          continue;
        }
      }

      // ── Write or count ────────────────────────────────────────────────────
      wouldInsert++;
      if (!dryRun) {
        db.prepare(
          `INSERT INTO outreach_sent_log (agent_id, sent_at, channel, message_id, notes)
           VALUES (?, ?, ?, ?, ?)`
        ).run(agentId, sentAt, channel, messageId, notes);
        inserted++;
      }
    } // end for

    }; // end processEntries

    if (!dryRun) {
      db.transaction(processEntries)();
    } else {
      processEntries();
    }

    res.json({
      success: true,
      dry_run: dryRun,
      would_insert: dryRun ? wouldInsert : inserted,
      inserted: dryRun ? 0 : inserted,
      skipped_existing: skippedExisting,
      invalid,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

export default router;
