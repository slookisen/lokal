// ─── Admin Knowledge endpoint — PR-24 (2026-05-11) ──────────────
//
// PUT /admin/knowledge — enrichment surface used by lokal-agent-enrichment
// (a Cowork scheduled task) to write the agent_knowledge profile during
// the Phase 2D crawl.
//
// Why this endpoint exists (PR-24):
//   Pool was frozen at 129 since 2026-05-05 because enrichment writes
//   agent_knowledge (about / products / openingHours / address / phone)
//   but did NOT update `field_provenance`. The WO-16 cross-source gate
//   in src/services/cross-source-validator.ts requires source_count >= 2
//   on address/phone/business_status. Without provenance entries, every
//   newly-enriched agent fails the gate.
//
//   The verifier never writes provenance (it only reads). The enrichment
//   SKILL must populate it on every crawl-write. This route is the
//   surface the SKILL PUTs into.
//
// Shape that the validator (cross-source-validator.ts) reads from disk:
//   field_provenance = {
//     <field>: ProvenanceRecord[]
//   }
//   ProvenanceRecord = { value, source_type, source_url?, fetched_at, quote?, quote_basis? }
//
// Wire-shape this endpoint accepts (two flavours, both normalised in):
//   1. Wrapped:
//        { address: { sources: [{source_type, captured_at, raw_value}, ...] } }
//      Matches the SKILL-addendum example written for the enrichment-agent.
//   2. Flat array (matches on-disk shape):
//        { address: [{value, source_type, fetched_at, source_url?}, ...] }
//      Matches what the validator reads. Either works.
//
// Merge semantics:
//   - For each tracked field, append new sources to the existing array.
//   - Dedupe by {source_type, normalised value}: same pair = no-op.
//   - A2A dev-request 2026-10-16-finn-tannlege-fasettsider, F1-S4d: an
//     incoming source with a `quote` replaces the stored sources with the
//     same pair instead (see mergeFieldProvenance).
//   - Same dev-request, F1-S4f: with `keepAuditEntries` (the dental writers:
//     the PUT, the Places batch and Stage V's correction), an entry other
//     routes write on purpose that is not a source (`inactive`, the
//     hjemmeside cleanup's) is kept as stored (see mergeFieldProvenance).
//   - Untouched fields preserve existing provenance.
//   - Untouched columns (about, products, ...) preserve existing values.
//
// PR-28 (2026-05-11): defensive handling of malformed existing
// field_provenance. The phase51_backfill_provenance_v1 migration writes
// records WITHOUT a `value` field (only source_type/source_url/
// confidence/fetched_at). phase53_provenance_to_array_v1 then wraps
// those legacy single-objects in a 1-element array. When this route
// loaded such an entry and called `mergeFieldProvenance` → `dedupKey`,
// `rec.value.trim()` threw on `undefined.trim()`, the error escaped the
// route's try/catch (which only wrapped tx()), and express's default
// handler returned plain-HTML 500 — breaking enrichment for address/
// phone on any agent touched by the back-catalogue migrations. We now
// (1) skip malformed records on the way in, (2) guard dedupKey against
// undefined, and (3) wrap mergeFieldProvenance + parse in try/catch so
// any unexpected shape returns a 500 JSON instead of crashing express.
//
// orch-pr-17 (2026-06-15): SAFE correct-not-just-add. Opt-in via
// ?allow_correct=1 (or body { allow_correct: true }). When ON, a factual
// column (products/address/phone/about) that would OVERWRITE a populated,
// differing legacy value is gated by canCorrectFactualField(): allowed ONLY
// when the existing value is known-bad legacy (inference-only provenance OR
// website_ownership=unverified) AND the new value has >=2 Tier-A sources or
// is owner-attested (Tier-S); never when the field is curated/locked, the
// existing value already has >=2 Tier-A, or the new value is inference-sourced.
// Unsafe overwrites are dropped (legacy preserved) and reported in
// response.corrections. Default OFF leaves write behaviour byte-for-byte unchanged.
//
// PR-A (2026-06-16): homepage-preferred CONTENT writes + provenance.
//   - canCorrectFactualField now lets a SINGLE website_homepage source overwrite
//     google_places content for the CONTENT fields (about/products/description/
//     categories) — the homepage is owner-published, the highest-trust source
//     for what a producer is/sells (fixes the wrong business-type/products
//     complaints). The curated_locked refusal stays the FIRST, ABSOLUTE check, so
//     a CS/owner-locked field is never overwritten. All existing google_places-
//     vs-google_places math is unchanged.
//   - PUT /admin/knowledge now also accepts + writes description/categories,
//     which live on the `agents` table (not agent_knowledge), in the SAME
//     transaction (additive, backward-compatible). field_provenance for all four
//     content fields is recorded via the existing mergeFieldProvenance (the same
//     provenance mechanism the /admin/homepage-provenance-batch endpoint uses),
//     with source_type:"website_homepage", source_url, fetched_at supplied by the
//     caller. No schema migration — provenance rides the existing JSON column.
//
// Auth: X-Admin-Key (same pattern as admin-outreach-pool).
//
// Reference:
//   - PR-23: parallel backfill for stranded back-catalogue (different file).
//   - PR-28: this defensive-coding fix.
//   - WO-16: source of the cross-source gate.
//   - scheduled-agents/lokal-agent-enrichment-field-provenance-addendum.md
//     (A2A repo) — SKILL update that makes use of this endpoint.

import { withheldTextBlocksWrite } from "../services/organic-public";
import { Router, Request, Response } from "express";
import { getDb, isOwnPlatformHomepage } from "../database/init";
// dev-request 2026-08-20-enrichment-write-pause-mekanisk-gjerde — the
// mechanical fence. `getDb` is passed as a THUNK (never `getDb()`) so a
// getDb() that throws is caught by the guard and fails closed as a 423 with
// fail_closed:true, instead of escaping as a bare 500 that loses that signal
// (PR review finding 3).
import {
  ENRICHMENT_WRITE_PAUSE_HTTP_STATUS,
  enrichmentWritePauseBlockForAgents,
} from "../services/enrichment-write-pause";
import {
  isDirectoryOrAggregatorHost,
  categoriesLackWebsiteCorroboration,
  hostFromUrlLike,
} from "../services/cross-source-validator";
// dev-request 2026-07-01-cs-corrections-profile-quality item C: reuse the
// render-time repair logic as the one-time DB backfill/cleanup function —
// see the truncation-sweep router at the bottom of this file.
// Pure helpers from the dependency-free meta-description module — NOT from
// ./seo (importing that heavyweight route module here dragged its whole service
// chain into the isolated agent-knowledge-get-auth CI test's process and hung
// it; see ../utils/meta-description header).
import { safeMetaDescription, TRAILING_REPLACEMENT_CHAR_REGEX } from "../utils/meta-description";
// PR-24a: homepage CONTENT extractors (PR-22) + write helpers (PURE).
import {
  extractVisibleText,
  extractBusinessTypeTokens,
  extractProductMentions,
  summarizeAbout,
  mapToPlatformCategories,
  meetsAboutQualityBar,
  pageLooksLikeThemeSpam,
  PLATFORM_CATEGORIES,
  stripNorwegianAccents,
} from "../services/search-enrich";
import { GARDSSALG_PRODUCTS_SOURCE_CHAR_CAP } from "../services/gardssalg-product-list";
import {
  fetchPage,
  discoverContentLinks,
  rankContentLinks,
  CONTENT_LINK_SCORE_ABOUT,
  type FetchPageResult,
  type FetchPersistence,
} from "../services/fetch-page";
import {
  isAboutFallbackPath,
  homepageSectionBase,
  urlIsInSection,
  pickAboutPageCandidate,
  resolveAboutPageMode,
  aboutPagePreviewRequested,
  type AboutPageMode,
  type AboutPageEvaluation,
} from "../services/about-page-candidate";
// dev-request 2026-08-22-rfbweb-about-guard: the shared website-candidate
// junk-shape backstop (see admin-agents-url-write.ts's own import comment
// for why only the deterministic backstop half is used, never the LLM
// judge, at the PUT / website-write site below) + the new, standalone,
// deterministic about/description-vs-source-text substantiation check (used
// at the homepage-content-refresh about/description write site further
// down, which DOES have real source-page text on hand).
import { classifyContactCandidateDefect } from "../services/contact-candidate-judge";
import { checkAboutCandidateSubstantiatedBySource } from "../services/about-source-substantiation";
// dev-request 2026-10-28-rfb-uttrekk-adresse-og-hjemmeside-forverring (skive B):
// the three LLM judges refreshHomepageContent runs on an about candidate.
import { judgeRfbAboutCandidate, isRfbJudgeInfraFailure, type RfbJudgeVerdict } from "../services/rfb-about-judge";
import {
  judgeAboutAgainstPages,
  judgePageTextFromHtml,
  type AboutJudgePage,
  type AboutJudgeVerdict,
} from "../services/about-spot-check-judge";
import { judgeAboutBetterThanStored, type AboutComparisonVerdict } from "../services/about-comparison-judge";
// dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding (round-2
// review finding): THIS is the endpoint lokal-agent-enrichment PUTs into —
// the exact write path the "Helios Trondheim" defect class targets — and it
// had zero content validation on `description` before this. Same detector,
// same rejection message shape as marketplace.ts's three gates; see the
// write site below (agentColumnUpdates) for the call.
import {
  looksLikeCodeArtifact, hasInternalNote, looksLikeThemeSpam, storableProse,
  organicClaimGateEnabled, organicClaimGateApplies, hasUnverifiedOrganicClaim, hasValidDebioStatus, gateOrganicProductsForWrite,
  stripOrganicCategoriesForWrite, stripOrganicListForWrite, logOrganicClaimGate,
  REFUSED_ORGANIC_CLAIM_UNVERIFIED, STRIPPED_ORGANIC_CLAIM_UNVERIFIED,
} from "../services/description-quality";
import { readDebioVerified } from "../services/debio-approval";
// W40 RFB spot-check write guards: road-designation precedence for address
// corrections + the phone-must-be-on-its-source-page gate for the PUT below.
import { parseStoredStreetAddress, streetAddressBeatsRoadDesignation } from "../services/street-address-parse";
import { ADMIN_CORRECTED, adminCorrectedAddressBlocks, adminCorrectedFieldBlocks } from "../services/admin-corrected-address";
import { adminCorrectedAboutBlocks } from "../services/admin-corrected-about";
import { stockValueHash } from "../services/rfb-stock-about-repair";
import { ABOUT_FIRST_PERSON, ABOUT_NAMES_PERSON, aboutTextGuard } from "../services/about-text-guard";
import {
  recordRfbWritePauseException,
  rfbAboutRepairPauseExceptionStillHolds,
  RFB_PAUSE_EXCEPTION_FIELD,
} from "../services/rfb-write-pause-repair-exception";
import {
  guardAutoPhoneWrite,
  recordOwnerRelayPhoneAudit,
  withoutPhoneProvenanceFor,
  type PhoneWriteVerdict,
} from "../services/phone-source-write-guard";

const router = Router();

// ─── Auth helper (mirrors admin-outreach-pool.ts pattern) ─────────────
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

// ─── Shape & merge logic for field_provenance ──────────────────────────

// A2A dev-request 2026-10-16-finn-tannlege-fasettsider, F1-S4d: a source may
// carry `quote`, the sentence from the source page that the value rests on
// (dental «Akuttvakt» is shown only with one, dental-acute-claim.ts), and
// with it `quote_basis`, where in the source the time rule of Daniel's
// definition A is met: in the quoted sentence itself, or in the opening hours
// on the clinic's page.
export const PROVENANCE_QUOTE_MAX_CODE_POINTS = 300;
export const PROVENANCE_QUOTE_BASES = ["tider_i_sitatet", "aapningstider_paa_siden"] as const;
type ProvenanceQuoteBasis = (typeof PROVENANCE_QUOTE_BASES)[number];

// On-disk shape (matches cross-source-validator.ProvenanceRecord, plus the
// optional quote above)
type ProvenanceRecord = {
  value: string;
  source_type: string;
  source_url?: string;
  fetched_at: string;
  quote?: string;
  quote_basis?: ProvenanceQuoteBasis;
};

// Wire-shape — the enrichment SKILL may emit either flat array or wrapped
// {sources:[...]} per field. Each source may use {raw_value, captured_at}
// (the convention used in the SKILL doc) or {value, fetched_at} (the
// on-disk names). We accept both and normalise.
type IncomingSource = {
  source_type?: string;
  value?: string;
  raw_value?: string;
  fetched_at?: string;
  captured_at?: string;
  source_url?: string;
  quote?: string;
  quote_basis?: string;
};
type IncomingFieldEntry = IncomingSource[] | { sources?: IncomingSource[] };
type IncomingProvenance = Record<string, IncomingFieldEntry>;

function normaliseSource(s: IncomingSource): ProvenanceRecord | null {
  const source_type = (s.source_type ?? "").toString().trim();
  if (!source_type) return null;
  const value = (s.value ?? s.raw_value ?? "").toString();
  // Reject sources that carry no value — the validator filters them out
  // anyway, so storing them would just be noise.
  if (!value || !value.trim()) return null;
  const fetched_at = (s.fetched_at ?? s.captured_at ?? new Date().toISOString()).toString();
  const rec: ProvenanceRecord = { value, source_type, fetched_at };
  if (s.source_url) rec.source_url = String(s.source_url);
  // F1-S4d: the quote is kept only as a string with more than whitespace in
  // it, trimmed and cut to 300 code points (Array.from, so a surrogate pair
  // is never split), and trimmed at the end again, as the cut may end on
  // whitespace; anything else is dropped, as is quote_basis without a quote
  // or with a value outside PROVENANCE_QUOTE_BASES. Array.from reads only the
  // first 2 × 300 UTF-16 units, so the cost does not grow with the quote: a
  // code point is one or two units, so those units hold the first 300 code
  // points whole, and a pair the slice splits starts after them and is cut.
  const quote = typeof s.quote === "string" ? s.quote.trim() : "";
  if (quote) {
    rec.quote = Array.from(quote.slice(0, 2 * PROVENANCE_QUOTE_MAX_CODE_POINTS))
      .slice(0, PROVENANCE_QUOTE_MAX_CODE_POINTS)
      .join("")
      .trimEnd();
    const basis = PROVENANCE_QUOTE_BASES.find((b) => b === s.quote_basis);
    if (basis) rec.quote_basis = basis;
  }
  return rec;
}

function extractSources(entry: IncomingFieldEntry): IncomingSource[] {
  if (Array.isArray(entry)) return entry;
  if (entry && typeof entry === "object" && Array.isArray((entry as any).sources)) {
    return (entry as { sources: IncomingSource[] }).sources;
  }
  return [];
}

// Dedupe key — same source_type and same trimmed value = same source.
// Intentionally pragmatic: the cross-source validator normalises
// per-field (phone strips +47 etc), but for dedup purposes the raw
// `${source_type}::${value.trim()}` pair is precise enough to avoid
// double-counting on repeat enrichment runs.
//
// PR-28: tolerates malformed records — if value or source_type is
// missing/non-string, returns null. Callers MUST treat null as "skip
// this record" (don't add to seen-set, don't include in output).
export function dedupKey(rec: ProvenanceRecord | null | undefined): string | null {
  if (!rec || typeof rec !== "object") return null;
  const st = rec.source_type;
  const v = rec.value;
  if (typeof st !== "string" || st.length === 0) return null;
  if (typeof v !== "string") return null;
  return `${st}::${v.trim()}`;
}

// PR-28: a record loaded from disk is "well-formed" only if both
// source_type and value are non-empty strings. Anything else is dropped
// before the merge so the rest of the merge pipeline can assume the
// invariant. Mirrors the validator's downstream filter.
function isWellFormedRecord(r: unknown): r is ProvenanceRecord {
  if (!r || typeof r !== "object") return false;
  const o = r as Record<string, unknown>;
  if (typeof o.source_type !== "string" || o.source_type.trim().length === 0) return false;
  if (typeof o.value !== "string" || o.value.trim().length === 0) return false;
  return true;
}

// A2A dev-request 2026-10-16-finn-tannlege-fasettsider, F1-S4f: an audit
// entry is one another route writes into dental field_provenance on purpose
// and that is not a source: `inactive: {reason, marked_inactive_at}`
// (admin-dental-mark-inactive.ts), `hjemmeside: {cleaned_reason,
// previous_value, cleaned_at}` (admin-dental-hjemmeside-cleanup.ts, the only
// record of why the address was moved) and `directory_url: {moved_reason,
// previous_field, moved_at}` (admin-dental-offentlig-klinikk-hjemmeside-
// korrigering.ts). A plain object with at least one key and none of the keys
// of a source (source_type, value, and quote and quote_basis, which the akutt
// readers and the dental PUT's quote guard act on) that is not the {sources}
// wrapper. An object with one of them is a source record, malformed if PR-28
// says so; an empty object records nothing and is dropped as before.
const SOURCE_RECORD_KEYS = ["source_type", "value", "quote", "quote_basis", "sources"] as const;
export type ProvenanceAuditEntry = Record<string, unknown>;
export function isProvenanceAuditEntry(v: unknown): v is ProvenanceAuditEntry {
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length === 0) return false;
  return SOURCE_RECORD_KEYS.every((key) => !(key in v));
}

/** A field's entry from mergeFieldProvenance with keepAuditEntries. */
export type MergedProvenanceEntry = Array<ProvenanceRecord | ProvenanceAuditEntry> | ProvenanceAuditEntry;

/**
 * Merge an incoming field_provenance payload into an existing on-disk
 * field_provenance object. Pure function — exported for unit-testing.
 *
 * PR-28: malformed existing records (missing value or source_type — as
 * produced by the phase51 backfill migration) are filtered out instead
 * of being carried forward. The route handler will overwrite the column
 * with the cleaned shape on the next provenance write.
 *
 * F1-S4d (A2A dev-request 2026-10-16-finn-tannlege-fasettsider): an incoming
 * source with a quote is not a duplicate of the stored sources with the same
 * dedupKey (the stamp `own_homepage::1` an earlier run stored, or an older
 * quote). It takes the place of the first of them and the others are
 * removed, so the list does not grow and only the newest source for a key
 * has a quote. An incoming source without a quote is a duplicate as before.
 *
 * F1-S4f (same dev-request): with `keepAuditEntries` (the dental writers:
 * the PUT and the Places batch in dental.ts and Stage V's correction in
 * dental-store.ts; every other caller leaves it out and gets the merge above
 * unchanged, the RFB/knowledge ones and the dental legacy-shape normalize in
 * admin-agent-audit.ts among them, which only rewrites a {sources} wrapper
 * and never sees an audit entry), an audit
 * entry (isProvenanceAuditEntry) is kept as stored, as a field's entry or as
 * an element of its list, where the merge above would make it `[]` or drop
 * it. When sources come in for a field whose entry is an audit entry (in
 * practice `hjemmeside` after the cleanup), the field becomes a list with
 * the audit entry, unchanged, first and the sources after it. The readers
 * take a list element as a source only with a source_type and a string value
 * (fieldProvenanceRecords, buildProvenanceSummary) or with a quote
 * (hasAcuteVaktQuote), and hasAcuteVaktProvenance only asks whether the list
 * is empty, which a list the audit entry is put in never is. So they see the
 * same sources as without the audit entry; nothing is dropped and the
 * field's provenance is not lost either. PR-28 still drops a source record
 * that is malformed, also with the option.
 *
 * @param existing parsed JSON from agent_knowledge.field_provenance (may be {})
 * @param incoming wire-shape payload (wrapped or flat per field)
 * @returns merged on-disk shape
 */
export function mergeFieldProvenance(
  existing: Record<string, unknown>,
  incoming: IncomingProvenance,
): Record<string, ProvenanceRecord[]>;
export function mergeFieldProvenance(
  existing: Record<string, unknown>,
  incoming: IncomingProvenance,
  options: { keepAuditEntries: true },
): Record<string, MergedProvenanceEntry>;
export function mergeFieldProvenance(
  existing: Record<string, unknown>,
  incoming: IncomingProvenance,
  options: { keepAuditEntries?: boolean } = {},
): Record<string, MergedProvenanceEntry> {
  const keepAuditEntries = options.keepAuditEntries === true;
  const keep = (r: unknown): r is ProvenanceRecord | ProvenanceAuditEntry =>
    isWellFormedRecord(r) || (keepAuditEntries && isProvenanceAuditEntry(r));
  // Start from a shallow copy of existing — coerce legacy single-record
  // shape into arrays, then drop malformed entries (PR-28 defensive
  // coding for back-catalogue rows from phase51 backfill).
  const out: Record<string, MergedProvenanceEntry> = {};
  for (const [field, val] of Object.entries(existing)) {
    if (keepAuditEntries && isProvenanceAuditEntry(val)) {
      // F1-S4f: an audit entry is kept as stored, not wrapped and filtered.
      out[field] = val;
      continue;
    }
    let arr: unknown[];
    if (Array.isArray(val)) {
      arr = val.slice();
    } else if (val && typeof val === "object" && Array.isArray((val as { sources?: unknown }).sources)) {
      // Wrapped shape ({ sources: [...] }) → unwrap to the contained array.
      // Mirrors extractSources()'s handling of this same shape on the
      // incoming side. Must be checked BEFORE the bare-object fallback
      // below, or the whole wrapper gets treated as a single malformed
      // record and filtered away — silently wiping this field's provenance.
      arr = (val as { sources: unknown[] }).sources.slice();
    } else if (val && typeof val === "object") {
      // Legacy single-record shape (pre-WO-16) → wrap in array.
      arr = [val];
    } else {
      // null / primitives → drop (mirrors validator behaviour).
      continue;
    }
    // PR-28: filter out malformed records before they reach dedupKey
    // (F1-S4f: with keepAuditEntries, an audit entry in the list stays).
    out[field] = arr.filter(keep);
  }

  for (const [field, entry] of Object.entries(incoming)) {
    const incomingSources = extractSources(entry);
    if (incomingSources.length === 0) continue;
    // F1-S4f: a field whose entry is an audit entry (only with
    // keepAuditEntries) takes the sources in a list after it.
    const stored = out[field];
    const auditEntry = stored === undefined || Array.isArray(stored) ? undefined : stored;
    const existingForField: Array<ProvenanceRecord | ProvenanceAuditEntry> = Array.isArray(stored)
      ? stored
      : auditEntry
        ? [auditEntry]
        : [];
    // Seed seen-set from well-formed existing records. dedupKey now
    // returns null on malformed inputs — they were already filtered
    // above, but the null-guard keeps belt-and-braces (and an audit
    // entry, F1-S4f, has no key: it is never a duplicate or replaced).
    const seen = new Set<string>();
    for (const r of existingForField) {
      const k = dedupKey(r as ProvenanceRecord);
      if (k !== null) seen.add(k);
    }
    for (const s of incomingSources) {
      const rec = normaliseSource(s);
      if (!rec) continue;
      const key = dedupKey(rec);
      if (key === null) continue;
      // F1-S4d: a source with a quote replaces the sources with its key.
      const first = rec.quote === undefined ? -1 : existingForField.findIndex((r) => dedupKey(r as ProvenanceRecord) === key);
      if (first !== -1) {
        existingForField[first] = rec;
        for (let i = existingForField.length - 1; i > first; i--) {
          if (dedupKey(existingForField[i] as ProvenanceRecord) === key) existingForField.splice(i, 1);
        }
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      existingForField.push(rec);
    }
    // F1-S4f: no source was added, so the audit entry stays as stored.
    if (auditEntry && existingForField.length === 1) continue;
    out[field] = existingForField;
  }

  return out;
}

// ─── orch-pr-17: SAFE "correct-not-just-add" overwrite guard ─────────────────
//
// Enrichment is additive by default — it fills MISSING factual fields but never
// overwrites a populated legacy value, so a *wrong* legacy value (e.g. a product
// list fabricated from category_inference, or contact data scraped off a
// wrong-entity site) persists forever. This guard adds a narrowly-scoped,
// OPT-IN ("?allow_correct=1" / body { allow_correct: true }) overwrite path for
// the factual fields products / address / phone / about.
//
// A factual field's populated legacy value MAY be overwritten ONLY when BOTH:
//   (1) the EXISTING value is KNOWN-BAD legacy — its provenance is inference-only
//       (no real Tier-A/B/S source, just category_inference / seasonal_knowledge
//       / name_analysis / web_search), OR the producer's website was flagged
//       website_ownership.status == "unverified" (wrong-entity), AND
//   (2) the NEW value is well-sourced — >=2 distinct Tier-A sources
//       (homepage + google_places) agree, OR it is owner-attested (Tier-S).
//
// And NEVER overwrite when ANY of these hold (hard refusals, checked first):
//   - the field is owner-curated / locked (curatedFields[field]).
//   - the existing value already has >=2 distinct Tier-A sources (already
//     well-sourced — not "known-bad legacy").
//   - the NEW value is inference-sourced (its incoming provenance carries no
//     Tier-A/Tier-S evidence — only inference guesses).
//
// Default OFF: without the opt-in flag this guard never runs and the endpoint's
// column-write behaviour is byte-for-byte unchanged. The guard also only ever
// REMOVES an unsafe overwrite from the write set — it never adds or fabricates a
// write — so the worst case is "legacy value preserved", never data loss.

// Factual fields eligible for correction. Keyed identically in body columns and
// in field_provenance (address/phone/products/about).
// dev-request 2026-09-09-outreach-profilkvalitet: "city" added — it lives on
// the `agents` table (not agent_knowledge), like description/categories, but
// is a plain factual field (not a CONTENT_FIELD), so it goes through the same
// tier-A/tier-S correction math as address/phone rather than the homepage-
// preferred-content path. See the dedicated city write-path block below for
// why city's gating is NOT limited to `allow_correct && ...` the way the
// other four fields' is.
export const CORRECTABLE_FACTUAL_FIELDS: readonly string[] = ["products", "address", "phone", "about", "city"];

// Inference "source_types" that are NOT real evidence (aligned with PR-16's
// deny-list). Kept local so this guard does not depend on PR-16 being merged.
const INFERENCE_SOURCE_TYPES: ReadonlySet<string> = new Set([
  "category_inference",
  "seasonal_knowledge",
  "name_analysis",
  "name-analysis",
  "web_search",
  "web-search",
]);

// True when a provenance source_type is an AI/heuristic inference rather than
// real evidence. Matches the bare token ("web_search") and the prefixed form the
// pipeline writes ("web_search:gmail.com") — compares the part before the ':'.
export function isInferenceSourceType(sourceType: string | null | undefined): boolean {
  if (!sourceType) return false;
  const head = String(sourceType).trim().toLowerCase().split(":")[0]!;
  return INFERENCE_SOURCE_TYPES.has(head);
}

// Tier classification for the correction guard — local + dependency-free so it
// stays aligned with the validator's TIER_A/TIER_S without importing extra
// surface. Compares the head token before ':' so "homepage:..." still counts.
const CORRECT_TIER_A: ReadonlySet<string> = new Set(["homepage", "website_homepage", "google_places"]);
const CORRECT_TIER_S: ReadonlySet<string> = new Set(["owner"]);
function correctTierHead(sourceType: string | null | undefined): string {
  return String(sourceType ?? "").trim().toLowerCase().split(":")[0]!;
}

// Count DISTINCT Tier-A source_types and detect any Tier-S record in a
// provenance array. Distinctness mirrors the validator (two homepage records do
// not count as two independent Tier-A sources). Records without a usable value
// are ignored, matching the validator's filter.
function summariseProvenance(records: unknown): {
  tierADistinct: number;
  hasTierS: boolean;
  realSourceCount: number;
  total: number;
  /** PR-A: a preferred CONTENT source present (website_homepage / owner). */
  hasPreferredContent: boolean;
  /** PR-A: at least one google_places record present. */
  hasGooglePlaces: boolean;
  /** PR-A: every usable record is google_places (no other real source). */
  googlePlacesOnly: boolean;
} {
  const tierA = new Set<string>();
  let hasTierS = false;
  let realSourceCount = 0;
  let total = 0;
  let hasPreferredContent = false;
  let hasGooglePlaces = false;
  let nonGooglePlaces = 0;
  if (Array.isArray(records)) {
    for (const r of records) {
      if (!r || typeof r !== "object") continue;
      const o = r as Record<string, unknown>;
      const st = typeof o.source_type === "string" ? o.source_type : "";
      const val = typeof o.value === "string" ? o.value : "";
      if (!st || !val.trim()) continue; // unusable record
      total++;
      const head = correctTierHead(st);
      if (CORRECT_TIER_S.has(head)) hasTierS = true;
      if (CORRECT_TIER_A.has(head)) tierA.add(head);
      if (!isInferenceSourceType(st)) realSourceCount++;
      if (head === "website_homepage" || head === "owner") hasPreferredContent = true;
      if (head === "google_places") hasGooglePlaces = true;
      else nonGooglePlaces++;
    }
  }
  return {
    tierADistinct: tierA.size,
    hasTierS,
    realSourceCount,
    total,
    hasPreferredContent,
    hasGooglePlaces,
    googlePlacesOnly: total > 0 && hasGooglePlaces && nonGooglePlaces === 0,
  };
}

// PR-A: CONTENT fields whose preferred source is the producer's OWN homepage.
// A single website_homepage source may overwrite google_places content for
// these (homepage = owner-published, highest trust). address/phone are NOT here
// — their cross-source agreement math is untouched.
export const CONTENT_FIELDS: readonly string[] = ["about", "products", "description", "categories"];

export type CorrectDecision = { allowed: boolean; reason: string };

/** True when `incomingValue` has a street + house number, `existingValue` is
 *  a road designation only, and the incoming provenance holds a homepage/
 *  Brreg record for that same street + house number. PURE. */
function incomingAddressRecordBeatsRoadDesignation(
  existingValue: string | null | undefined,
  incomingValue: string | null | undefined,
  incomingFieldProvenance: unknown,
  ownName?: string | null,
): boolean {
  if (typeof incomingValue !== "string" || !Array.isArray(incomingFieldProvenance)) return false;
  const want = parseStoredStreetAddress(incomingValue, ownName);
  if (!want) return false;
  return incomingFieldProvenance.some((r) => {
    if (!r || typeof r !== "object") return false;
    const o = r as Record<string, unknown>;
    if (typeof o.value !== "string") return false;
    const got = parseStoredStreetAddress(o.value, ownName);
    return (
      !!got &&
      got.street === want.street &&
      got.houseNumber === want.houseNumber &&
      streetAddressBeatsRoadDesignation({
        existing: existingValue,
        incoming: o.value,
        incomingSourceType: typeof o.source_type === "string" ? o.source_type : null,
        ownName,
      })
    );
  });
}

/**
 * productsAreGenericCategoryNames (admin-outreach-candidates.ts, the outreach
 * gate's own test), loaded lazily: that module pulls in routes/seo, which keeps
 * the process alive (open handles) and imports this module for
 * CATEGORY_LABEL_NO. A top-level import would make every importer of
 * admin-knowledge (e.g. the verifier agent's child-process tests) load it.
 */
function productsAreGenericCategoryNames(productsJson: string | null | undefined): boolean {
  return (require("./admin-outreach-candidates") as typeof import("./admin-outreach-candidates")).productsAreGenericCategoryNames(
    productsJson,
  );
}

/**
 * Decide whether a factual field's populated legacy value may be SAFELY
 * overwritten by an incoming value. Pure function — exported for unit-testing.
 *
 * Only call this for an OVERWRITE (existing populated value differs from the new
 * value). A pure ADD (existing field empty) is normal additive enrichment and
 * does not go through this guard.
 *
 * @param opts.field                       factual field name (products/address/phone/about)
 * @param opts.existingFieldProvenance     parsed field_provenance[field] (array) or undefined
 * @param opts.websiteOwnershipUnverified  true iff field_provenance.website_ownership.status == "unverified"
 * @param opts.incomingFieldProvenance     parsed incoming provenance[field] (array) or undefined
 * @param opts.isCurated                   true iff curatedFields[field] is set (locked)
 */
export function canCorrectFactualField(opts: {
  field: string;
  existingFieldProvenance: unknown;
  websiteOwnershipUnverified: boolean;
  incomingFieldProvenance: unknown;
  isCurated: boolean;
  // orch-pr-20260711 (brreg-description-fallback, dev-request 2026-06-30-
  // open-stuck-verification-bucket): true when the CALLER has already
  // established the existing column value is genuinely empty — a pure ADD,
  // not an overwrite (this docstring already said pure ADDs "do not go
  // through this guard", but every existing call site enforced that
  // OUTSIDE this function via its own oldPopulated check, or relied on the
  // hasPreferredContent fast path below as a proxy for it). A brand-new,
  // narrowly-scoped source like "brreg_fallback" is neither Tier-A nor
  // Tier-S nor "preferred content", so without this flag a pure ADD from
  // such a source would always be refused by the Tier-A/Tier-S check below
  // — even though nothing is being overwritten. Optional and defaults to
  // undefined/false, so every existing call site (which never passes it) is
  // byte-for-byte unchanged. The curated-lock refusal above still applies
  // absolutely — this flag never bypasses it.
  isPureAdd?: boolean;
  // W40 RFB spot-check write guards (Kvestad Sideri): the stored and the
  // incoming column VALUES, for the address road-designation precedence rule
  // below. Optional — call sites that do not pass them keep the exact
  // provenance-only behaviour they had.
  existingValue?: string | null;
  incomingValue?: string | null;
  ownName?: string | null;
  // A2A dev-request 2026-11-30-rfb-gammelt-lager-om-oss-og-telefon-repareres,
  // spec point 4 (AK2): true ONLY when the caller has established that the
  // stored `about` is the exact text the RFB stock count's field spot-check
  // judged a MISMATCH with the producer's own site (rfb_stock_field_checks,
  // value_hash of the stored text). Set by refreshHomepageContent only for
  // the nightly content step's aboutMismatchRepair; every other call site
  // never passes it (unchanged). See the rule below.
  storedAboutSpotCheckMismatch?: boolean;
}): CorrectDecision {
  const { field, existingFieldProvenance, websiteOwnershipUnverified, incomingFieldProvenance, isCurated, isPureAdd } = opts;

  const isContentField = CONTENT_FIELDS.includes(field);
  if (!CORRECTABLE_FACTUAL_FIELDS.includes(field) && !isContentField) {
    return { allowed: false, reason: "field_not_correctable" };
  }

  // ── Hard refusal #1 — ABSOLUTE, checked FIRST (PR-A keeps this first) ───────
  // Owner-curated / locked field — NEVER overwrite a CS/owner-locked field, not
  // even with a homepage source. This guards content fields too.
  if (isCurated) return { allowed: false, reason: "curated_locked" };

  // ── Pure ADD shortcut ────────────────────────────────────────────────────
  // Nothing existing is being overwritten (the caller has verified the
  // column is empty), so the Tier-A/Tier-S qualification below — which
  // exists ONLY to protect a populated legacy value from being replaced by
  // something under-attested — does not apply. Any real value beats none.
  if (isPureAdd) return { allowed: true, reason: "ok_pure_add" };

  const existing = summariseProvenance(existingFieldProvenance);
  const incoming = summariseProvenance(incomingFieldProvenance);

  // ── dev-request 2026-10-10-rfb-homepage-refresh-kategorinavn-som-produkter ──
  // products that are ONLY platform category names ("Frukt", "Bær", …) are not
  // real products: a new products value that is itself only category names may
  // never replace anything (owner correction excepted — an explicit owner
  // statement is not an automatic write), and an existing category-names-only
  // value counts as KNOWN BAD, so a real product list from a homepage / owner /
  // two-Tier-A source may replace it even when the old value carries a
  // homepage source. Needs the caller to pass existingValue/incomingValue; a
  // call site that does not keeps the provenance-only behaviour. The curated
  // lock above has already been applied.
  if (field === "products") {
    const incomingGeneric =
      typeof opts.incomingValue === "string" && productsAreGenericCategoryNames(opts.incomingValue);
    if (incomingGeneric && !incoming.hasTierS) {
      return { allowed: false, reason: "new_generic_category_names" };
    }
    const existingGeneric =
      typeof opts.existingValue === "string" && productsAreGenericCategoryNames(opts.existingValue);
    if (
      existingGeneric &&
      !existing.hasTierS && // an owner-attested value is never "known bad"
      typeof opts.incomingValue === "string" &&
      !incomingGeneric &&
      (incoming.hasPreferredContent || incoming.hasTierS || incoming.tierADistinct >= 2)
    ) {
      return { allowed: true, reason: "ok_existing_generic_category_names" };
    }
  }

  // ── A stored about the spot-check judged a mismatch (AK2) ──────────────────
  // The "never demote an existing homepage value" rule below protects a
  // homepage-sourced about; but a text the field spot-check found NOT to
  // match the producer's own site is known bad, so a candidate from that
  // site (website_homepage) may replace it — about only, never over an
  // owner-attested (Tier-S) value or a site whose ownership is unverified
  // (wrong entity). The curated lock above stays absolute, and the caller's
  // quality / facts / "better than stored" judges still decide first.
  if (
    field === "about" &&
    opts.storedAboutSpotCheckMismatch === true &&
    incoming.hasPreferredContent &&
    !existing.hasTierS &&
    !websiteOwnershipUnverified
  ) {
    return { allowed: true, reason: "ok_stored_about_spot_check_mismatch" };
  }

  // ── Street address beats a road designation (W40 write guards) ─────────────
  // Kvestad Sideri: Google Places gave `Fv109, 5776 Nå` (a road number, no
  // house number); the homepage and Brreg both say `Reisetevegen 83, 5776 Nå`.
  // A stored address that is ONLY a road designation is imprecise by
  // construction, so a street address WITH a house number, carried by a
  // homepage/Brreg provenance record for that same street + number, may
  // replace it — whatever Tier-A count the road value had. Never over an
  // owner-attested (Tier-S) value; the curated lock above stays absolute.
  if (
    field === "address" &&
    !existing.hasTierS &&
    incomingAddressRecordBeatsRoadDesignation(opts.existingValue, opts.incomingValue, incomingFieldProvenance, opts.ownName)
  ) {
    return { allowed: true, reason: "ok_street_address_over_road_designation" };
  }

  // ── PR-A: preferred homepage CONTENT override ──────────────────────────────
  // For CONTENT fields (about/products/description/categories), a single
  // website_homepage source MAY overwrite google_places content — the homepage
  // is owner-published, the highest-trust source for what a producer is and
  // sells, so it must win over a google_places-derived value (the source of
  // today's wrong business-type/products complaints). Conditions:
  //   - field is a CONTENT field, AND
  //   - the NEW value carries a preferred content source (website_homepage/owner), AND
  //   - the EXISTING value is NOT already homepage/owner-sourced (i.e. it is
  //     google_places or weaker) — we never demote an existing homepage value.
  // The curated_locked refusal above still wins absolutely. All existing
  // google_places-vs-google_places math below is left unchanged.
  if (isContentField && incoming.hasPreferredContent && !existing.hasPreferredContent) {
    return { allowed: true, reason: "ok_homepage_preferred_over_google_places" };
  }

  // ── Owner correction always wins for categories/products ───────────────────
  // Dev-request 2026-09-05 (Daniel/session): a genuine owner-asserted correction
  // ("source_type: owner", Tier-S) on categories or products must win regardless
  // of how well-sourced the existing value already is — "eierens egen korreksjon
  // slår alt". Scoped narrowly to these two fields only; about/description stay
  // under the existing rules below, and address/phone are not CONTENT_FIELDS so
  // isContentField is false for them regardless. The curated_locked refusal
  // above still applies absolutely — this never bypasses it.
  if ((field === "categories" || field === "products") && incoming.hasTierS) {
    return { allowed: true, reason: "ok_owner_correction" };
  }

  // 2. Existing value already well-sourced (>=2 distinct Tier-A) — not legacy-bad.
  if (existing.tierADistinct >= 2) {
    return { allowed: false, reason: "existing_already_two_tierA" };
  }

  // 3. New value must NOT be inference-sourced — it must carry real Tier-A/Tier-S
  //    evidence. (A value whose incoming provenance has no Tier-A and no Tier-S is
  //    inference/low-trust and can never overwrite.)
  const newQualifies = incoming.tierADistinct >= 2 || incoming.hasTierS;
  if (!newQualifies) {
    return { allowed: false, reason: "new_not_two_tierA_or_owner" };
  }

  // ── Required condition (1): existing is KNOWN-BAD legacy ───────────────────
  // inference-only = it has NO real (non-inference) source, OR website ownership
  // was flagged unverified (wrong-entity). existing.total===0 (no provenance at
  // all) is NOT treated as known-bad here — that is a pure ADD, handled upstream.
  const existingInferenceOnly = existing.total > 0 && existing.realSourceCount === 0;
  const existingKnownBad = existingInferenceOnly || websiteOwnershipUnverified;
  if (!existingKnownBad) {
    return { allowed: false, reason: "existing_not_known_bad" };
  }

  // Both conditions met → safe to correct.
  return {
    allowed: true,
    reason: websiteOwnershipUnverified && !existingInferenceOnly
      ? "ok_existing_website_unverified"
      : "ok_existing_inference_only",
  };
}

// ─── Address normalization — trailing ", Norge" / ", NORGE" (dev-request ──
//     2026-09-09-outreach-profilkvalitet) ─────────────────────────────────
//
// Some `agent_knowledge.address` values carry a trailing country token —
// ", Norge", ", NORGE", ", norge " — left over from a scrape that included
// the country in the address line. It adds nothing (every producer here is
// Norwegian) and reads oddly wherever `address` is rendered verbatim (the
// contact card, JSON-LD). This strips ONLY that trailing token; the rest of
// the string — including a genuine street name that happens to contain
// "Norge" mid-string, e.g. "Norgesgata 5, 0155 Oslo" — is left untouched,
// because the pattern requires the comma-prefixed literal at the very end.
//
// A while-loop (bounded) handles the rare doubled case ("…, Norge, Norge")
// by stripping repeatedly rather than just once.
const TRAILING_NORGE_SUFFIX_RE = /,\s*norge\s*$/i;
const TRAILING_NORGE_SUFFIX_MAX_STRIPS = 3;

/**
 * Strip a trailing ", Norge" / ", NORGE" (any case, any trailing whitespace)
 * from a free-text address. Pure — exported for unit-testing. Touches ONLY
 * the trailing token; returns the input unchanged (not even trimmed) when no
 * such suffix is present. Non-string input is returned as-is.
 */
export function stripTrailingNorgeSuffix(address: string): string {
  if (typeof address !== "string") return address;
  let out = address;
  for (let i = 0; i < TRAILING_NORGE_SUFFIX_MAX_STRIPS && TRAILING_NORGE_SUFFIX_RE.test(out); i++) {
    out = out.replace(TRAILING_NORGE_SUFFIX_RE, "");
  }
  return out;
}

// ─── Geocode invalidation on a real address/postal_code change ─────────
// dev-request 2026-09-11-rettet-adresse-oppdaterer-ikke-kartpunktet: this
// route writes `agent_knowledge.address` / `.postal_code` but never told the
// geocode side (`agents.geo_precision`/`lat`/`lng`/…) that its input just
// changed — a row already at `geo_precision='address'` from the OLD address
// is a CEILING for agents-geocode-worker.ts's selector (see that file's
// `IMPROVABLE` predicate: "geo_precision IS NULL OR <> 'address'"), so it is
// never re-attempted no matter how many times the address text is corrected
// afterward. Concrete case: "Valens heimelaga" — address corrected to
// Nordagutu, map pin stayed at the old Haugesund-area coordinate, ~210 km
// off, across two customer complaints.
//
// `valueChanged` treats a null/undefined stored value the same as "" (empty
// string), matching the convention the allow_correct gating below already
// uses for comparing an old column value to an incoming write (`oldVal`
// coerced via `String(oldVal) === newStr`) — so going from "no address at
// all" to a real one counts as a change (worth invalidating whatever stale
// centroid/city guess might be sitting there), while re-submitting the exact
// same string (a repeat enrichment run, or a PUT that only touches a sibling
// field) never resets a good geocode.
export function valueChanged(oldVal: string | null | undefined, newVal: unknown): boolean {
  const oldStr = typeof oldVal === "string" ? oldVal : "";
  const newStr = newVal == null ? "" : String(newVal);
  return oldStr !== newStr;
}

/**
 * The geocode fields reset when address/postal_code really changes — exactly
 * the set that makes the row selectable again under agents-geocode-worker.ts's
 * IMPROVABLE/NOT_PARKED predicates.
 */
export const GEOCODE_RESET_AGENT_COLUMNS: ReadonlyArray<{ col: string; val: null | 0 }> = [
  { col: "geo_precision", val: null },
  { col: "lat", val: null },
  { col: "lng", val: null },
  { col: "geocode_source", val: null },
  { col: "geocode_outcome", val: null },
  { col: "geocode_attempts", val: 0 },
  { col: "geocode_attempted_at", val: null },
];

/**
 * Shared by PUT /admin/knowledge and POST /admin/agents/location-coherence-fix:
 * given the address / postal_code values that are ABOUT to be written to
 * agent_knowledge (undefined = that column is not written), decide whether the
 * geocode must be invalidated and return the `agents` column updates to apply
 * in the same transaction. Reads the stored values; writes nothing.
 */
export function geocodeInvalidationFor(
  db: { prepare(sql: string): { get(...a: unknown[]): unknown } },
  agentId: string,
  finalAddressWrite: { val: unknown } | undefined,
  finalPostalWrite: { val: unknown } | undefined,
  logTag: string = "admin-knowledge",
): { invalidated: boolean; addressChanged: boolean; postalChanged: boolean; agentColumnUpdates: { col: string; val: unknown }[] } {
  if (!finalAddressWrite && !finalPostalWrite) {
    return { invalidated: false, addressChanged: false, postalChanged: false, agentColumnUpdates: [] };
  }
  const geoOldRow = db
    .prepare("SELECT address, postal_code FROM agent_knowledge WHERE agent_id = ?")
    .get(agentId) as { address?: string | null; postal_code?: string | null } | undefined;
  const addressChanged = !!finalAddressWrite && valueChanged(geoOldRow?.address, finalAddressWrite.val);
  const postalChanged = !!finalPostalWrite && valueChanged(geoOldRow?.postal_code, finalPostalWrite.val);
  if (!addressChanged && !postalChanged) {
    return { invalidated: false, addressChanged, postalChanged, agentColumnUpdates: [] };
  }
  console.log(
    `[${logTag}] geocode invalidated for agent ${agentId} — ` +
    `address_changed=${addressChanged} postal_changed=${postalChanged}`,
  );
  return {
    invalidated: true,
    addressChanged,
    postalChanged,
    agentColumnUpdates: GEOCODE_RESET_AGENT_COLUMNS.map((u) => ({ ...u })),
  };
}

// ─── Column write — body fields → agent_knowledge ──────────────────────
//
// We do the provenance update in a single transaction with the column
// upsert so partial writes don't leave the row in a half-state.

type IncomingBody = {
  agent_id?: string;
  about?: string;
  products?: unknown;
  openingHours?: unknown;
  address?: string;
  phone?: string;
  email?: string;
  postalCode?: string;
  website?: string;
  // dev-request 2026-09-09-outreach-profilkvalitet: `agents.city` had NO write
  // path before this — see the dedicated city write-path block below.
  city?: string;
  // PR-A: CONTENT fields that live on the `agents` table (not agent_knowledge).
  // Additive + backward-compatible — omitting them preserves existing values.
  // `description` is a string; `categories` is a JSON array (string[] preferred;
  // a pre-serialized JSON string is also accepted).
  description?: string;
  categories?: unknown;
  field_provenance?: IncomingProvenance;
  // orch-pr-17: opt-in flag to enable the SAFE correct-not-just-add overwrite
  // path for factual fields. Default OFF (also accepted as ?allow_correct=1).
  allow_correct?: boolean;
  // W40 write guards: the page the `phone` value was read from. Alternatively
  // a field_provenance.phone record with `source_url` for the same number.
  phone_source_url?: string;
  // W40 write guards: required for an owner-relayed phone (CS) —
  // { channel: "email"|"phone"|"portal", ref, received_at }.
  owner_relay_evidence?: unknown;
};

router.put("/", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
  // pause-mekanisk-gjerde) ───────────────────────────────────────────────────
  // THIS is the endpoint `lokal-agent-enrichment` PUTs into, and the one that
  // wrote ~8 agents in violation on 2026-08-20 while an RFB pause was live.
  // The gate runs FIRST — before agent_id validation, before the 404 lookup,
  // before any column or provenance work — and fails CLOSED, so a lookup that
  // cannot answer blocks the write instead of waving it through. The vertical
  // is read from the target agent's own `agents.vertical_id`; an unknown or
  // missing agent_id resolves to that column's own default ('rfb').
  {
    // `getDb` (the thunk), not `getDb()`: see the import comment / finding 3.
    const pauseBlock = enrichmentWritePauseBlockForAgents(getDb, [
      typeof (req.body as any)?.agent_id === "string" ? ((req.body as any).agent_id as string) : "",
    ]);
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  const body = (req.body ?? {}) as IncomingBody;
  const agentId = typeof body.agent_id === "string" ? body.agent_id.trim() : "";
  if (!agentId) {
    res.status(400).json({ error: "agent_id required" });
    return;
  }

  const db = getDb();
  const agentRow = db.prepare("SELECT id, name FROM agents WHERE id = ?").get(agentId) as
    | { id: string; name?: string | null }
    | undefined;
  if (!agentRow) {
    res.status(404).json({ error: "agent not found" });
    return;
  }

  // HTML codes from the producer's page («G&#229;rd», «&lt;p&gt;») are decoded
  // before anything below reads the texts, so the gates judge what will be
  // shown and the column never gets the codes.
  for (const f of ["about", "description"] as const) {
    if (typeof body[f] === "string") body[f] = storableProse(body[f]);
  }

  // ── Økologi S3b: organic-claim write gate (RFB_ORGANIC_CLAIM_GATE) ───────
  // A2A dev-request 2026-10-28-rfb-okologisk-merking-debio-register-og-
  // tekstrevisjon, S3 punkt 1. This is the enrichment door, so for a producer
  // WITHOUT a valid Debio status (debio_verified, the S0 rule): free text
  // (about, description, a product note) with an organic claim is refused
  // BEFORE any write, same shape as the junk gates below plus the outcome
  // code; product names and categories lose their organic entries
  // (deterministic list rule) and the rest of the write goes ahead. Flag off,
  // a verified producer, or no organic words: nothing here runs or changes.
  const organicGateOutcomes: Array<{ field: string; outcome: string }> = [];
  {
    // The agents row is read only with the flag on (flag off: no extra query).
    const debioAgent = organicClaimGateEnabled() ? readDebioVerified(db, agentId) : null;
    if (debioAgent && organicClaimGateApplies(debioAgent)) {
      for (const f of ["about", "description"] as const) {
        if (typeof body[f] === "string" && hasUnverifiedOrganicClaim(body[f], debioAgent)) {
          logOrganicClaimGate("PUT /admin/knowledge", REFUSED_ORGANIC_CLAIM_UNVERIFIED, agentId, f);
          res.status(400).json({
            error: `${f} contains an organic claim for a producer without Debio status — rejected`,
            outcome: REFUSED_ORGANIC_CLAIM_UNVERIFIED,
            field: f,
            agent_id: agentId,
          });
          return;
        }
      }
      if (Array.isArray(body.products)) {
        const pg = gateOrganicProductsForWrite(body.products as unknown[]);
        if (!pg.ok) {
          logOrganicClaimGate("PUT /admin/knowledge", REFUSED_ORGANIC_CLAIM_UNVERIFIED, agentId, pg.field);
          res.status(400).json({
            error: `${pg.field} contains an organic claim for a producer without Debio status — rejected`,
            outcome: REFUSED_ORGANIC_CLAIM_UNVERIFIED,
            field: pg.field,
            agent_id: agentId,
          });
          return;
        }
        if (pg.changed) {
          body.products = pg.products;
          organicGateOutcomes.push({ field: "products", outcome: STRIPPED_ORGANIC_CLAIM_UNVERIFIED });
          logOrganicClaimGate("PUT /admin/knowledge", STRIPPED_ORGANIC_CLAIM_UNVERIFIED, agentId, "products");
        }
      }
      if (body.categories !== undefined) {
        let cats: unknown = body.categories;
        if (typeof cats === "string") {
          const t = cats.trim();
          if (t.startsWith("[")) {
            try { cats = JSON.parse(t); } catch { cats = null; /* left to the write path as before */ }
          } else {
            cats = [t];
          }
        }
        if (Array.isArray(cats)) {
          const cg = stripOrganicCategoriesForWrite(cats);
          if (cg.changed) {
            body.categories = cg.list;
            organicGateOutcomes.push({ field: "categories", outcome: STRIPPED_ORGANIC_CLAIM_UNVERIFIED });
            logOrganicClaimGate("PUT /admin/knowledge", STRIPPED_ORGANIC_CLAIM_UNVERIFIED, agentId, "categories");
          }
        }
      }
    }
  }

  // orch-pr-17: opt-in "correct-not-just-add" flag. Default OFF — when off, the
  // factual-column overwrite gating below is skipped entirely and the endpoint's
  // write behaviour is unchanged. Accepts ?allow_correct=1|true or body flag.
  const allowCorrect =
    body.allow_correct === true ||
    req.query?.allow_correct === "1" ||
    req.query?.allow_correct === "true";

  // ── Build the column-write piece ──────────────────────────────────────
  // Only touch columns the caller actually provided (matching the spirit
  // of the existing knowledge-service.upsertKnowledge merge — `undefined`
  // preserves, explicit value overwrites).
  const columnUpdates: { col: string; val: unknown }[] = [];
  let aboutRejectedReason: string | undefined;
  if (typeof body.about === "string") {
    // dev-request 2026-08-25-agent-knowledge-about-code-artifact-gap:
    // `agent_knowledge.about` is `agents.description`'s sibling field (same
    // "producer description" role, always read/written in pairs elsewhere in
    // the codebase) but had ZERO validation here — #706 gated `description`
    // below (see the `looksLikeCodeArtifact(body.description)` check further
    // down this handler) and never touched this column. Same check, same
    // error shape, same reject-before-any-write posture, mirrored onto
    // `about`. This is the exact write path (`PUT /admin/knowledge`, the
    // endpoint `lokal-agent-enrichment` PUTs into) that let the real live
    // Helios Trondheim Squarespace-JS artifact land in `about` even after
    // #706 shipped.
    if (hasInternalNote(body.about)) {
      res.status(400).json({ error: "about contains an internal pipeline note — rejected" });
      return;
    }
    if (looksLikeCodeArtifact(body.about)) {
      res.status(400).json({ error: "about contains code/script artifacts — rejected" });
      return;
    }
    // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-
    // beskrivelser: same door, same shape, for gambling copy scraped off a
    // hijacked/lapsed producer domain.
    if (looksLikeThemeSpam(body.about)) {
      res.status(400).json({ error: "about looks like gambling/theme spam (hijacked domain) — rejected" });
      return;
    }
    // dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn
    // (slice 2): an about text corrected with POST
    // /admin/agents/content-correction is not replaced by a different value
    // here (with or without allow_correct — the shared admin key is never the
    // owner). Same handling as the address below: the rest of the call is
    // written, the response carries about_rejected_reason.
    if (adminCorrectedAboutBlocks(db, agentId, body.about)) {
      aboutRejectedReason = ADMIN_CORRECTED;
      console.log(`[admin-knowledge] about write REFUSED for agent ${agentId} — ${ADMIN_CORRECTED}; not written`);
    } else if (withheldTextBlocksWrite(db, agentId, "about", body.about)) {
      aboutRejectedReason = "stored_organic_text_withheld";
      console.log(`[admin-knowledge] about write REFUSED for agent ${agentId} — ${aboutRejectedReason}; not written`);
    } else {
      columnUpdates.push({ col: "about", val: body.about });
    }
  }
  // dev-request 2026-09-09-outreach-profilkvalitet: strip a trailing ", Norge"
  // / ", NORGE" (case-insensitive, any run of trailing whitespace) from every
  // address written through this route — see stripTrailingNorgeSuffix()
  // below for the pure function + the GET/POST sweep for existing rows.
  // Touches ONLY that trailing token; the rest of the string is untouched.
  // dev-request 2026-11-08-rfb-adresse-skriveveier-respekterer-admin-retting:
  // an address a person corrected with POST /admin/agents/content-correction
  // is not replaced by a different value here — with or without allow_correct
  // (this lane is the shared admin key, never the owner). The rest of the call
  // is written as before; the response carries address_rejected_reason.
  let addressRejectedReason: string | undefined;
  if (typeof body.address === "string") {
    const addressVal = stripTrailingNorgeSuffix(body.address);
    if (adminCorrectedAddressBlocks(db, agentId, addressVal)) {
      addressRejectedReason = ADMIN_CORRECTED;
      console.log(`[admin-knowledge] address write REFUSED for agent ${agentId} — ${ADMIN_CORRECTED}; not written`);
    } else {
      columnUpdates.push({ col: "address", val: addressVal });
    }
  }
  // ── Phone write guard (W40 RFB spot-check, Aalan Gård) ─────────────────
  // This endpoint is the admin/auto enrichment lane (X-Admin-Key only). A
  // phone value is written only when it is SEEN on the source page the write
  // names (phone_source_url, or a field_provenance.phone record with
  // source_url for the same number) — fetched here through the SSRF-guarded
  // fetchPage, per-host 429 cooldown, unreadable page => not written. See
  // services/phone-source-write-guard.ts for the exempt cases (clearing,
  // re-sending the stored number, an owner relay carrying
  // `owner_relay_evidence: {channel, ref, received_at}` — logged + audited;
  // an `owner` provenance record alone is NOT an exemption, the admin key is
  // shared by CS and the enrichment routine).
  // A refused phone is dropped from the write set (siblings still written,
  // same convention as website_rejected_reason) together with its own
  // provenance records; the response carries `phone_write` +
  // `phone_rejected_reason`, and the whole call is a 422 when the phone was
  // the only thing it would have written.
  let phoneWrite: PhoneWriteVerdict | undefined;
  let phoneBefore: string | null = null;
  if (typeof body.phone === "string") {
    const existingPhoneRow = db.prepare("SELECT phone FROM agent_knowledge WHERE agent_id = ?").get(agentId) as
      | { phone?: string | null }
      | undefined;
    const fp = body.field_provenance && typeof body.field_provenance === "object"
      ? (body.field_provenance as Record<string, unknown>)
      : undefined;
    phoneBefore = existingPhoneRow?.phone ?? null;
    phoneWrite = await guardAutoPhoneWrite({
      phone: body.phone,
      existingPhone: phoneBefore,
      explicitSourceUrl: body.phone_source_url,
      fieldProvenancePhone: fp?.phone,
      ownerRelayEvidence: body.owner_relay_evidence,
      adminRemovedCheck: { db, agentId },
    });
    if (phoneWrite.allowed) {
      columnUpdates.push({ col: "phone", val: body.phone });
    } else {
      console.log(
        `[admin-knowledge] phone write REJECTED for agent ${agentId} — ${phoneWrite.outcome}` +
          (phoneWrite.source_url ? ` (${phoneWrite.source_url})` : "") + "; not written",
      );
      if (fp && fp.phone !== undefined) {
        body.field_provenance = { ...fp, phone: withoutPhoneProvenanceFor(fp.phone, body.phone) } as IncomingProvenance;
      }
      const otherWriteKeys = [
        "about", "address", "email", "postalCode", "website", "products", "openingHours",
        "description", "categories", "city",
      ].filter((k) => (body as Record<string, unknown>)[k] !== undefined);
      const otherProvKeys = fp ? Object.keys(fp).filter((k) => k !== "phone") : [];
      if (otherWriteKeys.length === 0 && otherProvKeys.length === 0) {
        res.status(422).json({
          success: false,
          error: "phone_not_substantiated",
          agent_id: agentId,
          phone_write: phoneWrite,
          phone_rejected_reason: phoneWrite.outcome,
        });
        return;
      }
    }
  }
  if (typeof body.email === "string") columnUpdates.push({ col: "email", val: body.email });
  // dev-request 2026-12-22-rfb-feil-adresser-fra-navnesok: a postal code that
  // was corrected together with the address is protected like the address.
  let postalCodeRejectedReason: string | undefined;
  if (typeof body.postalCode === "string") {
    if (adminCorrectedFieldBlocks(db, agentId, "postal_code", body.postalCode)) {
      postalCodeRejectedReason = ADMIN_CORRECTED;
      console.log(`[admin-knowledge] postal code write REFUSED for agent ${agentId} — ${ADMIN_CORRECTED}; not written`);
    } else {
      columnUpdates.push({ col: "postal_code", val: body.postalCode });
    }
  }
  // dev-request 2026-08-22-rfbweb-about-guard: `website` had NO extraction
  // guard at all — every other factual column above at least goes through
  // this route's own orch-pr-17 correct-not-just-add gate downstream (for
  // an OVERWRITE of a populated legacy value); `website` never did, on TOP
  // of never having a junk-shape backstop either. A junk candidate (CSS-hex-
  // color/Tailwind-class string, favicon/icon file path, App Store/Play
  // Store listing host) is silently dropped from the write set — treated
  // EXACTLY like the caller never sent a website field at all, never a
  // 400/error, mirroring gateContactCandidates' "rejected == no candidate
  // found" contract — and surfaced back in the response as
  // `website_rejected_reason` so the enrichment SKILL can log it (same
  // "log the rejection reason, don't just silently drop it" discipline as
  // marketplace.ts's own gateRfbContactCandidates call sites). An empty
  // string (the existing "clear the website" spelling) is NEVER junk — it
  // is not a candidate URL at all, so it skips the classifier entirely and
  // clears exactly as before. Only the deterministic backstop is called
  // here, never the LLM judge half of contact-candidate-judge.ts's shared
  // "website" field type: this route receives already-extracted column
  // values from the enrichment SKILL, not the raw source-page text those
  // values were extracted from, so there is nothing meaningful to judge the
  // candidate against (see admin-agents-url-write.ts's own comment on the
  // same call for the fuller reasoning, which applies here identically).
  let websiteRejectedReason: string | undefined;
  if (typeof body.website === "string") {
    const trimmedWebsite = body.website.trim();
    if (trimmedWebsite === "") {
      columnUpdates.push({ col: "website", val: body.website });
    } else {
      const websiteDefect = classifyContactCandidateDefect("website", trimmedWebsite);
      if (websiteDefect.defective) {
        websiteRejectedReason = websiteDefect.reason;
        console.log(
          `[admin-knowledge] website candidate "${trimmedWebsite}" REJECTED for agent ${agentId} by junk-pattern backstop — ${websiteDefect.reason}; not written`,
        );
      } else {
        columnUpdates.push({ col: "website", val: body.website });
      }
    }
  }
  if (body.products !== undefined)
    columnUpdates.push({ col: "products", val: JSON.stringify(body.products) });
  if (body.openingHours !== undefined)
    columnUpdates.push({ col: "opening_hours", val: JSON.stringify(body.openingHours) });

  // ── PR-A: CONTENT columns that live on the `agents` table ─────────────────
  // description (string) and categories (JSON array) are NOT agent_knowledge
  // columns, so they go through a separate write set applied to `agents` in the
  // SAME transaction. Additive: only provided keys are touched. categories is
  // normalized to a JSON-array string (accepts string[] or a pre-serialized
  // JSON string; a non-array primitive is wrapped defensively as []).
  const agentColumnUpdates: { col: string; val: unknown }[] = [];
  if (typeof body.description === "string") {
    // dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding
    // (round-2 review finding): this is the live agent-driven enrichment
    // write path (lokal-agent-enrichment PUTs here) with no prior content
    // validation on `description` — structurally the same defect class as
    // the Helios Trondheim incident this whole dev-request exists to fix.
    // Reject BEFORE any write (before the transaction below, before the
    // allow_correct gating, before any other column is touched) — mirrors
    // marketplace.ts's three description-write gates exactly, same error
    // shape, for consistency across every write surface into
    // agents.description. A `null` description is NOT specially guarded
    // here: the `typeof === "string"` check above already makes null a
    // no-op (same as an omitted field), never a raw SQL NOT NULL crash, so
    // there is nothing to add there (this route's write set is built from
    // explicit type checks, not a generic pass-through of the whole body,
    // unlike marketplaceRegistry.updateAgent()).
    if (looksLikeCodeArtifact(body.description)) {
      res.status(400).json({ error: "description contains code/script artifacts — rejected" });
      return;
    }
    // Daniel 2026-09-03 ("Interne notater skal ikke vises"): this is the live
    // enrichment write path, and it is where every note now in production
    // came from — a routine appending its own verification status to the
    // customer-facing description. Refuse at the door, same shape as the
    // code-artifact gate above, so the render-time strip stays a safety net
    // for existing rows rather than the only defence.
    if (hasInternalNote(body.description)) {
      res.status(400).json({ error: "description contains an internal pipeline note — rejected" });
      return;
    }
    // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-
    // beskrivelser: gambling copy from a hijacked/lapsed domain, same gate
    // shape as the two above.
    if (looksLikeThemeSpam(body.description)) {
      res.status(400).json({ error: "description looks like gambling/theme spam (hijacked domain) — rejected" });
      return;
    }
    if (withheldTextBlocksWrite(db, agentId, "description", body.description)) {
      res.status(409).json({ error: "the stored description has an organic sentence that public reads leave out — use POST /admin/agents/content-correction", outcome: "stored_organic_text_withheld" });
      return;
    }
    agentColumnUpdates.push({ col: "description", val: body.description });
  }
  if (body.categories !== undefined) {
    let catVal: string;
    if (typeof body.categories === "string") {
      // Trust a pre-serialized JSON array string; otherwise wrap the raw string.
      const trimmed = body.categories.trim();
      catVal = trimmed.startsWith("[") ? trimmed : JSON.stringify([trimmed]);
    } else if (Array.isArray(body.categories)) {
      catVal = JSON.stringify(body.categories);
    } else {
      catVal = "[]";
    }
    agentColumnUpdates.push({ col: "categories", val: catVal });
  }

  // ── Build the field_provenance piece ──────────────────────────────────
  // PR-28: wrap merge in try/catch so an unexpected on-disk shape returns
  // a structured 500 JSON instead of letting the throw escape to express's
  // default HTML handler.
  let provenanceMerged: Record<string, ProvenanceRecord[]> | null = null;
  if (body.field_provenance && typeof body.field_provenance === "object") {
    const existingRow = db
      .prepare("SELECT field_provenance FROM agent_knowledge WHERE agent_id = ?")
      .get(agentId) as { field_provenance?: string } | undefined;
    let existing: Record<string, unknown> = {};
    if (existingRow?.field_provenance) {
      try {
        const parsed = JSON.parse(existingRow.field_provenance);
        if (parsed && typeof parsed === "object") existing = parsed as Record<string, unknown>;
      } catch {
        existing = {};
      }
    }
    try {
      provenanceMerged = mergeFieldProvenance(existing, body.field_provenance);
    } catch (mergeErr: any) {
      res.status(500).json({
        error: "field_provenance_merge_failed",
        detail: mergeErr?.message ?? String(mergeErr),
      });
      return;
    }
  }

  // ── orch-pr-17: SAFE correct-not-just-add gating (opt-in) ─────────────────
  // When allow_correct is ON, each FACTUAL column being written (products /
  // address / phone / about) that would OVERWRITE a populated, differing legacy
  // value is gated through canCorrectFactualField(). Unsafe overwrites are
  // dropped from the write set (legacy value preserved) and reported. Pure ADDs
  // (no existing value) and non-factual columns are never gated, so additive
  // enrichment is unchanged. When allow_correct is OFF this block does nothing.
  const corrections: Array<{ field: string; action: "applied" | "refused" | "added" | "noop"; reason: string }> = [];

  // ── City write path (dev-request 2026-09-09-outreach-profilkvalitet) ──────
  // `agents.city` had NO write path before this PUT accepted address/
  // postalCode/about/products/description/categories but not city, so it
  // could only ever be set once, at POST /admin/agents/register. An empty
  // city breaks seo.ts's hero location line, buildProducerAnswerFirstOpening
  // (needs 2 of {products, city}), JSON-LD addressLocality, and the contact
  // card's postal-code-only fallback.
  //
  // Unlike products/address/phone/about above (whose overwrite gating only
  // runs at all when allow_correct is requested — see the block below), a
  // populated existing city is refused UNCONDITIONALLY unless allow_correct
  // is set AND canCorrectFactualField() (the exact same guard those four
  // fields use once allow_correct IS on) approves the correction. Pure ADDs
  // (existing city empty) and no-op writes (identical value) are always
  // allowed, same as the generic gating below. Kept in its own
  // `cityColumnUpdates` set, merged into `agentColumnUpdates` only AFTER the
  // generic allow_correct-gated loop below has run, so that loop — which has
  // no "city" entry in its own existingColVal map — never re-processes city
  // and double-reports it in `corrections`.
  const cityColumnUpdates: { col: string; val: unknown }[] = [];
  let cityRejectedReason: string | undefined;
  if (typeof body.city === "string") {
    const newCity = body.city;
    const existingCityRow = db.prepare("SELECT city FROM agents WHERE id = ?").get(agentId) as
      | { city?: string | null }
      | undefined;
    const oldCity = existingCityRow?.city ?? null;
    const oldPopulated = typeof oldCity === "string" && oldCity.trim() !== "";
    if (adminCorrectedFieldBlocks(db, agentId, "city", newCity)) {
      // Corrected with content-correction: refused with or without
      // allow_correct, like the address.
      cityRejectedReason = ADMIN_CORRECTED;
      if (allowCorrect) corrections.push({ field: "city", action: "refused", reason: ADMIN_CORRECTED });
      console.log(`[admin-knowledge] city write REFUSED for agent ${agentId} — ${ADMIN_CORRECTED}; not written`);
    } else if (!oldPopulated || oldCity === newCity) {
      // Pure ADD, or the incoming value matches what's already there —
      // nothing is being overwritten, so no gate applies.
      cityColumnUpdates.push({ col: "city", val: newCity });
    } else if (!allowCorrect) {
      cityRejectedReason = "city_populated_allow_correct_required";
      console.log(
        `[admin-knowledge] city overwrite for agent ${agentId} REJECTED — existing city is populated and allow_correct was not set; not written`,
      );
    } else {
      // allow_correct is on: run the SAME correction guard products/address/
      // phone/about use once allow_correct is requested for THEM, so a
      // genuine city overwrite still needs real evidence, never just an
      // opt-in flag on its own.
      const cityProvRow = db
        .prepare("SELECT field_provenance, curated_fields FROM agent_knowledge WHERE agent_id = ?")
        .get(agentId) as { field_provenance?: string | null; curated_fields?: string | null } | undefined;
      let cityExistingProv: Record<string, unknown> = {};
      if (cityProvRow?.field_provenance) {
        try {
          const parsed = JSON.parse(cityProvRow.field_provenance);
          if (parsed && typeof parsed === "object") cityExistingProv = parsed as Record<string, unknown>;
        } catch {
          /* malformed on-disk provenance — treated as none */
        }
      }
      const cityWoUnverified =
        !!cityExistingProv.website_ownership &&
        typeof cityExistingProv.website_ownership === "object" &&
        (cityExistingProv.website_ownership as Record<string, unknown>).status === "unverified";
      let cityCurated: Record<string, unknown> = {};
      if (cityProvRow?.curated_fields) {
        try {
          const parsed = JSON.parse(cityProvRow.curated_fields);
          if (parsed && typeof parsed === "object") cityCurated = parsed as Record<string, unknown>;
        } catch {
          /* malformed curated_fields — treated as not curated */
        }
      }
      let cityIncomingProv: Record<string, ProvenanceRecord[]> = {};
      if (body.field_provenance && typeof body.field_provenance === "object") {
        try {
          cityIncomingProv = mergeFieldProvenance({}, body.field_provenance);
        } catch {
          /* malformed incoming payload — treated as no incoming provenance */
        }
      }
      const decision = canCorrectFactualField({
        field: "city",
        existingFieldProvenance: cityExistingProv["city"],
        websiteOwnershipUnverified: cityWoUnverified,
        incomingFieldProvenance: cityIncomingProv["city"],
        isCurated: !!cityCurated["city"],
      });
      if (decision.allowed) {
        cityColumnUpdates.push({ col: "city", val: newCity });
        corrections.push({ field: "city", action: "applied", reason: decision.reason });
      } else {
        cityRejectedReason = decision.reason;
        corrections.push({ field: "city", action: "refused", reason: decision.reason });
      }
    }
  }

  if (allowCorrect && (columnUpdates.length > 0 || agentColumnUpdates.length > 0)) {
    // Parse existing row: current factual column values + field_provenance + curated_fields.
    const existingRow = db
      .prepare(
        "SELECT about, address, phone, products, field_provenance, curated_fields FROM agent_knowledge WHERE agent_id = ?",
      )
      .get(agentId) as
      | {
          about?: string | null;
          address?: string | null;
          phone?: string | null;
          products?: string | null;
          field_provenance?: string | null;
          curated_fields?: string | null;
        }
      | undefined;

    // Parse existing field_provenance (for per-field provenance + website_ownership).
    let existingProv: Record<string, unknown> = {};
    if (existingRow?.field_provenance) {
      try {
        const parsed = JSON.parse(existingRow.field_provenance);
        if (parsed && typeof parsed === "object") existingProv = parsed as Record<string, unknown>;
      } catch {
        existingProv = {};
      }
    }
    const woUnverified =
      !!existingProv.website_ownership &&
      typeof existingProv.website_ownership === "object" &&
      (existingProv.website_ownership as Record<string, unknown>).status === "unverified";

    // Parse curated_fields (locked fields enrichment must never touch).
    let curated: Record<string, unknown> = {};
    if (existingRow?.curated_fields) {
      try {
        const parsed = JSON.parse(existingRow.curated_fields);
        if (parsed && typeof parsed === "object") curated = parsed as Record<string, unknown>;
      } catch {
        curated = {};
      }
    }

    // Normalise the INCOMING provenance on its own (existing={}) so we can judge
    // the NEW value's source tiers per field.
    let incomingProv: Record<string, ProvenanceRecord[]> = {};
    if (body.field_provenance && typeof body.field_provenance === "object") {
      try {
        incomingProv = mergeFieldProvenance({}, body.field_provenance);
      } catch {
        incomingProv = {};
      }
    }

    // PR-A: existing CONTENT values from the `agents` table (description/categories).
    const agentExistingRow = db
      .prepare("SELECT description, categories FROM agents WHERE id = ?")
      .get(agentId) as { description?: string | null; categories?: string | null } | undefined;

    // Map column-name → existing stored value (raw column string). Includes the
    // agents-table content columns so the same gating loop logic can run on them.
    const existingColVal: Record<string, string | null | undefined> = {
      about: existingRow?.about,
      address: existingRow?.address,
      phone: existingRow?.phone,
      products: existingRow?.products,
      description: agentExistingRow?.description,
      categories: agentExistingRow?.categories,
    };

    // Filter columnUpdates: drop unsafe factual overwrites.
    const keptUpdates: typeof columnUpdates = [];
    for (const u of columnUpdates) {
      if (!CORRECTABLE_FACTUAL_FIELDS.includes(u.col)) {
        keptUpdates.push(u); // non-factual column — never gated.
        continue;
      }
      const oldVal = existingColVal[u.col];
      const oldPopulated = typeof oldVal === "string" && oldVal.trim() !== "" && oldVal.trim() !== "[]";
      const newStr = u.val == null ? "" : String(u.val);
      if (!oldPopulated) {
        // Pure ADD (no real legacy value) — normal additive write, always allowed.
        keptUpdates.push(u);
        corrections.push({ field: u.col, action: "added", reason: "no_existing_value" });
        continue;
      }
      if (String(oldVal) === newStr) {
        // Unchanged — no overwrite happening.
        keptUpdates.push(u);
        corrections.push({ field: u.col, action: "noop", reason: "unchanged" });
        continue;
      }
      // Real overwrite of a populated, differing legacy value → gate it.
      const decision = canCorrectFactualField({
        field: u.col,
        existingFieldProvenance: existingProv[u.col],
        websiteOwnershipUnverified: woUnverified,
        incomingFieldProvenance: incomingProv[u.col],
        isCurated: !!curated[u.col],
        // W40 write guards: lets a homepage/Brreg street address replace a
        // road-designation-only address (canCorrectFactualField's own rule).
        existingValue: typeof oldVal === "string" ? oldVal : null,
        incomingValue: newStr,
        ownName: agentRow.name ?? null,
      });
      if (decision.allowed) {
        keptUpdates.push(u);
        corrections.push({ field: u.col, action: "applied", reason: decision.reason });
      } else {
        // Refused — drop this column from the write set; legacy value preserved.
        corrections.push({ field: u.col, action: "refused", reason: decision.reason });
      }
    }
    // Replace the write set with the gated one.
    columnUpdates.length = 0;
    columnUpdates.push(...keptUpdates);

    // PR-A: gate the agents-table CONTENT columns (description/categories) with
    // the SAME logic. canCorrectFactualField treats them as CONTENT fields, so a
    // single website_homepage source overwrites google_places content, while
    // curated_locked refuses absolutely. Pure ADDs and unchanged values pass.
    const keptAgentUpdates: typeof agentColumnUpdates = [];
    for (const u of agentColumnUpdates) {
      const oldVal = existingColVal[u.col];
      const oldPopulated = typeof oldVal === "string" && oldVal.trim() !== "" && oldVal.trim() !== "[]";
      const newStr = u.val == null ? "" : String(u.val);
      if (!oldPopulated) {
        keptAgentUpdates.push(u);
        corrections.push({ field: u.col, action: "added", reason: "no_existing_value" });
        continue;
      }
      if (String(oldVal) === newStr) {
        keptAgentUpdates.push(u);
        corrections.push({ field: u.col, action: "noop", reason: "unchanged" });
        continue;
      }
      const decision = canCorrectFactualField({
        field: u.col,
        existingFieldProvenance: existingProv[u.col],
        websiteOwnershipUnverified: woUnverified,
        incomingFieldProvenance: incomingProv[u.col],
        isCurated: !!curated[u.col],
      });
      if (decision.allowed) {
        keptAgentUpdates.push(u);
        corrections.push({ field: u.col, action: "applied", reason: decision.reason });
      } else {
        corrections.push({ field: u.col, action: "refused", reason: decision.reason });
      }
    }
    agentColumnUpdates.length = 0;
    agentColumnUpdates.push(...keptAgentUpdates);
  }

  // Admin-corrected address (refused above, before the allow_correct gate saw
  // it): reported in corrections[] like any other refused field.
  if (allowCorrect && addressRejectedReason) {
    corrections.push({ field: "address", action: "refused", reason: addressRejectedReason });
  }
  if (allowCorrect && aboutRejectedReason) {
    corrections.push({ field: "about", action: "refused", reason: aboutRejectedReason });
  }

  // Merge in the city write decided above — AFTER the generic allow_correct-
  // gated loop, which has no "city" entry in its own existingColVal map and
  // would otherwise treat any city entry it saw as a pure ADD and
  // double-report it in `corrections`.
  agentColumnUpdates.push(...cityColumnUpdates);

  // ── Geocode invalidation on a real address/postal_code change ──────────
  // dev-request 2026-09-11-rettet-adresse-oppdaterer-ikke-kartpunktet. Runs
  // AFTER every gate above (allow_correct corrections, the city write path)
  // has finished deciding what actually lands in `columnUpdates`, so a
  // REFUSED overwrite (the old value is kept — see the allow_correct gating
  // loop above) never triggers an invalidation it has no business causing.
  // Compares the OLD stored value to the value that is about to be written
  // (address is compared post-normalisation — stripTrailingNorgeSuffix has
  // already run on it above — since that is what will actually land in the
  // column) so a write that merely re-submits the same address/postal_code
  // (a repeat enrichment run, or a PUT that only touches a sibling field)
  // never resets a good geocode — see valueChanged()'s own header.
  //
  // Reset fields are the exact set the dev-request specifies: geo_precision/
  // lat/lng/geocode_source/geocode_outcome to NULL, geocode_attempts to 0,
  // geocode_attempted_at to NULL — which is precisely what makes the row
  // selectable again under agents-geocode-worker.ts's IMPROVABLE/NOT_PARKED
  // predicates. Applied via `agentColumnUpdates` so it lands in the SAME
  // `UPDATE agents` statement as any description/categories/city write this
  // request also made (single statement, same transaction as the
  // agent_knowledge column write below).
  // The decision + reset column set live in geocodeInvalidationFor() (shared
  // with POST /admin/agents/location-coherence-fix).
  const geoInvalidation = geocodeInvalidationFor(
    db,
    agentId,
    columnUpdates.find((u) => u.col === "address"),
    columnUpdates.find((u) => u.col === "postal_code"),
  );
  const geocodeInvalidated = geoInvalidation.invalidated;
  agentColumnUpdates.push(...geoInvalidation.agentColumnUpdates);

  // ── Apply ─────────────────────────────────────────────────────────────
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    // Ensure a row exists. The agent_knowledge row may not be present
    // for newly-registered agents that haven't been enriched before.
    const existsRow = db
      .prepare("SELECT 1 AS one FROM agent_knowledge WHERE agent_id = ?")
      .get(agentId) as { one: number } | undefined;
    if (!existsRow) {
      db.prepare(
        "INSERT INTO agent_knowledge (agent_id, field_provenance, updated_at) VALUES (?, '{}', ?)",
      ).run(agentId, now);
    }

    if (columnUpdates.length > 0) {
      const setClause = columnUpdates.map((u) => `${u.col} = ?`).join(", ");
      const params = columnUpdates.map((u) => u.val);
      params.push(now);
      params.push(agentId);
      db.prepare(
        `UPDATE agent_knowledge SET ${setClause}, updated_at = ? WHERE agent_id = ?`,
      ).run(...params);
    }

    // PR-A: write CONTENT columns that live on the `agents` table in the SAME
    // transaction (description/categories). The agents table has no updated_at
    // column, so we only set the provided columns. Column names are from a fixed
    // allow-list (description/categories), never user input, so the dynamic SET
    // clause is injection-safe.
    if (agentColumnUpdates.length > 0) {
      const aSet = agentColumnUpdates.map((u) => `${u.col} = ?`).join(", ");
      const aParams = agentColumnUpdates.map((u) => u.val);
      aParams.push(agentId);
      db.prepare(`UPDATE agents SET ${aSet} WHERE id = ?`).run(...aParams);
    }

    if (provenanceMerged !== null) {
      db.prepare(
        "UPDATE agent_knowledge SET field_provenance = ?, updated_at = ? WHERE agent_id = ?",
      ).run(JSON.stringify(provenanceMerged), now, agentId);
    }
  });

  try {
    tx();
  } catch (err: any) {
    res.status(500).json({ error: "write_failed", detail: err?.message ?? String(err) });
    return;
  }

  // W40 write guards: every owner-relay phone write that actually landed is
  // logged + audited (an allow_correct refusal may still have dropped it).
  const phoneLanded = columnUpdates.find((u) => u.col === "phone");
  if (phoneWrite?.outcome === "owner_relay" && phoneWrite.owner_relay_evidence && phoneLanded) {
    recordOwnerRelayPhoneAudit(db, agentId, phoneBefore, String(phoneLanded.val), phoneWrite.owner_relay_evidence, "put_admin_knowledge");
  }

  // Echo back what we ended up with — useful for the SKILL to log
  // counts per field for the daily enrichment-report.
  const summary: Record<string, number> = {};
  if (provenanceMerged) {
    for (const [field, arr] of Object.entries(provenanceMerged)) {
      summary[field] = arr.length;
    }
  }

  res.json({
    success: true,
    agent_id: agentId,
    // PR-A: include agents-table content columns (description/categories) in the
    // echoed set alongside the agent_knowledge columns.
    columns_updated: [...columnUpdates.map((u) => u.col), ...agentColumnUpdates.map((u) => u.col)],
    field_provenance_counts: summary,
    // dev-request 2026-09-11-rettet-adresse-oppdaterer-ikke-kartpunktet:
    // present only when this write actually changed address/postal_code and
    // therefore reset the geocode fields (see the block above) — absent (not
    // `false`) on every ordinary call, same convention as the other
    // present-only-when-it-happened flags below.
    ...(geocodeInvalidated ? { geocode_invalidated: true } : {}),
    // orch-pr-17: present only when allow_correct was on — per-field outcome of
    // the correct-not-just-add guard (applied / refused / added / noop).
    ...(allowCorrect ? { allow_correct: true, corrections } : {}),
    // dev-request 2026-08-22-rfbweb-about-guard: present only when a website
    // candidate was actually rejected by the junk-pattern backstop — absent
    // (not `null`/`undefined`) on every ordinary call, so no existing
    // consumer's shape assertion changes.
    ...(websiteRejectedReason ? { website_rejected_reason: websiteRejectedReason } : {}),
    // dev-request 2026-09-09-outreach-profilkvalitet: present only when a city
    // overwrite was actually rejected (existing city populated, allow_correct
    // absent, or canCorrectFactualField refused it) — absent (not null) on
    // every ordinary call, same convention as website_rejected_reason above.
    ...(cityRejectedReason ? { city_rejected_reason: cityRejectedReason } : {}),
    // Present only when an admin-corrected address was left alone ("admin_corrected").
    ...(addressRejectedReason ? { address_rejected_reason: addressRejectedReason } : {}),
    ...(postalCodeRejectedReason ? { postal_code_rejected_reason: postalCodeRejectedReason } : {}),
    // Present only when an admin-corrected about was left alone ("admin_corrected").
    ...(aboutRejectedReason ? { about_rejected_reason: aboutRejectedReason } : {}),
    // W40 write guards: present only when the call carried a `phone` — the
    // guard's verdict (outcome: verified / unchanged / cleared / owner_relay /
    // rejected_no_source_url / rejected_source_url_invalid /
    // rejected_not_on_source_page / fetch_failed / cooldown_skipped).
    ...(phoneWrite ? { phone_write: phoneWrite } : {}),
    ...(phoneWrite && !phoneWrite.allowed ? { phone_rejected_reason: phoneWrite.outcome } : {}),
    // Økologi S3b: present only when the organic-claim gate stripped a list.
    ...(organicGateOutcomes.length ? { organic_claim_gate: organicGateOutcomes } : {}),
  });
});


export default router;

// ─── POST /admin/prune-dead-urls (orch-pr-9, 2026-06-14) ─────────────────────
//
// Scans agent_knowledge.website for junk/dead values and optionally nulls them.
// Two categories are pruned:
//   1. placeholder/non-URL — does not parse as a valid URL with a host, or
//      matches placeholder patterns (case-insensitive).
//   2. aggregator/directory host — the registrable host is in
//      KNOWN_DIRECTORY_HOSTS via isKnownDirectoryHost().
//
// Everything else is left alone (a real-looking domain is kept even if its
// last probe failed — "blank is worse than stale" per enrichment policy).
//
// Params:
//   ?apply=1  or  body { apply: true }  — write to DB; default = dry-run.
//   ?limit=N                            — cap rows scanned (omit = whole table).
//   ?offset=N                           — DRY-RUN ONLY: skip N rows (deterministic
//                                         ORDER BY agent_id) to inspect the whole
//                                         table past the first batch (orch-pr-27).
//                                         REJECTED (400) together with apply: on
//                                         apply, NULLed rows leave the candidate
//                                         set, so offset would skip survivors. To
//                                         apply across the whole table, loop
//                                         ?apply=1&limit=500 until pruned=0.
//
// Returns:
//   { success, dry_run, scanned, would_prune: { placeholder, aggregator, total },
//     sample: [{agent_id, website, reason}], pruned: <n when apply> }

// Placeholder strings that are never real URLs.
const PLACEHOLDER_PATTERNS: ReadonlyArray<RegExp> = [
  /^not available$/i,
  /^n\/a$/i,
  /^none$/i,
  /^tbd$/i,
  /^ukjent$/i,
  /^ingen$/i,
  /^-+$/,
];

// Return the full lowercased host (www stripped, e.g. "lokalmat.coop.no") for a
// parsed URL, or null if it cannot be determined. orch-pr-27: we now classify
// against the FULL host (not just the eTLD+1) so multi-label aggregator hosts
// like lokalmat.coop.no / oslo.kommune.no are caught by
// isDirectoryOrAggregatorHost (which suffix-walks + matches host families).
function parsedHostForUrl(raw: string): string | null {
  let parsed: URL;
  try {
    // Ensure scheme is present so URL() can parse it.
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (!host) return null;
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return null;
  return host;
}

type PruneReason = "placeholder" | "aggregator";

interface PruneSample {
  agent_id: string;
  website: string;
  reason: PruneReason;
}

function classifyWebsite(website: string): PruneReason | null {
  const trimmed = website.trim();
  if (!trimmed) return "placeholder"; // empty → placeholder

  // Check placeholder patterns
  for (const pat of PLACEHOLDER_PATTERNS) {
    if (pat.test(trimmed)) return "placeholder";
  }

  // Parse as a URL and get the FULL host (e.g. "lokalmat.coop.no").
  const host = parsedHostForUrl(trimmed);
  if (!host) {
    // Cannot be parsed as a URL with a host → treat as placeholder
    return "placeholder";
  }

  // Directory / aggregator / municipal / placeholder host (broadened matcher).
  if (isDirectoryOrAggregatorHost(host)) return "aggregator";

  // Real-looking domain — keep it
  return null;
}

export const pruneUrlsRouter = Router();

pruneUrlsRouter.post("/prune-dead-urls", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const db = getDb();

  // Determine apply mode from query string or body
  const applyFromQuery = req.query["apply"] === "1" || req.query["apply"] === "true";
  const bodyApply = (req.body as Record<string, unknown> | undefined)?.apply;
  const applyFromBody =
    typeof bodyApply === "boolean"
      ? bodyApply
      : bodyApply === "1" || bodyApply === "true";
  const apply = applyFromQuery || applyFromBody;
  const dryRun = !apply;

  // orch-pr-27: offset is a DRY-RUN inspection aid only. On apply, pruned rows
  // drop out of the WHERE filter, so a non-zero offset would skip surviving
  // candidates (silent under-prune). Reject the combination explicitly; callers
  // page an apply by looping ?apply=1&limit=N until pruned=0.
  const offsetRaw = req.query["offset"];
  const offsetRequested =
    offsetRaw !== undefined && !isNaN(Number(offsetRaw)) && Number(offsetRaw) > 0;
  if (apply && offsetRequested) {
    res.status(400).json({
      success: false,
      error: "offset is not allowed with apply=1; loop ?apply=1&limit=N until pruned=0",
    });
    return;
  }

  // Optional row limit
  const limitParam = req.query["limit"];
  const limit =
    limitParam !== undefined && !isNaN(Number(limitParam)) && Number(limitParam) > 0
      ? Number(limitParam)
      : null;

  // Deterministic paging offset (validated above; 0 unless a positive dry-run offset).
  const offset = offsetRequested ? Math.floor(Number(offsetRaw)) : 0;

  // Fetch non-empty websites, deterministically ordered so limit/offset paging
  // is stable across calls. SQLite needs a LIMIT before OFFSET, so when no limit
  // is given but an offset is, we pass LIMIT -1 (= unbounded) OFFSET N.
  const base =
    "SELECT ak.agent_id, ak.website FROM agent_knowledge ak " +
    "WHERE ak.website IS NOT NULL AND trim(ak.website) != '' ORDER BY ak.agent_id";
  let rows: { agent_id: string; website: string }[];
  if (limit !== null) {
    rows = db.prepare(base + " LIMIT ? OFFSET ?").all(limit, offset) as {
      agent_id: string;
      website: string;
    }[];
  } else if (offset > 0) {
    rows = db.prepare(base + " LIMIT -1 OFFSET ?").all(offset) as {
      agent_id: string;
      website: string;
    }[];
  } else {
    rows = db.prepare(base).all() as { agent_id: string; website: string }[];
  }

  const scanned = rows.length;
  let placeholder = 0;
  let aggregator = 0;
  const sample: PruneSample[] = [];
  const toPrune: { agent_id: string; reason: PruneReason }[] = [];

  for (const row of rows) {
    const reason = classifyWebsite(row.website);
    if (reason === null) continue; // keep

    if (reason === "placeholder") placeholder++;
    else aggregator++;

    toPrune.push({ agent_id: row.agent_id, reason });
    if (sample.length < 20) {
      sample.push({ agent_id: row.agent_id, website: row.website, reason });
    }
  }

  const total = placeholder + aggregator;

  if (dryRun) {
    res.json({
      success: true,
      dry_run: true,
      scanned,
      limit,
      offset,
      would_prune: { placeholder, aggregator, total },
      sample,
    });
    return;
  }

  // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
  // pause-mekanisk-gjerde; PR review finding 1) ─────────────────────────────
  // `lokal-agent-enrichment` calls this in PHASE 4 (SKILL:
  // `POST $BASE/admin/prune-dead-urls?apply=1&limit=500`); the apply path
  // NULLs agent_knowledge.website. Gated on the APPLY path only — the dry run
  // is pure SELECT and stays usable during a pause so an operator can still
  // measure. Placed AFTER classification and BEFORE the transaction, so the
  // gate judges the verticals of the rows actually about to be nulled rather
  // than the whole scanned set; everything above is read-only, so a rejection
  // changes zero rows. Per-REQUEST: any paused vertical blocks the whole
  // prune, never a partial one. `getDb` as a thunk (finding 3).
  {
    const pauseBlock = enrichmentWritePauseBlockForAgents(
      getDb,
      toPrune.map((item) => item.agent_id),
    );
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  // Apply: null the website for each matched agent (parameterized, idempotent).
  // The WHERE website IS NOT NULL guard makes re-runs report pruned=0.
  let pruned = 0;
  if (toPrune.length > 0) {
    const updateStmt = db.prepare(
      "UPDATE agent_knowledge SET website = NULL, updated_at = datetime('now') WHERE agent_id = ? AND website IS NOT NULL"
    );
    const tx = db.transaction(() => {
      for (const item of toPrune) {
        const info = updateStmt.run(item.agent_id);
        pruned += info.changes;
      }
    });
    tx();
  }

  console.log(
    `[prune-dead-urls] scanned=${scanned} pruned=${pruned} (placeholder=${placeholder} aggregator=${aggregator})`
  );

  res.json({
    success: true,
    dry_run: false,
    scanned,
    limit,
    offset,
    would_prune: { placeholder, aggregator, total },
    sample,
    pruned,
  });
});

// ─── POST /admin/homepage-content-refresh (PR-24a, 2026-06-16) ───────────────
//
// WHY: producer profiles show WRONG content (business type / products) because
// about/products/categories were taken from google_places, not the producer's
// own homepage — which triggers profile-removal requests (Grette shown as meat
// not vegetables, Fløy listing lefser it doesn't make, Bomstad shown as fish not
// goat). PR-22 (live) added the homepage CONTENT extractors (extractVisibleText
// / extractBusinessTypeTokens / extractProductMentions / summarizeAbout) and
// made the write-path PREFER homepage (canCorrectFactualField lets a single
// website_homepage source overwrite google_places content) — but nothing wired
// them to actually WRITE content. This endpoint is that writer.
//
// WHAT: for targeted/auto-selected producers, fetch their OWN homepage
// server-side (same bypass-the-sandbox approach as /admin/homepage-provenance-
// batch), run the PR-22 extractors, build candidate about/description/products/
// categories, and write each ONLY through canCorrectFactualField() — so curated/
// locked fields are never touched and website_homepage overwrites google_places.
// On each allowed field we update the column AND merge field_provenance with a
// {source_type:"website_homepage", source_url, fetched_at, value} record via
// mergeFieldProvenance. Dry-run by default; apply=1 to write.
//
// SAFETY: NEVER touches contact fields (email/phone/address). NEVER deletes a
// producer. Excludes umbrella-tagged agents. Reuses the SSRF guard + the gate.
//
// Auth: same x-admin-key pattern as /admin/homepage-provenance-batch.

export const homepageContentRefreshRouter = Router();

// Norwegian display label per platform category (for the products[].name field;
// products is stored as ProductInfo[] = [{name, category, seasonal}]). Aligned
// with routes/seo.ts CATEGORY_LABELS_NO.
export const CATEGORY_LABEL_NO: Readonly<Record<string, string>> = {
  meat: "Kjøtt",
  dairy: "Meieri",
  vegetables: "Grønnsaker",
  fruit: "Frukt",
  bakery: "Bakervarer",
  beverages: "Drikke",
  honey: "Honning",
  eggs: "Egg",
  fish: "Fisk",
  preserves: "Syltetøy",
  herbs: "Urter",
  other: "Annet",
};

const HCR_FETCH_TIMEOUT_MS = 10_000;
const HCR_UA = "Lokal-RFB-Scraper/1.0 (+https://rettfrabonden.com)";
// Same-host sub-pages worth crawling for content (mirrors the search-enrich
// crawl's /om-oss, plus /about and /produkter per spec).
const HCR_CONTENT_PATHS: readonly string[] = ["/om-oss", "/about", "/produkter"];

/**
 * Fetch one URL's HTML server-side, classified (dev-request
 * 2026-07-27-fetch-infrastruktur-diagnose, P0-1).
 *
 * Two bugs fixed by delegating to the shared fetchPage():
 *  1. This helper still called `await resp.text()` — the exact
 *     always-decode-as-UTF-8 bug that was fixed in search-enrich's fetchHtml()
 *     (PR lokal#360) and in opplevelser's crFetchHtml() (PR lokal#365) but
 *     never in this third copy, so every windows-1252/iso-8859-1 producer page
 *     this endpoint read had its æ/ø/å corrupted before extraction.
 *  2. Every failure collapsed to `null`, which is why Phase 4c's run reports
 *     could only ever say "fetch_failed" without a cause.
 */
/**
 * Optional caller bounds for one refresh (refreshHomepageContent's
 * deadlineAt/fetchImpl). Absent (the route always sets deadlineAt since
 * dev-request 2026-10-31 S1) — every fetch below
 * is the exact pre-extraction call.
 */
type HcrFetchIo = { deadlineAt?: number; fetchImpl?: typeof fetch };
/** Tolerance between the caller's deadline and the fetch timers (see hcrFetchPage). */
const HCR_DEADLINE_SLACK_MS = 25;

async function hcrFetchPage(url: string, io?: HcrFetchIo): Promise<FetchPageResult> {
  if (!io) return fetchPage(url, { userAgent: HCR_UA, timeoutMs: HCR_FETCH_TIMEOUT_MS });
  const base: typeof fetch = io.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  if (io.deadlineAt === undefined) {
    return fetchPage(url, { userAgent: HCR_UA, timeoutMs: HCR_FETCH_TIMEOUT_MS, fetchImpl: base });
  }
  const remaining = io.deadlineAt - Date.now();
  if (remaining <= 0) {
    // Out of time before the request was even made: a transient `timeout`,
    // never a parking strike (see fetch-page.ts persistenceOf).
    return { ok: false, reason: "timeout", persistence: "transient", status: null, detail: "refresh deadline reached", attempts: 0 };
  }
  // One deadline signal shared by fetchPage's (at most two) attempts, so its
  // retry cannot run past the deadline either; each attempt's own timeout
  // still applies below it. The SSRF guard runs inside fetchPage before any
  // of this is called.
  const deadline = AbortSignal.timeout(remaining);
  // A retry started after the deadline is refused here rather than handed an
  // already-aborted signal (whose abort event never fires again).
  const bounded = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    deadline.aborted
      ? Promise.reject(deadline.reason)
      : base(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline })) as typeof fetch;
  // fetchPage's own per-attempt timer is given HCR_DEADLINE_SLACK_MS of head
  // room so the shared deadline signal is the one that fires first: when both
  // were set to `remaining`, fetchPage's timer could win by a millisecond and
  // the post-fetch deadline check (Date.now() >= deadlineAt) then saw a
  // not-yet-reached deadline and reported a plain `timeout` instead of
  // refresh_deadline_exceeded (CI determinism gate, lokal#945).
  return fetchPage(url, { userAgent: HCR_UA, timeoutMs: Math.min(HCR_FETCH_TIMEOUT_MS, remaining + HCR_DEADLINE_SLACK_MS), fetchImpl: bounded });
}

async function hcrFetchHtml(url: string, io?: HcrFetchIo): Promise<string | null> {
  const r = await hcrFetchPage(url, io);
  return r.ok ? r.html : null;
}

/**
 * Fetch a producer's homepage + same-host content sub-pages, concatenated. The
 * primary page's HTML is returned first (so summarizeAbout's og/meta lookups hit
 * the homepage), with sub-page HTML appended for the token/product scans. Returns
 * null only if the primary homepage cannot be fetched.
 */
type HcrFetchOutcome =
  | {
      ok: true;
      primaryHtml: string;
      combinedHtml: string;
      fetchUrl: string;
      finalUrl: string;
      /** Every page fetched (homepage first, then the sub-pages that answered) — the facts judge's input. */
      pages: Array<{ url: string; html: string }>;
      /**
       * Set only when the caller asked for the about-page logic (aboutPage
       * option): every fetched sub-page that is an about page (discovered
       * with CONTENT_LINK_SCORE_ABOUT, or an about fallback path) whose final
       * URL stayed inside the homepage's own host and section, in fetch
       * order. `url` is the page's final URL.
       */
      aboutPages?: Array<{ url: string; html: string }>;
      /** Set with aboutPages: every sub-page URL requested, in order. */
      subpageUrls?: string[];
    }
  | { ok: false; reason: string; persistence: FetchPersistence; status: number | null };

async function hcrFetchHomepageContent(
  homepageUrl: string,
  io?: HcrFetchIo,
  // dev-request 2026-10-27-rfb-berikelse-om-oss-sider-til-beskrivelse: set
  // only when the about-page logic is on (ENRICHMENT_ABOUT_PAGE_ENABLED or a
  // dry-run preview). Unset = the exact crawl this function always did.
  opts?: { aboutPage?: boolean },
): Promise<HcrFetchOutcome> {
  const fetchUrl = /^https?:\/\//i.test(homepageUrl) ? homepageUrl : `https://${homepageUrl}`;
  const primary = await hcrFetchPage(fetchUrl, io);
  if (!primary.ok) {
    return { ok: false, reason: primary.reason, persistence: primary.persistence, status: primary.status };
  }
  const primaryHtml = primary.html;
  let combinedHtml = primaryHtml;
  const pages: Array<{ url: string; html: string }> = [{ url: primary.finalUrl || fetchUrl, html: primaryHtml }];
  const aboutPage = opts?.aboutPage === true;
  const aboutPages: Array<{ url: string; html: string }> = [];
  const subpageUrls: string[] = [];
  // Link-driven sub-page crawl with the legacy fixed paths as fallback — see
  // buildPageEvidence in services/search-enrich.ts for the measurement that
  // motivated it (12/12 404s on the fixed guesses across three live sites),
  // and for why the base must be the FINAL url after redirects.
  try {
    const u = new URL(primary.finalUrl || fetchUrl);
    const base = `${u.protocol}//${u.host}`;
    if (!aboutPage) {
      const discovered = discoverContentLinks(primaryHtml, u.toString(), HCR_CONTENT_PATHS.length);
      const targets = discovered.length > 0 ? discovered : HCR_CONTENT_PATHS.map((p) => `${base}${p}`);
      for (const target of targets) {
        // No sub-page is started after a caller's deadline.
        if (io?.deadlineAt !== undefined && Date.now() >= io.deadlineAt) break;
        const sub = await hcrFetchHtml(target, io);
        if (sub) {
          combinedHtml += "\n" + sub;
          pages.push({ url: target, html: sub });
        }
      }
    } else {
      // Only the producer's own section counts as its about page — and only
      // such a link may take the reserved slot (a deep-path homepage on a
      // shared host must not give it to the host's root «Om oss»).
      const section = homepageSectionBase(primary.finalUrl || fetchUrl);
      const inSection = (url: string): boolean => !!section && urlIsInSection(url, section);
      // Spec 1: an about link gets one of the HCR_CONTENT_PATHS.length slots
      // even when three contact links outrank it — same number of fetches.
      const ranked = rankContentLinks(primaryHtml, u.toString(), HCR_CONTENT_PATHS.length, {
        reserveAboutSlotWithin: HCR_CONTENT_PATHS.length,
        aboutEligible: inSection,
      });
      const targets: Array<{ url: string; about: boolean }> =
        ranked.length > 0
          ? ranked.map((l) => ({ url: l.url, about: l.score === CONTENT_LINK_SCORE_ABOUT }))
          : HCR_CONTENT_PATHS.map((p) => ({ url: `${base}${p}`, about: isAboutFallbackPath(p) }));
      for (const target of targets) {
        // No sub-page is started after a caller's deadline.
        if (io?.deadlineAt !== undefined && Date.now() >= io.deadlineAt) break;
        subpageUrls.push(target.url);
        const subRes = await hcrFetchPage(target.url, io);
        const sub = subRes.ok ? subRes.html : null;
        if (sub) {
          combinedHtml += "\n" + sub;
          pages.push({ url: target.url, html: sub });
        }
        // A page identical to the homepage (a soft 404, or a redirect back to
        // the front page) is not an about page of its own.
        if (sub && subRes.ok && target.about && sub !== primaryHtml) {
          const finalSubUrl = subRes.finalUrl || target.url;
          if (inSection(finalSubUrl)) aboutPages.push({ url: finalSubUrl, html: sub });
        }
      }
    }
  } catch {
    /* malformed URL — primary homepage content still stands */
  }
  return {
    ok: true,
    primaryHtml,
    combinedHtml,
    fetchUrl,
    finalUrl: primary.finalUrl || fetchUrl,
    pages,
    ...(aboutPage ? { aboutPages, subpageUrls } : {}),
  };
}

type HcrTargetRow = {
  agent_id: string;
  name: string | null;
  homepage_url: string | null;
};

type HcrFieldWrite = {
  field: string;
  value: string;
  columnVal: unknown;
  onAgents: boolean;
  /** Provenance record only — the column itself is left as stored (categoriesCorroborateOnly). */
  provenanceOnly?: boolean;
  /** source_url for this candidate's provenance record; default the requested homepage URL. */
  sourceUrl?: string;
  /**
   * extractProductNames only: real product names replacing generic stored
   * ones — the gate gets the stored and the new value (canCorrectFactualField's
   * ok_existing_generic_category_names rule).
   */
  productNames?: boolean;
};

/**
 * The route's explicit-`agentIds` target selection, extracted unchanged
 * (dev-request 2026-09-19-rfb-marketing-utsending-inn-i-plattformjobben,
 * owner decision 2026-09-29 «Oppfriskning av hjemmeside før utsending»):
 * string ids only, trimmed, capped at `limit` BEFORE filtering, then umbrella
 * agents and agents without a usable homepage (agent_knowledge.website ||
 * agents.url) dropped. Pure SELECT.
 */
export function selectHomepageContentRefreshTargetsByIds(
  db: ReturnType<typeof getDb>,
  agentIds: readonly unknown[],
  limit: number,
): HcrTargetRow[] {
  // Explicit list — trust the caller, cap by limit, still exclude umbrellas
  // and require a usable homepage (website || agents.url).
  const ids = agentIds
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    .map((id) => id.trim())
    .slice(0, limit);
  return ids
    .map((id) => {
      const row = db
        .prepare(
          `SELECT a.id AS agent_id, a.name AS name, a.umbrella_type AS umbrella_type,
                  COALESCE(NULLIF(TRIM(k.website), ''), NULLIF(TRIM(a.url), '')) AS homepage_url
             FROM agents a
             LEFT JOIN agent_knowledge k ON k.agent_id = a.id
            WHERE a.id = ?`,
        )
        .get(id) as
        | { agent_id: string; name: string | null; umbrella_type: string | null; homepage_url: string | null }
        | undefined;
      return row;
    })
    .filter(
      (r): r is { agent_id: string; name: string | null; umbrella_type: string | null; homepage_url: string | null } =>
        !!r && r.umbrella_type == null && !!r.homepage_url && r.homepage_url.trim().length > 0,
    )
    .map((r) => ({ agent_id: r.agent_id, name: r.name, homepage_url: r.homepage_url }));
}

export type HomepageContentRefreshTarget = HcrTargetRow;

export interface HomepageContentRefreshResult {
  scanned: number;
  by_field: Record<string, number>;
  changed: Array<{ agent_id: string; fields: string[] }>;
  skipped_curated: Array<{ agent_id: string; fields: string[] }>;
  skipped_unsubstantiated: Array<{ agent_id: string; reason: string }>;
  errors: Array<{ agent_id: string; error: string }>;
  parked_now: string[];
  /**
   * dev-request 2026-10-27-rfb-berikelse-om-oss-sider-til-beskrivelse: present
   * ONLY when the about-page logic ran (ENRICHMENT_ABOUT_PAGE_ENABLED, or a
   * dry run with aboutPagePreview) — absent otherwise, so the response is
   * unchanged with the flag off. How it came to run.
   */
  about_page_mode?: AboutPageMode;
  /**
   * Present with about_page_mode: one entry per agent whose homepage was read
   * and not skipped as a theme-spam page (the before/after report).
   */
  about_candidates?: HcrAboutCandidateReport[];
  /**
   * One entry per profile whose about candidate went to the LLM judges (skive
   * B) — in an about-page run, one per judged candidate (about_review.source),
   * so up to two for a profile whose about-page text was turned down.
   */
  about_reviews: Array<{ agent_id: string; about_review: HcrAboutReview }>;
  /** Quality judge said AVVIS. */
  about_judge_rejected: number;
  /** Facts judge: the page does not support the candidate. */
  about_not_supported: number;
  /** Comparison judge: not better than the stored text. */
  about_not_better: number;
  /** A judge could not answer (missing key, timeout, non-200, ambiguous reply). */
  about_judge_unavailable: number;
  /** Only with opts.planOnlyFields in a dry run: the gate-approved writes, not written. */
  planned_writes?: HcrPlannedWrite[];
  /**
   * Only with opts.writePauseAboutRepairException (B5): the writes that passed
   * the live RFB write pause as the repair-queue exception (each one also has
   * an enrichment_write_pause_exceptions row). Absent for every other caller.
   */
  write_pause_exceptions?: Array<{ agent_id: string; field: string }>;
}

/**
 * What the about judges made of one profile's candidate (skive B). `facts` /
 * `comparison` are null when that judge was not called (an earlier judge said
 * no, the stored about is empty, or the deadline was too close).
 */
export interface HcrAboutReview {
  candidate: string;
  quality: { approved: boolean; reasoning: string };
  facts: { supported: boolean; unsupported_claims: string[] } | null;
  comparison: { verdict: string; reasoning: string } | null;
  decision: "write" | "skip";
  /** Set when a judge could not answer: which one, and why (missing key, timeout, …). */
  unavailable?: string;
  /**
   * Only when an about-page candidate was judged (dev-request 2026-10-27-
   * rfb-berikelse-om-oss-sider-til-beskrivelse; absent otherwise): which
   * candidate this entry judged — "about_page", and "homepage" for the
   * homepage candidate judged after a judge turned the about-page text down.
   */
  source?: "about_page" | "homepage";
}

/** The three about judges refreshHomepageContent calls — injectable for tests. Never expected to throw. */
export interface HcrAboutJudges {
  quality: (candidate: string, producerName: string, io: { signal?: AbortSignal }) => Promise<RfbJudgeVerdict>;
  facts: (params: { about: string; pages: AboutJudgePage[] }, io: { signal?: AbortSignal }) => Promise<AboutJudgeVerdict>;
  comparison: (
    params: { stored: string; candidate: string; producerName: string },
    io: { signal?: AbortSignal },
  ) => Promise<AboutComparisonVerdict>;
  /** Per-call timeout (ms); a judge is not started with less than this left before deadlineAt. */
  timeoutMs?: number;
}

/**
 * Per-call timeout (ms) of each about judge inside refreshHomepageContent. A
 * judge call is not STARTED with less than this left before deadlineAt (the
 * route's budget is 20 s, the morning send's 20 s per candidate).
 */
export const HCR_ABOUT_JUDGE_TIMEOUT_MS = 8_000;

/** Production judges: the real LLM calls. */
export const HCR_DEFAULT_ABOUT_JUDGES: HcrAboutJudges = {
  quality: (candidate, producerName, io) => judgeRfbAboutCandidate(candidate, producerName, "about", io),
  facts: (params, io) => judgeAboutAgainstPages(params, io),
  comparison: (params, io) => judgeAboutBetterThanStored(params, io),
  timeoutMs: HCR_ABOUT_JUDGE_TIMEOUT_MS,
};

/**
 * Test seam for the callers that cannot pass HomepageContentRefreshOptions.aboutJudges
 * themselves (the route, the morning send's refreshRfbCandidateHomepage).
 * null restores the real judges. Kept on globalThis (Symbol.for) rather than
 * in module state because several suites delete this module from
 * require.cache and load a fresh copy; the override must reach that copy too.
 */
const HCR_ABOUT_JUDGES_OVERRIDE = Symbol.for("lokal.admin-knowledge.hcrAboutJudgesOverride");
export function __setHcrAboutJudgesForTesting(judges: HcrAboutJudges | null): void {
  (globalThis as Record<symbol, unknown>)[HCR_ABOUT_JUDGES_OVERRIDE] = judges ?? undefined;
}
function hcrAboutJudgesOverride(): HcrAboutJudges | null {
  return ((globalThis as Record<symbol, unknown>)[HCR_ABOUT_JUDGES_OVERRIDE] as HcrAboutJudges | undefined) ?? null;
}

/**
 * The judges a caller without its own gets: the test override, else the real
 * ones. For a caller that wraps them (the owner refresh counts each call on
 * its run's LLM meter) and still honours the same test seam.
 */
export function currentHcrAboutJudges(): HcrAboutJudges {
  return hcrAboutJudgesOverride() ?? HCR_DEFAULT_ABOUT_JUDGES;
}

/** skipped_unsubstantiated reasons for an about candidate the judges stopped (exact strings, skive B). */
export const HCR_ABOUT_REASON_QUALITY_REJECTED = "about: kvalitetsdommer AVVIS";
export const HCR_ABOUT_REASON_NOT_SUPPORTED = "about: ikke støttet av siden";
export const HCR_ABOUT_REASON_NOT_BETTER = "about: ikke bedre enn lagret";
export const HCR_ABOUT_REASON_JUDGE_UNAVAILABLE = "about: dommer utilgjengelig";
/** The stored about changed while the judges were running: the verdict no longer applies, nothing written. */
export const HCR_ABOUT_REASON_STORED_CHANGED = "about: lagret tekst endret under oppfriskningen";

/**
 * Would canCorrectFactualField let the homepage about candidate be written to
 * `about` OR `description`? Same inputs as the write gate below (provenance,
 * website_ownership, curated lock); used only to skip judge calls whose
 * verdict could not change anything. Junk JSON reads as {} — as below.
 */
function hcrAboutGateMayWrite(
  fieldProvenanceJson: string | null | undefined,
  curatedFieldsJson: string | null | undefined,
  value: string,
  sourceUrl: string,
  storedAboutSpotCheckMismatch = false,
): boolean {
  const parse = (j: string | null | undefined): Record<string, unknown> => {
    if (!j) return {};
    try {
      const v = JSON.parse(j);
      return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const prov = parse(fieldProvenanceJson);
  const curated = parse(curatedFieldsJson);
  const woUnverified =
    !!prov.website_ownership &&
    typeof prov.website_ownership === "object" &&
    (prov.website_ownership as Record<string, unknown>).status === "unverified";
  return ["about", "description"].some(
    (field) =>
      canCorrectFactualField({
        field,
        existingFieldProvenance: prov[field],
        websiteOwnershipUnverified: woUnverified,
        incomingFieldProvenance: [
          { source_type: "website_homepage", value, fetched_at: new Date().toISOString(), source_url: sourceUrl },
        ],
        isCurated: !!curated[field],
        // AK2: about only (description keeps today's rules).
        ...(field === "about" && storedAboutSpotCheckMismatch ? { storedAboutSpotCheckMismatch: true } : {}),
      }).allowed,
  );
}

/** Whitespace-collapsed, lower-cased — "is the candidate the stored text?" */
function hcrNormalizeAbout(s: string | null | undefined): string {
  return String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * One agent's about/description choice in an about-page run — everything a
 * before/after report needs, without reading the code:
 *   - stored_about: agent_knowledge.about before the run;
 *   - homepage_candidate: summarizeAbout(homepage) and its source_url;
 *   - about_pages: every fetched about page with its candidate and verdict
 *     (AboutPageVerdict); about_page_refusal: why no about page was used
 *     when that was a source/entity reason (host or ownership refusal, or
 *     about_page_not_about_producer — the page does not name the producer);
 *   - chosen: which candidate went to the write gate ("about_page",
 *     "homepage", or "none" when neither cleared its guards), with
 *     chosen_text / chosen_source_url (the about page URL when chosen);
 *   - would_write_about: `about` is in this agent's changed[].fields (dry
 *     run: would be written; apply: was written); about_gate_reason: why the
 *     final about candidate was or was not written — the write gate's
 *     (canCorrectFactualField) reason (e.g. curated_locked,
 *     new_not_two_tierA_or_owner), an about judge's rejection reason, or
 *     refresh_deadline_exceeded when a judge could not be started in time;
 *   - about_page_judge_rejected: an about judge's reason for turning the
 *     about-page text down (quality, facts, comparison or unavailable). For
 *     the first three the homepage candidate is then judged instead, when it
 *     passed its own deterministic guards — `chosen` becomes "homepage";
 *   - subpages_fetched: the sub-page URLs requested.
 */
export type HcrAboutCandidateReport = {
  agent_id: string;
  homepage_url: string;
  stored_about: string | null;
  homepage_candidate: { text: string; source_url: string };
  about_pages: AboutPageEvaluation[];
  about_page_refusal: string | null;
  chosen: "about_page" | "homepage" | "none";
  chosen_text: string | null;
  chosen_source_url: string | null;
  would_write_about: boolean;
  about_gate_reason: string | null;
  about_page_judge_rejected: string | null;
  subpages_fetched: string[];
};

export interface HomepageContentRefreshOptions {
  /** true = the route's dry run: every candidate computed and reported, nothing written. */
  dryRun: boolean;
  /**
   * dev-request 2026-10-27-rfb-berikelse-om-oss-sider-til-beskrivelse, spec
   * 6: run the about-page logic for THIS call without the env flag. Honoured
   * ONLY together with dryRun — an apply call (or any caller that writes)
   * ignores it and follows ENRICHMENT_ABOUT_PAGE_ENABLED alone. Set by the
   * route from the body's `about_page_preview`; unset = today's behaviour.
   */
  aboutPagePreview?: boolean;
  /**
   * Absolute Date.now() deadline in ms (unset = no deadline). Set by the
   * route (now + HCR_ROUTE_TIME_BUDGET_MS, dev-request 2026-10-31 S1) and by
   * the platform-side RFB send, so a slow producer site cannot hold the run
   * past its caller's timeout: every fetch is aborted
   * at the deadline (its own 10s timeout still applies below it), no sub-page
   * is started after it, and an agent whose fetch returns after it writes
   * nothing (error `refresh_deadline_exceeded`). A deadline abort classifies
   * as `timeout` (transient) — never a parking strike.
   */
  deadlineAt?: number;
  /**
   * fetch seam handed to fetchPage (the SSRF guard in fetchPage runs before
   * it, unchanged). Unset = the global fetch, as the route always used.
   */
  fetchImpl?: typeof fetch;
  /**
   * NOTE (dev-request 2026-10-28-rfb-uttrekk-adresse-og-hjemmeside-
   * forverring, skive B): the rule below now applies to EVERY call, set or
   * not — a non-empty stored category list is never replaced, whoever calls
   * (an already corroborated list is left exactly as stored). The flag is
   * kept so existing callers compile and read the same; it no longer changes
   * anything. Historical description follows.
   *
   * NEVER set by the morning send or for the route's explicit agentIds (unset =
   * byte-identical behaviour). Set by the nightly RFB enrichment job (R6,
   * services/rfb-enrichment-nightly.ts) through refreshRfbCandidateHomepage,
   * and by the route for its AUTO-selected targets (dev-request 2026-10-15-
   * homepage-refresh-autoutvalg-erstatter-ikke-ubekreftede-kategorier).
   *
   * When set, and the stored agents.categories is a non-empty list that is not
   * yet corroborated (categoriesLackWebsiteCorroboration — the outreach gate's
   * own test), the page's keyword-extracted categories never REPLACE the
   * stored ones (that extraction is too noisy to be written as the truth):
   *   - every stored category is among the page's categories → the stored
   *     list stays exactly as it is and only a website_homepage provenance
   *     record for it is added (through canCorrectFactualField, so the curated
   *     lock still wins); reported as HCR_CATEGORIES_CORROBORATED in
   *     `changed[].fields`;
   *   - otherwise nothing is written for categories, reported in
   *     `skipped_unsubstantiated` with a reason starting with
   *     HCR_CATEGORIES_NOT_SUPPORTED. Refused outright (same reason prefix,
   *     the cause in brackets): a homepage — requested or final after a
   *     redirect — on a directory/social/aggregator host or on our own
   *     platform domain, unreadable field_provenance, website_ownership
   *     "unverified" (wrong-entity site), an about summary rejected as theme
   *     spam, and a stored category that maps to no platform category.
   * Stored values are compared lower-cased: a platform key against the page's
   * platform categories, a key that only maps to one (berries, bread) against
   * the page's own product keywords (the same lexicon key must be there); the
   * stored list itself is never rewritten. The provenance source_url is the
   * final URL after redirects.
   * Empty/malformed or already corroborated stored categories: unchanged
   * behaviour. Every other field and guard is unchanged.
   */
  categoriesCorroborateOnly?: boolean;
  /**
   * NEVER set by the route or the morning send (unset = byte-identical
   * behaviour). Set only by the nightly RFB enrichment job (R6) through
   * refreshRfbCandidateHomepage, for a row whose stored products are only
   * platform category names (productsAreGenericCategoryNames — the outreach
   * gate's generic_products_only) — dev-request 2026-10-15-rfb-generiske-
   * produktnavn-ekte-navn-fra-nettsted.
   *
   * When set and the stored products (read after the fetch) are generic, the
   * page text the model sees (the first GARDSSALG_PRODUCTS_SOURCE_CHAR_CAP
   * characters of the visible text) is handed to this extractor ONCE — never
   * in a dry run, never with less than HCR_PRODUCT_NAMES_MIN_REMAINING_MS left
   * before deadlineAt, and never on a page the categoriesCorroborateOnly
   * rules refuse (our own domain, a directory/social/aggregator or hijacked
   * host — requested or final URL —, website_ownership unverified or
   * unreadable field_provenance, an about summary rejected as theme spam) or
   * when `products` is curated-locked. Only names found VERBATIM on that text
   * (hcrProductNamesOnPage: same lowercase + stripNorwegianAccents fold, whole
   * words) are kept, written as the PAGE spells them, at most
   * HCR_PRODUCT_NAMES_MAX; addresses, sentences and over-long strings are
   * rejected even when on the page; an empty result (the model's own "no
   * products" included — products_not_supported_by_homepage, not a failure)
   * or one that is itself only category names writes nothing. The rest replaces the
   * stored products through canCorrectFactualField (stored and new value
   * passed: ok_existing_generic_category_names; the curated lock wins) with a
   * website_homepage provenance record whose source_url is the final page
   * URL; reported as `products` in changed[].fields. Nothing written →
   * skipped_unsubstantiated reason starting with HCR_PRODUCTS_NOT_SUPPORTED
   * (or HCR_PRODUCTS_EXTRACTION_FAILED / HCR_PRODUCTS_EXTRACTION_SKIPPED).
   * The extractor call is awaited: when it returns after deadlineAt the
   * agent writes nothing at all (refresh_deadline_exceeded), as for a late
   * fetch.
   */
  extractProductNames?: HcrProductNamesExtractor;
  /**
   * NEVER set by the route or the morning send (unset = byte-identical
   * behaviour). Set only by the nightly RFB enrichment job's content step
   * (A2A dev-request 2026-11-30-rfb-gammelt-lager-om-oss-og-telefon-
   * repareres, spec point 4 / AK2) through refreshRfbCandidateHomepage:
   * agent_id → value_hash (rfb-stock-about-repair.ts stockValueHash) of the
   * stored about the RFB stock count's spot-check judged a MISMATCH with the
   * producer's site. For that agent, and only while its stored about still
   * hashes to that value (checked before the judges and again in the
   * synchronous write stretch), canCorrectFactualField gets
   * storedAboutSpotCheckMismatch for the `about` field — a homepage-sourced
   * stored text may then be replaced. Every other guard runs unchanged:
   * the deterministic candidate guards, the quality / facts / "better than
   * stored" judges, the curated lock, the owner-attested (Tier-S) value,
   * website ownership, and the caller's write-pause. `description` keeps
   * today's rules.
   */
  aboutMismatchRepair?: ReadonlyMap<string, string>;
  /**
   * With aboutMismatchRepair only (the nightly content step, AK2): agents the
   * step took ONLY for the about repair (not eligible for the step on their
   * own merits). For them the refresh writes `about` and nothing else — no
   * description, products, categories or categories provenance (spec
   * non-goal: descriptions are not touched). Unset = every field as today.
   */
  aboutMismatchRepairOnly?: ReadonlySet<string>;
  /**
   * NEVER set by any route (no request field maps to it) or the morning send.
   * Set only by refreshRfbCandidateHomepage (services/rfb-marketing-daily.ts)
   * after decideRfbAboutRepairPauseException (services/rfb-write-pause-
   * repair-exception.ts) granted the nightly content step's one exception to
   * a LIVE RFB write pause (B5, dev-request "stikkprøven leser kildesiden og
   * pause på ferske skrivinger"). For that agent only:
   *   - every candidate but `about` is dropped (no description, products,
   *     categories or categories provenance);
   *   - the `about` candidate is written only when the judges approved it,
   *     canCorrectFactualField allows it (curated / owner locks unchanged),
   *     and — read in the synchronous write stretch — the repair-queue row is
   *     still unrepaired with this value_hash and the stored about still
   *     hashes to it;
   *   - the write's transaction also inserts the enrichment_write_pause_
   *     exceptions row (agent, field, run) — no row, no write;
   *   - no fetch-strike / parking / rotation bookkeeping is written.
   * Requires aboutMismatchRepair with the same hash; otherwise nothing is
   * written for the agent.
   */
  writePauseAboutRepairException?: {
    agentId: string;
    storedValueHash: string;
    runId: string | null;
    pauseReason: string | null;
  };
  /**
   * The about judges (dev-request 2026-10-28-rfb-uttrekk-adresse-og-
   * hjemmeside-forverring, skive B). Unset = the real LLM judges
   * (HCR_DEFAULT_ABOUT_JUDGES), or the test override.
   */
  aboutJudges?: HcrAboutJudges;
  /**
   * NEVER set by the route, the morning send or R6's content_refresh (unset =
   * byte-identical behaviour). Set only by the owner auto-updates refresh
   * (services/rfb-owner-refresh.ts, dev-request 2026-11-01-rfb-hold-
   * profilen-oppdatert), and ONLY together with dryRun (set without it, the
   * call throws before anything is fetched or written): the extractors,
   * guards, judges and write gate run as always, but
   *   - a candidate whose field is not in this list is dropped before the
   *     about judges and the gate (no judge call for a field the owner's
   *     choice does not want), and `description` only goes with `about`
   *     (they share one judged value);
   *   - every write the gate approves is returned in `planned_writes` (with
   *     its value and website_homepage provenance record) instead of being
   *     written — the caller writes it through the owner lock itself.
   * Provenance-only candidates (categories corroboration) are not returned.
   */
  planOnlyFields?: readonly string[];
}

/** A write the gate approved in a planOnlyFields dry run (returned, never written here). */
export interface HcrPlannedWrite {
  agent_id: string;
  /** about | description | categories (products never: no product-name call in a dry run). */
  field: string;
  table: "agent_knowledge" | "agents";
  /** What the column would hold (categories: the JSON array text). */
  column_value: unknown;
  /** The provenance record the refresh would have merged for this field. */
  provenance: { source_type: string; value: string; fetched_at: string; source_url: string };
}

/** What a product-name extractor made of a page (R6: the gårdssalg LLM helper). */
export type HcrProductNamesExtraction =
  | { outcome: "names"; names: readonly unknown[] }
  | { outcome: "none"; detail?: string }
  | { outcome: "failed"; detail?: string };
/** Page text → product names; at most one model call. Never expected to throw (a throw counts as failed). */
export type HcrProductNamesExtractor = (pageText: string, io: { signal?: AbortSignal }) => Promise<HcrProductNamesExtraction>;

/** `skipped_unsubstantiated` reason prefix: no usable product names on the homepage (nothing written). */
export const HCR_PRODUCTS_NOT_SUPPORTED = "products_not_supported_by_homepage";
/** `skipped_unsubstantiated` reason prefix: the extractor failed (API/network/unparseable) — nothing written. */
export const HCR_PRODUCTS_EXTRACTION_FAILED = "products_extraction_failed";
/** `skipped_unsubstantiated` reason prefix: the extractor was not called (dry run / too close to the deadline). */
export const HCR_PRODUCTS_EXTRACTION_SKIPPED = "products_extraction_skipped";
/** At most this many product names are written. */
export const HCR_PRODUCT_NAMES_MAX = 20;
/** The extractor is not started with less time than this left before deadlineAt. */
export const HCR_PRODUCT_NAMES_MIN_REMAINING_MS = 5_000;

/** A product name longer than this is not a name (the gårdssalg helper's own item cap). */
export const HCR_PRODUCT_NAME_MAX_CHARS = 60;
/** A product name with more words than this is a sentence, not a name. */
export const HCR_PRODUCT_NAME_MAX_WORDS = 6;

/** Lowercase + stripNorwegianAccents + collapsed whitespace — search-enrich's own matching fold. */
function hcrFoldText(s: string): string {
  return stripNorwegianAccents(s.toLowerCase()).replace(/\s+/g, " ").trim();
}

/**
 * A candidate that is not a product name even when it is on the page: an
 * e-mail or web address ("@", "://", "www."), a sentence (more than
 * HCR_PRODUCT_NAME_MAX_WORDS words, or ending in sentence punctuation) or
 * longer than HCR_PRODUCT_NAME_MAX_CHARS. `name` is whitespace-collapsed.
 */
function hcrNotProductShaped(name: string): boolean {
  return (
    name.length > HCR_PRODUCT_NAME_MAX_CHARS ||
    /@|:\/\/|www\./i.test(name) ||
    // a bare host name ("hagvoll.no") or a phone number / long digit run
    // ("Tlf: 99887766", "998 87 766") is contact data, never a product name
    /[a-z0-9]\.[a-z]{2,}\b/i.test(name) ||
    /\d(?:[\s.-]?\d){6,}/.test(name) ||
    name.split(" ").length > HCR_PRODUCT_NAME_MAX_WORDS ||
    /[.!?:;…]$/.test(name)
  );
}

/**
 * hcrFoldText's fold of `text` (without the trim), plus for every folded
 * UTF-16 unit the [start, end) range of the original characters it came
 * from, so a match in the folded text maps back to the page's own spelling.
 */
function hcrFoldWithMap(text: string): { folded: string; start: number[]; end: number[] } {
  let folded = "";
  const start: number[] = [];
  const end: number[] = [];
  let i = 0;
  for (const ch of text) {
    const j = i + ch.length;
    if (/\s/.test(ch)) {
      if (folded.endsWith(" ")) end[end.length - 1] = j;
      else {
        folded += " ";
        start.push(i);
        end.push(j);
      }
    } else {
      const f = stripNorwegianAccents(ch.toLowerCase());
      if (f === "" && end.length > 0) end[end.length - 1] = j; // a combining mark joins its base letter
      for (let k = 0; k < f.length; k++) {
        start.push(i);
        end.push(j);
      }
      folded += f;
    }
    i = j;
  }
  return { folded, start, end };
}

/**
 * The extractor's names that appear VERBATIM in `pageText` (both folded the
 * same way, matched as whole words), deduped on the folded form, in the
 * extractor's order, capped at `max` — each written as the PAGE spells it
 * («Smør», not the model's "Smor"): the occurrence identical to the model's
 * string if there is one, else the first that is not all upper case (a
 * heading), else the first. `dropped`: names not on the page. `rejected`:
 * names that are not product-shaped (hcrNotProductShaped — never echoed in a
 * reason, they may be addresses). Non-strings, blanks and one-letter names
 * are ignored. PURE.
 */
export function hcrProductNamesOnPage(
  names: readonly unknown[],
  pageText: string,
  max: number = HCR_PRODUCT_NAMES_MAX,
): { kept: string[]; dropped: string[]; rejected: string[] } {
  const page = hcrFoldWithMap(pageText);
  const kept: string[] = [];
  const dropped: string[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    if (typeof raw !== "string") continue;
    const name = raw.replace(/\s+/g, " ").trim();
    const folded = hcrFoldText(name);
    if (folded.length < 2 || seen.has(folded)) continue;
    if (hcrNotProductShaped(name)) {
      rejected.push(name);
      continue;
    }
    const esc = folded.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const onPage = Array.from(page.folded.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "gu")), (m) =>
      pageText
        .slice(page.start[m.index!]!, page.end[m.index! + m[0].length - 1]!)
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (onPage.length === 0) {
      dropped.push(name);
      continue;
    }
    seen.add(folded);
    const allCaps = (x: string) => x === x.toLocaleUpperCase("nb-NO") && x !== x.toLocaleLowerCase("nb-NO");
    const asOnPage = onPage.find((x) => x === name) ?? onPage.find((x) => !allCaps(x)) ?? onPage[0]!;
    if (kept.length < max) kept.push(asOnPage);
  }
  return { kept, dropped, rejected };
}

/** Platform category key per CATEGORY_LABEL_NO label, lower-cased ("bakervarer" → "bakery"). */
const HCR_CATEGORY_KEY_BY_LABEL: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(CATEGORY_LABEL_NO).map(([k, label]) => [label.toLowerCase(), k]),
);

/**
 * products[] entries ({name, category, seasonal}) for real names replacing a
 * generic list: a name's own category keyword when it has one (extractProduct-
 * Mentions on the name), else the single category the generic list stood for
 * ("Meieri" → dairy), else "other". PURE.
 */
function hcrProductInfosFor(names: readonly string[], storedProductsJson: string | null | undefined): Array<{ name: string; category: string; seasonal: boolean }> {
  const storedCats = new Set<string>();
  try {
    const parsed = JSON.parse(storedProductsJson ?? "[]");
    if (Array.isArray(parsed)) {
      for (const p of parsed) {
        const name = typeof p === "string" ? p : p && typeof p.name === "string" ? p.name : "";
        const rawCat = p && typeof p === "object" && typeof p.category === "string" ? p.category.trim().toLowerCase() : "";
        const own = PLATFORM_CATEGORIES.includes(rawCat) ? rawCat : mapToPlatformCategories([rawCat])[0];
        const cat = own ?? HCR_CATEGORY_KEY_BY_LABEL[name.trim().toLowerCase()];
        if (cat && cat !== "other") storedCats.add(cat);
      }
    }
  } catch {
    /* fallback below */
  }
  const fallback = storedCats.size === 1 ? Array.from(storedCats)[0]! : "other";
  return names.map((name) => ({
    name,
    category: mapToPlatformCategories(extractProductMentions(name))[0] ?? fallback,
    seasonal: false,
  }));
}

/** `changed[].fields` token: stored categories corroborated (provenance only, column untouched). */
export const HCR_CATEGORIES_CORROBORATED = "categories_corroborated";
/** `skipped_unsubstantiated` reason prefix: a stored category the homepage does not support. */
export const HCR_CATEGORIES_NOT_SUPPORTED = "categories_not_supported_by_homepage";

/**
 * categoriesCorroborateOnly: why field_provenance rules out corroboration —
 * website_ownership "unverified" (wrong-entity site), or a column that cannot
 * be read (fail closed: a provenance write would otherwise replace the junk
 * wholesale). Absent column (no knowledge row yet) → null.
 */
function hcrProvenanceCorroborationRefusal(fieldProvenanceJson: string | null | undefined): string | null {
  if (fieldProvenanceJson === null || fieldProvenanceJson === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fieldProvenanceJson);
  } catch {
    return "unreadable field_provenance";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unreadable field_provenance";
  const wo = (parsed as Record<string, unknown>).website_ownership;
  return !!wo && typeof wo === "object" && (wo as Record<string, unknown>).status === "unverified"
    ? "website ownership unverified"
    : null;
}

/**
 * categoriesCorroborateOnly: why a homepage URL may never corroborate
 * anything — our own platform domain (isOwnPlatformHomepage, the pool view's
 * rule), or a directory/social/aggregator host: the cross-source list
 * (isDirectoryOrAggregatorHost) plus the website-discovery exclusion R6 uses
 * (rfbWebsiteHostExclusionReason: social, directory and known-hijacked hosts).
 * An unparseable host fails closed.
 */
function hcrCorroborationHostRefusal(url: string): string | null {
  if (isOwnPlatformHomepage({ website: url })) return "own platform domain";
  const host = hostFromUrlLike(url);
  if (!host) return "unparseable host";
  if (isDirectoryOrAggregatorHost(host)) return "directory/social host";
  // Lazy: admin-rfb-website-discovery imports this module (mergeFieldProvenance),
  // so a top-level import would be circular. Same idiom as productsAreGenericCategoryNames.
  const wd = require("./admin-rfb-website-discovery") as typeof import("./admin-rfb-website-discovery");
  const why = wd.rfbWebsiteHostExclusionReason(host);
  if (why === "known_hijacked_domain") return "known hijacked host";
  if (why) return "directory/social host";
  return null;
}

/**
 * A stored category value as the platform key it stands for, lower-cased: a
 * platform key stays itself ("other" excepted — the extraction never infers
 * it); otherwise the extraction's own product-key mapping (berries → fruit,
 * bread → bakery). null = maps to nothing the page could ever show. Used to
 * find unmappable values; the page comparison itself is
 * hcrStoredCategoryOnPage.
 */
function hcrStoredCategoryPlatformKey(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const k = v.trim().toLowerCase();
  if (!k || k === "other") return null;
  if (PLATFORM_CATEGORIES.includes(k)) return k;
  const mapped = mapToPlatformCategories([k]);
  return mapped.length === 1 ? mapped[0]! : null;
}

/**
 * Does the page show this stored category? A platform key (fruit, meat, …)
 * compares against the page's platform categories. A key that only maps to
 * one (berries, bread) needs that SAME lexicon key among the page's product
 * mentions: "epler" puts fruit on the page but says nothing about berries.
 */
function hcrStoredCategoryOnPage(
  v: unknown,
  pagePlatformCategories: ReadonlySet<string>,
  pageProductKeys: readonly string[],
): boolean {
  const key = hcrStoredCategoryPlatformKey(v);
  if (key === null) return false;
  const raw = String(v).trim().toLowerCase();
  return raw === key ? pagePlatformCategories.has(key) : pageProductKeys.includes(raw);
}

/**
 * The stored agents.categories as a list when it is a non-empty JSON array
 * (the same "has a value" test categoriesLackWebsiteCorroboration uses);
 * null for empty, absent or malformed. Elements are returned as stored.
 */
function hcrStoredCategoryList(categoriesJson: string | null | undefined): unknown[] | null {
  if (!categoriesJson) return null;
  try {
    const parsed = JSON.parse(categoriesJson);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Error text for an agent whose fetch outlived HomepageContentRefreshOptions.deadlineAt. */
export const HCR_DEADLINE_EXCEEDED = "refresh_deadline_exceeded";
/**
 * Error-text prefix for an agent whose homepage itself reads as gambling/theme
 * spam (a hijacked or lapsed producer domain): nothing is written. The
 * platform-side RFB send holds such a candidate instead of e-mailing it.
 */
export const HCR_THEME_SPAM_PAGE_ERROR = "theme_spam_page";
/** skipped_unsubstantiated reason: an about/description candidate written in the first person (V30), nothing written. */
export const HCR_ABOUT_FIRST_PERSON = ABOUT_FIRST_PERSON;
/**
 * skipped_unsubstantiated reason: an about/description candidate that names a private
 * person (dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn), nothing written.
 */
export const HCR_ABOUT_NAMES_PERSON = ABOUT_NAMES_PERSON;
/**
 * skipped_unsubstantiated reason: the stored about is an admin content-correction
 * (dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, slice 2) and
 * the candidate differs from it — neither about nor description is written.
 */
export const HCR_ABOUT_ADMIN_CORRECTED = ADMIN_CORRECTED;
/** skipped_unsubstantiated reason for an about/description candidate that reads as gambling/theme spam. */
export const HCR_THEME_SPAM_CANDIDATE_REASON =
  "about/description candidate looks like gambling/theme spam (hijacked or lapsed domain)";

/**
 * Auto-select for POST /admin/homepage-content-refresh (extracted unchanged
 * from the route handler; see the long comment there for the parking
 * rationale). Producers (non-umbrella) WITH a website AND existing
 * about/products, whose content provenance does not yet carry a
 * website_homepage source.
 *
 * dev-request 2026-10-10-rfb-homepage-refresh-kategorinavn-som-produkter:
 * ALSO selects rows that DO carry a homepage source somewhere (typically
 * `about`) but whose `categories` has no homepage/owner corroboration
 * (categoriesLackWebsiteCorroboration — the outreach gate's own test) or whose
 * (categories only: the refresh writes categories, never products, so a
 * category-name-only products list with corroborated categories is not
 * selectable). Those rows were never picked before, so categories_not_corroborated
 * stood forever. (Since dev-request 2026-10-15-homepage-refresh-autoutvalg-
 * erstatter-ikke-ubekreftede-kategorier the route refreshes these targets
 * with categoriesCorroborateOnly: a non-empty stored list is corroborated or
 * left alone, never replaced.) The extension group is ordered by
 * homepage_content_checked_at (NULL first, stamped on every apply attempt),
 * then updated_at, so a row the refresh cannot fix moves to the back. At least half of `limit` is reserved
 * for this group when it has that many rows, so a long first group cannot
 * starve it. Parking (homepage_unreachable_since) and the limit apply to both.
 */
export function selectHomepageContentRefreshAutoTargets(
  db: ReturnType<typeof getDb>,
  limit: number,
): HcrTargetRow[] {
  const parkingDisabled = process.env.HOMEPAGE_PARKING_DISABLED === "true";
  const parkingExclusion = parkingDisabled
    ? ""
    : `AND (k.homepage_unreachable_since IS NULL OR k.homepage_unreachable_since <= datetime('now','-30 days'))`;
  const baseFrom = `FROM agents a
             JOIN agent_knowledge k ON k.agent_id = a.id
            WHERE a.umbrella_type IS NULL
              AND (
                    (k.website IS NOT NULL AND TRIM(k.website) != '')
                 OR (a.url IS NOT NULL AND TRIM(a.url) != '')
                  )
              AND (
                    (k.about IS NOT NULL AND TRIM(k.about) != '')
                 OR (k.products IS NOT NULL AND TRIM(k.products) != '' AND TRIM(k.products) != '[]')
                  )`;
  const hasUrl = (r: HcrTargetRow) => !!r.homepage_url && r.homepage_url.trim().length > 0;
  const urlCol = `COALESCE(NULLIF(TRIM(k.website), ''), NULLIF(TRIM(a.url), '')) AS homepage_url`;

  const fresh = (
    db
      .prepare(
        `SELECT a.id AS agent_id, a.name AS name, ${urlCol}
             ${baseFrom}
              AND (
                    k.field_provenance IS NULL
                 OR k.field_provenance = '{}'
                 OR k.field_provenance NOT LIKE '%"website_homepage"%'
                  )
              ${parkingExclusion}
            ORDER BY k.updated_at ASC
            LIMIT ?`,
      )
      .all(limit) as HcrTargetRow[]
  ).filter(hasUrl);

  // Extension group: homepage-sourced somewhere, but categories uncorroborated
  // or products only category names. The exact tests are JS (shared with the
  // gate), so scan in updated_at order and stop once `limit` rows qualify.
  const ext: HcrTargetRow[] = [];
  const extRows = db
    .prepare(
      `SELECT a.id AS agent_id, a.name AS name, ${urlCol},
              a.categories AS categories, k.products AS products, k.field_provenance AS field_provenance
             ${baseFrom}
              AND k.field_provenance LIKE '%"website_homepage"%'
              ${parkingExclusion}
            ORDER BY (k.homepage_content_checked_at IS NOT NULL), k.homepage_content_checked_at ASC, k.updated_at ASC
            LIMIT ?`,
    )
    .all(HCR_AUTO_EXT_SCAN_LIMIT) as Array<
    HcrTargetRow & { categories: string | null; products: string | null; field_provenance: string | null }
  >;
  for (const r of extRows) {
    if (ext.length >= limit) break;
    if (!hasUrl(r)) continue;
    // Only what the refresh can actually fix: it writes `categories`, never
    // products. Category-name-only products with corroborated categories are
    // not selectable (the refresh could not change them, so they would sit at
    // the front forever); they are fixed via canCorrectFactualField when a
    // real product list arrives from another writer.
    if (categoriesLackWebsiteCorroboration(r.categories, r.field_provenance)) {
      ext.push({ agent_id: r.agent_id, name: r.name, homepage_url: r.homepage_url });
    }
  }

  const takeExt = Math.min(ext.length, Math.max(limit - fresh.length, Math.floor(limit / 2)));
  return [...fresh.slice(0, limit - takeExt), ...ext.slice(0, takeExt)];
}

/** Max homepage-sourced rows scanned per auto-select for the extension group. */
const HCR_AUTO_EXT_SCAN_LIMIT = 2000;

/**
 * The per-agent body of POST /admin/homepage-content-refresh, extracted
 * verbatim (same dev-request/owner decision as
 * selectHomepageContentRefreshTargetsByIds above) so the platform-side daily
 * RFB send refreshes the producers it is about to e-mail through the SAME
 * code the routine's step 2 called over HTTP — same SSRF-guarded fetchPage,
 * same extractors, same canCorrectFactualField gate (curated/owner locks),
 * same theme-spam/code-artifact/substantiation rejections, same parking
 * bookkeeping, same contact-field exclusion. The route answers
 * `{ dry_run, ...result }` with it, unchanged (pinned by
 * homepage-content-refresh-extraction-parity.test.ts).
 *
 * NOT in here, on purpose: the enrichment write-pause gate. The route keeps
 * it (a paused apply call is a 423 before any fetch), and a non-route caller
 * must check enrichmentWritePauseBlockForAgents() itself before calling this
 * with dryRun false — exactly as the route does.
 */
export async function refreshHomepageContent(
  db: ReturnType<typeof getDb>,
  targets: readonly HcrTargetRow[],
  opts: HomepageContentRefreshOptions,
): Promise<HomepageContentRefreshResult> {
  const dryRun = opts.dryRun;
  // planOnlyFields hands the writes back to a caller that writes them itself:
  // never a silent apply run with it.
  if (opts.planOnlyFields && !dryRun) {
    throw new Error("refreshHomepageContent: planOnlyFields is only allowed in a dry run");
  }
  const fetchIo: HcrFetchIo | undefined =
    opts.deadlineAt !== undefined || opts.fetchImpl ? { deadlineAt: opts.deadlineAt, fetchImpl: opts.fetchImpl } : undefined;
  // dev-request 2026-10-27-rfb-berikelse-om-oss-sider-til-beskrivelse: the
  // env flag, or a DRY run's explicit preview — never a preview that writes.
  const aboutPageMode = resolveAboutPageMode({ dryRun, previewRequested: opts.aboutPagePreview === true });
  const aboutCandidates: HcrAboutCandidateReport[] = [];
  // About-page run only: reasons that concern the about-page text alone (the
  // Økologi S3b refusal of it, a judge rejection the homepage fallback
  // followed). Moved into skipped_unsubstantiated after the agent is done
  // ONLY when no about/description was written for it — the morning send
  // takes an agent's first skipped_unsubstantiated reason as `rejected`.
  const deferredAboutReasons = new Map<string, string[]>();
  const deferAboutReason = (agentId: string, reason: string): void => {
    const list = deferredAboutReasons.get(agentId) ?? [];
    list.push(reason);
    deferredAboutReasons.set(agentId, list);
  };
  const flushDeferredAboutReasons = (agentId: string): void => {
    const list = deferredAboutReasons.get(agentId);
    if (!list) return;
    deferredAboutReasons.delete(agentId);
    const aboutWritten = changed.some(
      (c) => c.agent_id === agentId && (c.fields.includes("about") || c.fields.includes("description")),
    );
    if (!aboutWritten) for (const reason of list) skippedUnsubstantiated.push({ agent_id: agentId, reason });
  };
  // ── Per-agent processing (moved verbatim from the route handler) ────────
  const nowIso = new Date().toISOString();
  let scanned = 0;
  const byField: Record<string, number> = { about: 0, products: 0, categories: 0, description: 0 };
  const changed: Array<{ agent_id: string; fields: string[] }> = [];
  const skippedCurated: Array<{ agent_id: string; fields: string[] }> = [];
  const errors: Array<{ agent_id: string; error: string }> = [];
  // dev-request 2026-08-22-rfbweb-about-guard: about/description candidates
  // dropped because summarizeAbout()'s output could not be substantiated
  // against the fetched page's own text — see the write-set loop below.
  const skippedUnsubstantiated: Array<{ agent_id: string; reason: string }> = [];
  // dev-request 2026-10-28-rfb-uttrekk-adresse-og-hjemmeside-forverring (skive B).
  const aboutReviews: Array<{ agent_id: string; about_review: HcrAboutReview }> = [];
  const aboutTally = { rejected: 0, not_supported: 0, not_better: 0, unavailable: 0 };
  const aboutJudges = opts.aboutJudges ?? hcrAboutJudgesOverride() ?? HCR_DEFAULT_ABOUT_JUDGES;
  const aboutJudgeTimeoutMs = aboutJudges.timeoutMs ?? HCR_ABOUT_JUDGE_TIMEOUT_MS;
  // planOnlyFields (owner auto-updates refresh only, dry runs only — checked
  // above): see HomepageContentRefreshOptions. null = every caller today, unchanged.
  const planFields = opts.planOnlyFields ? new Set(opts.planOnlyFields) : null;
  const plannedWrites: HcrPlannedWrite[] = [];
  // AK2 (aboutMismatchRepair, nightly content step only): the stored about is
  // still the exact text the stock count judged a mismatch. Unset = false.
  const aboutMismatchRepairApplies = (agentId: string, storedAbout: string | null | undefined): boolean => {
    const hash = opts.aboutMismatchRepair?.get(agentId);
    return !!hash && typeof storedAbout === "string" && storedAbout.trim() !== "" && stockValueHash(storedAbout) === hash;
  };
  // B5: the one exception to a live RFB write pause (see the option's doc).
  const pauseException = opts.writePauseAboutRepairException ?? null;
  const writesUnderPauseException = (agentId: string): boolean => pauseException !== null && pauseException.agentId === agentId;
  const pauseExceptionWrites: Array<{ agent_id: string; field: string }> = [];
  // Fetch-strike / parking / rotation bookkeeping: apply runs only, and never
  // for a write that passes the pause as the exception (only `about` may).
  const writesBookkeeping = (agentId: string): boolean => !dryRun && !writesUnderPauseException(agentId);

  // Bounded concurrency for the network fetches (mirrors homepage-provenance-batch).
  const HCR_CONCURRENCY = 3;

  // dev-request 2026-07-29-blacklist-backfill-og-berikelsestriage, slice 3:
  // this route previously never touched homepage_fetch_attempts /
  // homepage_unreachable_since at all — a fetch failure here left no trace,
  // so the SAME dead domain kept being re-selected forever (see the
  // auto-select comment above for the measured evidence). Strike/park logic
  // mirrors marketplace.ts's recordHomepageFetchFailure (3-strikes/30-day,
  // re-stamped on an expired-then-failed-again retry), EXCEPT this route
  // uses the already-classified `persistence` from services/fetch-page.ts
  // (which marketplace.ts's own pre-fetchPage-era code does not) to decide
  // whether a failure should strike at all: per fetch-page.ts's own
  // documented contract, `transient` failures (timeout/5xx/429/conn_reset/
  // conn_refused/tls_error — a cert or port blip routinely self-heals)
  // MUST NOT count a strike, only `permanent` (dns_not_found/404/410) and
  // `blocked` (401/403/empty_body — retrying is pointless, same answer
  // every time) do. This is a deliberate, already-established platform
  // decision (not invented here): "mis-parking a real producer for 30 days
  // costs us far more than one wasted re-fetch." Concretely, of the six
  // recurring dead domains in the measured reports, only hjortehagen.no
  // (http_401 -> blocked) and sorligard.no (dns_not_found -> permanent)
  // will actually park under this rule; rekoringen.no/trondheimkooperativ.no/
  // sikje.no/fiskesalg.no are all `transient`-classified and will keep being
  // retried indefinitely BY DESIGN. Bookkeeping itself is gated on !dryRun,
  // same as every other write in this route — a preview call must never
  // mutate state, which keeps behavior unchanged for the write-paused rfb
  // read-only-mode runs (they only ever call this route without apply=1).
  const HCR_PARK_AFTER_ATTEMPTS = 3;
  const HCR_PARK_BACKOFF_MS = 30 * 86_400_000;
  const parkedNow: string[] = [];

  function recordHcrFetchFailure(agentId: string, persistence: FetchPersistence): void {
    if (persistence === "transient") return; // never strike on a momentary blip
    db.prepare(
      "UPDATE agent_knowledge SET homepage_fetch_attempts = homepage_fetch_attempts + 1 WHERE agent_id = ?",
    ).run(agentId);
    const row = db
      .prepare(
        "SELECT homepage_fetch_attempts, homepage_unreachable_since FROM agent_knowledge WHERE agent_id = ?",
      )
      .get(agentId) as
      | { homepage_fetch_attempts: number; homepage_unreachable_since: string | null }
      | undefined;
    if (row && row.homepage_fetch_attempts >= HCR_PARK_AFTER_ATTEMPTS) {
      const since = row.homepage_unreachable_since;
      const expired = since !== null && Date.parse(since) <= Date.now() - HCR_PARK_BACKOFF_MS;
      if (!since || expired) {
        db.prepare(
          "UPDATE agent_knowledge SET homepage_unreachable_since = ? WHERE agent_id = ?",
        ).run(new Date().toISOString(), agentId);
        parkedNow.push(agentId);
      }
    }
  }

  function recordHcrFetchSuccess(agentId: string): void {
    db.prepare(
      "UPDATE agent_knowledge SET homepage_fetch_attempts = 0, homepage_unreachable_since = NULL WHERE agent_id = ?",
    ).run(agentId);
  }

  // Every ATTEMPT in an apply run stamps homepage_content_checked_at (the
  // auto-select's rotation key) — whatever the outcome: nothing written,
  // fetch failure, theme-spam page, exception. Never updated_at. Not stamped
  // after a caller deadline (that path must write nothing at all).
  async function processOne(t: HcrTargetRow): Promise<void> {
    try {
      await processOneInner(t);
    } finally {
      flushDeferredAboutReasons(t.agent_id);
      if (writesBookkeeping(t.agent_id)) {
        const deadlineHit = errors.some(
          (e) => e.agent_id === t.agent_id && e.error.startsWith(HCR_DEADLINE_EXCEEDED),
        );
        if (!deadlineHit) {
          try {
            db.prepare("UPDATE agent_knowledge SET homepage_content_checked_at = ? WHERE agent_id = ?").run(
              new Date().toISOString(),
              t.agent_id,
            );
          } catch {
            /* rotation bookkeeping only */
          }
        }
      }
    }
  }

  async function processOneInner(t: HcrTargetRow): Promise<void> {
    const agentId = t.agent_id;
    if (!t.homepage_url) {
      errors.push({ agent_id: agentId, error: "no_homepage_url" });
      return;
    }

    // Fetch homepage content server-side.
    let fetched: HcrFetchOutcome;
    try {
      fetched = aboutPageMode
        ? await hcrFetchHomepageContent(t.homepage_url, fetchIo, { aboutPage: true })
        : await hcrFetchHomepageContent(t.homepage_url, fetchIo);
    } catch (e: any) {
      // Genuinely unexpected exception (not a classified fetch failure —
      // hcrFetchHomepageContent already catches its own network/parse
      // errors and returns them as `{ok:false, reason, persistence}`
      // instead of throwing). No persistence classification is available
      // here, so this does NOT touch the parking counters — an unexpected
      // code fault says nothing about whether the homepage itself is
      // reachable, and striking on it could wrongly park a live site.
      errors.push({ agent_id: agentId, error: e?.message ?? String(e) });
      return;
    }
    // Caller-set deadline: a fetch that came back
    // after it — or was cut short by it — writes NOTHING, not even the
    // parking bookkeeping. Everything below this line up to the write
    // transaction is synchronous, so a caller that stopped waiting at the
    // deadline can never see a write land after it moved on.
    // Same slack as hcrFetchPage: timers may land a hair before the nominal
    // deadline, and a fetch cut off by the deadline must never be reported as
    // an ordinary timeout.
    if (opts.deadlineAt !== undefined && Date.now() >= opts.deadlineAt - HCR_DEADLINE_SLACK_MS) {
      errors.push({ agent_id: agentId, error: `${HCR_DEADLINE_EXCEEDED} for ${t.homepage_url}` });
      return;
    }
    if (!fetched.ok) {
      // Report the CLASSIFIED reason, not a bare "fetch_failed" (dev-request
      // 2026-07-27-fetch-infrastruktur-diagnose, P0-1). `persistence` tells a
      // reader whether this URL is genuinely dead ("permanent") or merely
      // uncooperative right now ("transient") — the distinction that decides
      // whether parking the producer would be correct or would strand a live
      // one for 30 days.
      if (writesBookkeeping(agentId)) recordHcrFetchFailure(agentId, fetched.persistence);
      errors.push({
        agent_id: agentId,
        error: `fetch_failed:${fetched.reason} (${fetched.persistence}) for ${t.homepage_url}`,
      });
      return;
    }
    if (writesBookkeeping(agentId)) recordHcrFetchSuccess(agentId);
    const { primaryHtml, combinedHtml, fetchUrl, finalUrl, pages: fetchedPages } = fetched;
    // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-
    // beskrivelser: THIS loop is the path that wrote the live casino copy
    // (provenance last_verified 2026-09-11..16 on all four hijacked
    // profiles) — the stored website still answers 200, so the fetch
    // "succeeds", and summarizeAbout() dutifully extracts the casino site's
    // meta description. A hijacked/lapsed domain is not a source: skip the
    // agent entirely, write nothing, and say so in the run output.
    if (pageLooksLikeThemeSpam(primaryHtml)) {
      console.log(
        `[homepage-content-refresh] ${agentId} SKIPPED — ${fetchUrl} looks like gambling/theme spam (hijacked or lapsed domain); nothing written`,
      );
      errors.push({ agent_id: agentId, error: `${HCR_THEME_SPAM_PAGE_ERROR} for ${fetchUrl}` });
      return;
    }

    // Run the PR-22 extractors on the fetched HTML.
    const contentText = extractVisibleText(combinedHtml);
    const businessTokens = extractBusinessTypeTokens(contentText);
    const productCats = extractProductMentions(contentText);
    const platformCategories = mapToPlatformCategories(productCats, businessTokens);
    const aboutSummary = summarizeAbout(primaryHtml);

    // Build candidate content fields.
    const candidates: HcrFieldWrite[] = [];
    // planOnlyFields: drop the candidates the caller does not want, before the
    // judges and the gate; `description` only goes with `about` (one judged value).
    const keepPlanFields = (): void => {
      if (!planFields) return;
      for (let i = candidates.length - 1; i >= 0; i--) {
        const f = candidates[i].field;
        if (!planFields.has(f) || (f === "description" && !planFields.has("about"))) candidates.splice(i, 1);
      }
    };

    // dev-request 2026-10-27-rfb-berikelse-om-oss-sider-til-beskrivelse (only
    // when aboutPageMode is set; null = this block does nothing): the
    // producer's own «Om oss»/«Om gården»/«Historie»/«About» page may supply
    // the about/description candidate instead of the homepage, through the
    // same guards (pickAboutPageCandidate: quality bar, substantiation
    // against the ABOUT page itself, code artifact, theme spam) and only
    // when it is clearly more substantial. Never from a directory/social/
    // own-platform/hijacked host or a site whose ownership is unverified
    // (wrong entity). Its provenance source_url is the about page. The write
    // gate below (curated lock, precedence) is unchanged.
    let aboutReport: HcrAboutCandidateReport | null = null;
    let aboutPageChosen: { url: string; text: string } | null = null;
    if (aboutPageMode) {
      const cur = db
        .prepare("SELECT about, field_provenance FROM agent_knowledge WHERE agent_id = ?")
        .get(agentId) as { about: string | null; field_provenance: string | null } | undefined;
      const refusal =
        hcrCorroborationHostRefusal(fetchUrl) ??
        hcrCorroborationHostRefusal(finalUrl) ??
        hcrProvenanceCorroborationRefusal(cur?.field_provenance);
      const pick = pickAboutPageCandidate({
        homepageCandidate: aboutSummary,
        aboutPages: fetched.aboutPages ?? [],
        producerName: t.name,
        refusal,
      });
      aboutPageChosen = pick.chosen;
      let aboutPageRefusal: string | null = pick.refused ?? null;
      // Økologi S3b (RFB_ORGANIC_CLAIM_GATE) applies to the about-page text
      // exactly as to the homepage summary below: an organic claim is never
      // written for a producer without a valid Debio status. The homepage
      // candidate is then judged as before (and gated the same way).
      if (
        aboutPageChosen &&
        organicClaimGateEnabled() &&
        hasUnverifiedOrganicClaim(aboutPageChosen.text, readDebioVerified(db, agentId))
      ) {
        // Reported in the about-page report; in skipped_unsubstantiated only
        // when no about/description is written for the agent in the end
        // (deferAboutReason) — the morning send reads the FIRST reason there
        // as its `rejected`, which must not name a text that was never used
        // while the homepage text is written.
        deferAboutReason(agentId, REFUSED_ORGANIC_CLAIM_UNVERIFIED);
        logOrganicClaimGate("homepage-content-refresh", REFUSED_ORGANIC_CLAIM_UNVERIFIED, agentId, "about-page about/description");
        aboutPageChosen = null;
        aboutPageRefusal = REFUSED_ORGANIC_CLAIM_UNVERIFIED;
      }
      // V30: a first-person about-page text is never written either, nor one
      // that names a private person; the homepage candidate is evaluated as
      // before (and guarded the same way).
      const aboutPageGuard = aboutPageChosen ? aboutTextGuard(aboutPageChosen.text, { producerName: t.name }) : null;
      if (aboutPageGuard && aboutPageGuard.ok === false) {
        const guardReason = aboutPageGuard.reason === ABOUT_NAMES_PERSON ? HCR_ABOUT_NAMES_PERSON : HCR_ABOUT_FIRST_PERSON;
        deferAboutReason(agentId, guardReason);
        console.log(
          `[homepage-content-refresh] ${agentId} about-page about/description candidate REJECTED — ${guardReason === HCR_ABOUT_NAMES_PERSON ? "names a person" : "first person"}`,
        );
        aboutPageChosen = null;
        aboutPageRefusal = guardReason;
      }
      aboutReport = {
        agent_id: agentId,
        homepage_url: fetchUrl,
        stored_about: cur?.about ?? null,
        homepage_candidate: { text: aboutSummary, source_url: fetchUrl },
        about_pages: pick.evaluated,
        about_page_refusal: aboutPageRefusal,
        chosen: "none",
        chosen_text: null,
        chosen_source_url: null,
        would_write_about: false,
        about_gate_reason: null,
        about_page_judge_rejected: null,
        subpages_fetched: fetched.subpageUrls ?? [],
      };
      aboutCandidates.push(aboutReport);
    }

    if (aboutPageChosen) {
      candidates.push({
        field: "about",
        value: aboutPageChosen.text,
        columnVal: aboutPageChosen.text,
        onAgents: false,
        sourceUrl: aboutPageChosen.url,
      });
      candidates.push({
        field: "description",
        value: aboutPageChosen.text,
        columnVal: aboutPageChosen.text,
        onAgents: true,
        sourceUrl: aboutPageChosen.url,
      });
    }

    // about / description from summarizeAbout — only if it clears the quality
    // bar AND is actually substantiated by the page we just fetched.
    //
    // dev-request 2026-08-22-rfbweb-about-guard (reference incident: the
    // "Li Lynghonning" agent showed a stale/mismatched about-text that did
    // not match its actual source page): meetsAboutQualityBar only judges
    // WHETHER aboutSummary reads as real, substantive prose (long enough,
    // not nav/boilerplate-shaped) — it has never checked that the text is
    // actually FROM this page. checkAboutCandidateSubstantiatedBySource is
    // that check: a deterministic (no LLM) verbatim-or-close-paraphrase
    // match against `primaryHtml` (raw, so `<meta ...content="...">`
    // og:description/meta-description candidates — two of summarizeAbout's
    // three extraction modes — still match even though their text never
    // appears in tag-stripped visible text) concatenated with `contentText`
    // (tag-stripped, so a prose candidate broken across inline tags still
    // reads as contiguous text). Fail-closed: any candidate this cannot
    // verify is dropped, exactly like summarizeAbout had returned nothing —
    // never written, never silently trusted.
    //
    // Evaluated into a verdict first and applied right away — except in an
    // about-page run whose about page was chosen: there the verdict is held
    // (homepageAboutFallback) and applied only if a judge below turns the
    // about-page text down, so none of its reasons is reported unless that
    // fallback is actually attempted.
    type HomepageAboutVerdict = { ok: true } | { ok: false; reason: string; log: () => void };
    const evaluateHomepageAbout = (): HomepageAboutVerdict | null => {
      if (!meetsAboutQualityBar(aboutSummary)) return null;
      const substantiation = checkAboutCandidateSubstantiatedBySource(
        aboutSummary,
        `${primaryHtml}\n${contentText}`,
      );
      if (substantiation.substantiated) {
        const homepageGuard = aboutTextGuard(aboutSummary, { producerName: t.name });
        // dev-request 2026-08-25-agent-knowledge-about-code-artifact-gap
        // (round-3 finding from #706 that was identified but never actually
        // fixed before that PR merged): both candidates below derive from
        // the SAME `aboutSummary` value, so one check gates both — a
        // code-artifact `aboutSummary` (e.g. scraped Squarespace bootstrap
        // JS, the real live Helios Trondheim defect) must produce NEITHER
        // the `about` nor the `description` candidate, same as if
        // summarizeAbout had returned nothing at all.
        if (looksLikeCodeArtifact(aboutSummary)) {
          return {
            ok: false,
            reason: "about/description candidate looks like a scraped code/script artifact",
            log: () =>
              console.log(
                `[homepage-content-refresh] ${agentId} about/description candidate REJECTED — looks like scraped code/script artifact (${fetchUrl})`,
              ),
          };
        } else if (looksLikeThemeSpam(aboutSummary)) {
          // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-
          // beskrivelser: belt-and-braces behind the page-level skip above —
          // a summary that reads like gambling copy never becomes a
          // candidate, whatever the page looked like as a whole.
          return {
            ok: false,
            reason: HCR_THEME_SPAM_CANDIDATE_REASON,
            log: () =>
              console.log(
                `[homepage-content-refresh] ${agentId} about/description candidate REJECTED — looks like gambling/theme spam (${fetchUrl})`,
              ),
          };
        } else if (homepageGuard.ok === false) {
          // V30 (dev-request 2026-11-30-rfb-om-oss-tekst-jeg-form-avgjorelse,
          // skive 1): text the platform writes about a producer is third
          // person, and (dev-request 2026-12-04-rfb-om-oss-tekst-uten-
          // privatpersoners-navn) names no private person. Deterministic,
          // before the judges (no LLM call).
          const namesPerson = homepageGuard.reason === ABOUT_NAMES_PERSON;
          return {
            ok: false,
            reason: namesPerson ? HCR_ABOUT_NAMES_PERSON : HCR_ABOUT_FIRST_PERSON,
            log: () =>
              console.log(
                `[homepage-content-refresh] ${agentId} about/description candidate REJECTED — ${namesPerson ? "names a person" : "first person"} (${fetchUrl})`,
              ),
          };
        } else if (
          organicClaimGateEnabled() &&
          hasUnverifiedOrganicClaim(aboutSummary, readDebioVerified(db, agentId))
        ) {
          // Økologi S3b (RFB_ORGANIC_CLAIM_GATE): a homepage summary with an
          // organic claim is never written for a producer without a valid
          // Debio status — prose is refused whole, never cut.
          return {
            ok: false,
            reason: REFUSED_ORGANIC_CLAIM_UNVERIFIED,
            log: () => logOrganicClaimGate("homepage-content-refresh", REFUSED_ORGANIC_CLAIM_UNVERIFIED, agentId, "about/description"),
          };
        }
        return { ok: true };
      }
      return {
        ok: false,
        reason: substantiation.reason,
        log: () =>
          console.log(
            `[homepage-content-refresh] ${agentId} about/description candidate REJECTED — not substantiated by fetched page (${fetchUrl}): ${substantiation.reason}`,
          ),
      };
    };
    const applyHomepageAbout = (verdict: HomepageAboutVerdict | null): void => {
      if (!verdict) return;
      if (verdict.ok) {
        candidates.push({ field: "about", value: aboutSummary, columnVal: aboutSummary, onAgents: false });
        candidates.push({ field: "description", value: aboutSummary, columnVal: aboutSummary, onAgents: true });
      } else {
        skippedUnsubstantiated.push({ agent_id: agentId, reason: verdict.reason });
        verdict.log();
      }
    };
    const homepageAboutFallback = aboutPageChosen ? evaluateHomepageAbout() : null;
    if (!aboutPageChosen) applyHomepageAbout(evaluateHomepageAbout());
    if (aboutReport) {
      if (aboutPageChosen) {
        aboutReport.chosen = "about_page";
        aboutReport.chosen_text = aboutPageChosen.text;
        aboutReport.chosen_source_url = aboutPageChosen.url;
      } else if (candidates.some((c) => c.field === "about")) {
        aboutReport.chosen = "homepage";
        aboutReport.chosen_text = aboutSummary;
        aboutReport.chosen_source_url = fetchUrl;
      }
    }

    // dev-request 2026-10-15-rfb-generiske-produktnavn-ekte-navn-fra-nettsted
    // (R6 only — see HomepageContentRefreshOptions.extractProductNames): real
    // product names from the producer's own page replace a generic stored
    // list. This is the one await between the fetch and the write; every DB
    // read the write depends on happens after it (the categories read below
    // and the kRow read), and a late answer writes nothing.
    let productsCuratedLocked = false;
    if (opts.extractProductNames) {
      const cur = db
        .prepare(
          `SELECT k.products AS products, k.field_provenance AS field_provenance, k.curated_fields AS curated_fields
             FROM agent_knowledge k WHERE k.agent_id = ?`,
        )
        .get(agentId) as { products: string | null; field_provenance: string | null; curated_fields: string | null } | undefined;
      if (cur && productsAreGenericCategoryNames(cur.products)) {
        let curatedProducts = false;
        try {
          const c = JSON.parse(cur.curated_fields || "{}");
          curatedProducts = !!(c && typeof c === "object" && (c as Record<string, unknown>).products);
        } catch {
          curatedProducts = true; // unreadable lock column: fail closed
        }
        const refusal =
          hcrCorroborationHostRefusal(fetchUrl) ??
          hcrCorroborationHostRefusal(finalUrl) ??
          hcrProvenanceCorroborationRefusal(cur.field_provenance) ??
          (skippedUnsubstantiated.some((x) => x.agent_id === agentId && x.reason === HCR_THEME_SPAM_CANDIDATE_REASON)
            ? "homepage summary reads as theme spam"
            : null);
        const remainingMs = opts.deadlineAt === undefined ? Infinity : opts.deadlineAt - Date.now();
        if (curatedProducts) {
          productsCuratedLocked = true;
        } else if (refusal) {
          skippedUnsubstantiated.push({ agent_id: agentId, reason: `${HCR_PRODUCTS_NOT_SUPPORTED} (${refusal})` });
        } else if (dryRun) {
          skippedUnsubstantiated.push({ agent_id: agentId, reason: `${HCR_PRODUCTS_EXTRACTION_SKIPPED} (dry run)` });
        } else if (remainingMs < HCR_PRODUCT_NAMES_MIN_REMAINING_MS) {
          skippedUnsubstantiated.push({ agent_id: agentId, reason: `${HCR_PRODUCTS_EXTRACTION_SKIPPED} (refresh deadline too close)` });
        } else {
          const productSource = contentText.slice(0, GARDSSALG_PRODUCTS_SOURCE_CHAR_CAP);
          let extraction: HcrProductNamesExtraction;
          try {
            extraction = await opts.extractProductNames(productSource, {
              ...(opts.deadlineAt !== undefined ? { signal: AbortSignal.timeout(Math.max(1, Math.floor(remainingMs))) } : {}),
            });
          } catch (e: any) {
            extraction = { outcome: "failed", detail: `threw: ${e?.message ?? String(e)}` };
          }
          // Same rule as a late fetch: an answer after the deadline writes nothing.
          if (opts.deadlineAt !== undefined && Date.now() >= opts.deadlineAt - HCR_DEADLINE_SLACK_MS) {
            errors.push({ agent_id: agentId, error: `${HCR_DEADLINE_EXCEEDED} for ${t.homepage_url}` });
            return;
          }
          if (extraction.outcome === "failed") {
            skippedUnsubstantiated.push({
              agent_id: agentId,
              reason: `${HCR_PRODUCTS_EXTRACTION_FAILED}${extraction.detail ? ` (${extraction.detail})` : ""}`,
            });
          } else {
            const onPage =
              extraction.outcome === "names"
                ? hcrProductNamesOnPage(extraction.names, productSource)
                : { kept: [], dropped: [], rejected: [] };
            const { dropped, rejected } = onPage;
            let kept = onPage.kept;
            // Økologi S3b (RFB_ORGANIC_CLAIM_GATE): product names lose their
            // organic words for a producer without a valid Debio status (a
            // name left empty is dropped) — the deterministic list rule.
            if (kept.length > 0 && organicClaimGateEnabled() && !hasValidDebioStatus(readDebioVerified(db, agentId))) {
              const sg = stripOrganicListForWrite(kept, "name");
              if (sg.changed) {
                kept = sg.list;
                logOrganicClaimGate("homepage-content-refresh", STRIPPED_ORGANIC_CLAIM_UNVERIFIED, agentId, "products");
              }
            }
            const infos = hcrProductInfosFor(kept, cur.products);
            const infosJson = JSON.stringify(infos);
            if (kept.length === 0) {
              // Deterministic for this page (the model's own "no products",
              // or nothing usable on it): stamped by R6, retried in 14 days.
              const why =
                extraction.outcome === "none"
                  ? `no product names on the page${extraction.detail ? `: ${extraction.detail}` : ""}`
                  : [
                      ...(dropped.length > 0 || rejected.length === 0
                        ? [`no name found verbatim on the page${dropped.length > 0 ? `: ${dropped.slice(0, 5).join(", ")}` : ""}`]
                        : []),
                      // counted, never echoed (an e-mail/web address may be among them)
                      ...(rejected.length > 0 ? [`${rejected.length} rejected as not product-shaped`] : []),
                    ].join("; ");
              skippedUnsubstantiated.push({ agent_id: agentId, reason: `${HCR_PRODUCTS_NOT_SUPPORTED} (${why})` });
            } else if (productsAreGenericCategoryNames(infosJson)) {
              skippedUnsubstantiated.push({
                agent_id: agentId,
                reason: `${HCR_PRODUCTS_NOT_SUPPORTED} (only category names: ${kept.join(", ")})`,
              });
            } else {
              candidates.push({
                field: "products",
                value: kept.join(", "),
                columnVal: infosJson,
                onAgents: false,
                sourceUrl: finalUrl,
                productNames: true,
              });
            }
          }
        }
      }
    }

    // ── About judges (dev-request 2026-10-28-rfb-uttrekk-adresse-og-
    // hjemmeside-forverring, skive B) ─────────────────────────────────────
    // The deterministic guards above only say the candidate is real prose
    // FROM this page; they never compared it with what is stored, so a
    // specific stored text could be replaced by a generic one (Sjøvold
    // 2026-10-28: 193 → 113 chars about retail formats). Before an
    // about/description candidate may be written, in this order and each
    // only when the previous approved:
    //   1. quality  — judgeRfbAboutCandidate must say GODKJENN;
    //   2. facts    — judgeAboutAgainstPages against the pages fetched above
    //                 (no new fetch) must say SUPPORTED;
    //   3. better   — when a non-empty stored about differs from the
    //                 candidate, the comparison judge must say BEDRE.
    // Anything else (a "no", or a judge that could not answer) drops BOTH
    // candidates (they share one value) with a reason in
    // skipped_unsubstantiated. A candidate equal to the stored text is
    // dropped without any judge call. Judges are only asked when
    // canCorrectFactualField would let at least one of the two fields be
    // written (cost; a refused write needs no verdict). A judge is never
    // STARTED with less than its timeout left before deadlineAt: the profile
    // is then not reached (refresh_deadline_exceeded, transient — no strike,
    // no parking, no rotation stamp), exactly like a late fetch.
    // Assigned inside judgeAboutCandidates below (a closure), so declared
    // without the initializer narrowing them to null.
    let aboutReview = null as HcrAboutReview | null;
    let judgedStoredAbout = null as string | null;
    // About-page run (dev-request 2026-10-27-rfb-berikelse-om-oss-sider-til-
    // beskrivelse): the judges run as passes. The first pass judges whatever
    // `about` candidate is in `candidates` — the about-page text when one was
    // chosen. When a judge says no to that text (quality AVVIS, facts
    // NOT_SUPPORTED, comparison IKKE_BEDRE — never on an unavailable judge or
    // the deadline), the homepage candidate is judged in a second pass, but
    // only if it passed every deterministic guard of its own (spec 3:
    // "otherwise the homepage candidate is used as today"). Each pass has its
    // own about_reviews entry (`source`: "about_page", then "homepage"), and
    // the about_* counters count verdicts, so such a profile can count twice.
    // Without an about-page candidate there is exactly one pass, untagged,
    // and nothing here differs from a run without the about-page logic.
    let fallbackRejection = null as string | null;
    const judgeAboutCandidates = async (pass: {
      source?: "about_page" | "homepage";
      fallbackOnReject: boolean;
    }): Promise<"done" | "not_reached"> => {
      const aboutCandidate = candidates.find((c) => c.field === "about");
      if (aboutCandidate) {
        const candidateText = String(aboutCandidate.value);
        const dropAboutCandidates = () => {
          for (let i = candidates.length - 1; i >= 0; i--) {
            if (candidates[i].field === "about" || candidates[i].field === "description") candidates.splice(i, 1);
          }
        };
        const pre = db
          .prepare(
            `SELECT a.name AS name, k.about AS about, k.field_provenance AS field_provenance, k.curated_fields AS curated_fields
               FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id
              WHERE a.id = ?`,
          )
          .get(agentId) as
          | { name: string | null; about: string | null; field_provenance: string | null; curated_fields: string | null }
          | undefined;
        const storedAbout = pre?.about ?? "";
        const storedNorm = hcrNormalizeAbout(storedAbout);
        if (storedNorm !== "" && storedNorm === hcrNormalizeAbout(candidateText)) {
          dropAboutCandidates(); // the stored text already: no judge, no write
        } else if (adminCorrectedAboutBlocks(db, agentId, candidateText)) {
          // dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn
          // (slice 2): a person corrected this about with content-correction;
          // an automatic candidate never replaces it (no judge call). Both
          // candidates go (they share one value), like the stored-text case.
          dropAboutCandidates();
          if (aboutReport) aboutReport.about_gate_reason = HCR_ABOUT_ADMIN_CORRECTED;
          skippedUnsubstantiated.push({ agent_id: agentId, reason: HCR_ABOUT_ADMIN_CORRECTED });
          console.log(`[homepage-content-refresh] ${agentId} about/description candidate NOT written — ${HCR_ABOUT_ADMIN_CORRECTED}`);
        } else if (
          hcrAboutGateMayWrite(
            pre?.field_provenance,
            pre?.curated_fields,
            candidateText,
            aboutCandidate.sourceUrl ?? fetchUrl,
            aboutMismatchRepairApplies(agentId, pre?.about),
          )
        ) {
          const producerName = (t.name ?? pre?.name ?? "").trim();
          const review: HcrAboutReview = {
            candidate: candidateText,
            quality: { approved: false, reasoning: "" },
            facts: null,
            comparison: null,
            decision: "skip",
            // About-page run only (absent otherwise): which candidate this pass judged.
            ...(pass.source ? { source: pass.source } : {}),
          };
          aboutReview = review;
          aboutReviews.push({ agent_id: agentId, about_review: review });
          const tooCloseToDeadline = () =>
            opts.deadlineAt !== undefined && opts.deadlineAt - Date.now() < aboutJudgeTimeoutMs;
          const pastDeadline = () =>
            opts.deadlineAt !== undefined && Date.now() >= opts.deadlineAt - HCR_DEADLINE_SLACK_MS;
          const notReached = (detail: string) => {
            errors.push({ agent_id: agentId, error: `${HCR_DEADLINE_EXCEEDED} for ${t.homepage_url} (${detail})` });
            // About-page report: nothing is written because the judge could not be started/answered in time.
            if (aboutReport) aboutReport.about_gate_reason = HCR_DEADLINE_EXCEEDED;
          };
          const reject = (reason: string, counter: keyof typeof aboutTally, detail: string) => {
            aboutTally[counter] += 1;
            dropAboutCandidates();
            if (aboutReport && pass.source === "about_page") aboutReport.about_page_judge_rejected = reason;
            if (pass.fallbackOnReject && counter !== "unavailable") {
              // A judge's "no" on the about-page text: the homepage candidate is
              // judged next (below). This reason is kept out of
              // skipped_unsubstantiated unless nothing is written in the end.
              fallbackRejection = reason;
              console.log(`[homepage-content-refresh] ${agentId} about-page about/description candidate REJECTED — ${reason}: ${detail}; judging the homepage candidate instead`);
              return;
            }
            // About-page preview: say in the per-agent report why nothing is written.
            if (aboutReport) aboutReport.about_gate_reason = reason;
            skippedUnsubstantiated.push({ agent_id: agentId, reason });
            console.log(`[homepage-content-refresh] ${agentId} about/description candidate REJECTED — ${reason}: ${detail}`);
          };
          const unavailable = (judge: string, detail: string) => {
            review.unavailable = `${judge}: ${detail}`;
            reject(HCR_ABOUT_REASON_JUDGE_UNAVAILABLE, "unavailable", `${judge}: ${detail}`);
          };
          const io = () => ({ signal: AbortSignal.timeout(aboutJudgeTimeoutMs) });

          // 1. quality
          if (tooCloseToDeadline()) {
            review.quality = { approved: false, reasoning: "ikke startet: for lite tid igjen før fristen" };
            notReached("about quality judge not started");
            return "not_reached";
          }
          let quality: RfbJudgeVerdict;
          try {
            quality = await aboutJudges.quality(candidateText, producerName, io());
          } catch (e: any) {
            quality = { approved: false, reasoning: `dommer kastet: ${e?.message ?? String(e)} — avvist fail-closed` };
          }
          if (pastDeadline()) {
            notReached("about quality judge answered after the deadline");
            return "not_reached";
          }
          review.quality = { approved: quality.approved, reasoning: quality.reasoning };
          let approved = false;
          if (!quality.approved) {
            if (isRfbJudgeInfraFailure(quality)) unavailable("quality", quality.reasoning);
            else reject(HCR_ABOUT_REASON_QUALITY_REJECTED, "rejected", quality.reasoning);
          } else {
            // 2. facts against the pages fetched above
            if (tooCloseToDeadline()) {
              notReached("about facts judge not started");
              return "not_reached";
            }
            let facts: AboutJudgeVerdict;
            try {
              facts = await aboutJudges.facts(
                { about: candidateText, pages: fetchedPages.map((p) => ({ url: p.url, text: judgePageTextFromHtml(p.html) })) },
                io(),
              );
            } catch (e: any) {
              facts = { ok: false, failure: "error", reason: `dommer kastet: ${e?.message ?? String(e)}` };
            }
            if (pastDeadline()) {
              notReached("about facts judge answered after the deadline");
              return "not_reached";
            }
            if (!facts.ok) {
              unavailable("facts", facts.reason);
            } else {
              review.facts = { supported: facts.supported, unsupported_claims: facts.unsupportedClaims };
              if (!facts.supported) {
                reject(
                  HCR_ABOUT_REASON_NOT_SUPPORTED,
                  "not_supported",
                  facts.unsupportedClaims.join("; ") || facts.reason,
                );
              } else if (storedNorm === "") {
                approved = true; // nothing stored to compare with
              } else {
                // 3. better than the stored text
                if (tooCloseToDeadline()) {
                  notReached("about comparison judge not started");
                  return "not_reached";
                }
                let cmp: AboutComparisonVerdict;
                try {
                  cmp = await aboutJudges.comparison({ stored: storedAbout, candidate: candidateText, producerName }, io());
                } catch (e: any) {
                  cmp = { ok: false, reasoning: `dommer kastet: ${e?.message ?? String(e)}` };
                }
                if (pastDeadline()) {
                  notReached("about comparison judge answered after the deadline");
                  return "not_reached";
                }
                if (!cmp.ok) {
                  unavailable("comparison", cmp.reasoning);
                } else {
                  review.comparison = { verdict: cmp.verdict, reasoning: cmp.reasoning };
                  // Only the exact BEDRE token approves.
                  if (cmp.better && cmp.verdict === "BEDRE") approved = true;
                  else reject(HCR_ABOUT_REASON_NOT_BETTER, "not_better", cmp.reasoning);
                }
              }
            }
          }
          if (approved) judgedStoredAbout = storedAbout;
        }
      }
      return "done";
    };
    // `source` only when an about-page text is judged: without one, an
    // about-page run's about_reviews are exactly those of a run without it.
    keepPlanFields();
    const firstPass = await judgeAboutCandidates({
      ...(aboutPageChosen ? { source: "about_page" as const } : {}),
      fallbackOnReject: !!aboutPageChosen && homepageAboutFallback?.ok === true,
    });
    if (firstPass === "not_reached") return;
    if (fallbackRejection !== null && homepageAboutFallback?.ok === true) {
      deferAboutReason(agentId, fallbackRejection);
      applyHomepageAbout(homepageAboutFallback);
      keepPlanFields();
      if (aboutReport) {
        aboutReport.chosen = "homepage";
        aboutReport.chosen_text = aboutSummary;
        aboutReport.chosen_source_url = fetchUrl;
      }
      if ((await judgeAboutCandidates({ source: "homepage", fallbackOnReject: false })) === "not_reached") return;
    }

    // dev-request 2026-10-10-rfb-homepage-refresh-kategorinavn-som-produkter:
    // the detected platform categories are written as `categories` ONLY. They
    // used to be turned into products [{name:"Frukt"}, …] as well — a list of
    // category names, not products, which the outreach gate then stops on
    // (generic_products_only) and which locked the field against later fixes.
    // extractProductMentions yields category keys, not product names, so there
    // is no real product list to write from this page.
    //
    // categoriesCorroborateOnly (R6 only — see HomepageContentRefreshOptions):
    // a non-empty, uncorroborated stored list is never replaced. Read here,
    // after the fetch, so this read and the write below stay in one
    // synchronous stretch (nothing can change the column in between).
    //
    // Since dev-request 2026-10-28-rfb-uttrekk-adresse-og-hjemmeside-
    // forverring (skive B) this rule applies to EVERY caller, option or not
    // (Ild og Bønner [coffee] → [vegetables] from «bønner», Bear House
    // [bakery, cafe] → [bakery], measured 2026-10-28 with explicit agentIds):
    // a non-empty stored list is corroborated or left alone, never replaced.
    // An already corroborated non-empty list is left exactly as stored.
    let corroborateStored: unknown[] | null = null;
    let corroborateRefusal: string | null = null;
    let storedCategoriesKept = false;
    {
      const cur = db
        .prepare(
          `SELECT a.categories AS categories, k.field_provenance AS field_provenance
             FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id
            WHERE a.id = ?`,
        )
        .get(agentId) as { categories: string | null; field_provenance: string | null } | undefined;
      const stored = hcrStoredCategoryList(cur?.categories);
      if (stored && !categoriesLackWebsiteCorroboration(cur?.categories, cur?.field_provenance)) {
        storedCategoriesKept = true; // already corroborated: never replaced
      } else if (stored) {
        corroborateStored = stored;
        // Only the producer's OWN site may corroborate (requested URL and the
        // final one after redirects), never a wrong-entity or unreadable
        // record, never a page whose summary reads as gambling copy, and never
        // a stored value the page's extraction could not even express.
        const unmapped = stored.find((c) => hcrStoredCategoryPlatformKey(c) === null);
        corroborateRefusal =
          hcrCorroborationHostRefusal(fetchUrl) ??
          hcrCorroborationHostRefusal(finalUrl) ??
          hcrProvenanceCorroborationRefusal(cur?.field_provenance) ??
          (skippedUnsubstantiated.some((s) => s.agent_id === agentId && s.reason === HCR_THEME_SPAM_CANDIDATE_REASON)
            ? "homepage summary reads as theme spam"
            : null) ??
          (unmapped !== undefined ? `unmapped stored category: ${String(unmapped).trim()}` : null);
      }
    }
    if (corroborateStored) {
      const onPage = new Set(platformCategories);
      // EVERY stored category must be on the page (hcrStoredCategoryOnPage).
      const supported =
        corroborateRefusal === null && corroborateStored.every((c) => hcrStoredCategoryOnPage(c, onPage, productCats));
      const storedText = corroborateStored.map((c) => String(c).trim()).join(",");
      // A stored lexicon-only key (berries, bread) is judged on the page's
      // keywords, so name them in the reason too.
      const lexiconOnly = corroborateStored.some(
        (c) => typeof c === "string" && !PLATFORM_CATEGORIES.includes(c.trim().toLowerCase()),
      );
      if (supported) {
        // The page supports every stored category: keep the list exactly as
        // stored (the page's extra keywords are not added) and record the
        // homepage (final URL) as its source. Still decided by
        // canCorrectFactualField below.
        candidates.push({
          field: "categories",
          value: storedText,
          columnVal: null,
          onAgents: true,
          provenanceOnly: true,
          sourceUrl: finalUrl,
        });
      } else {
        skippedUnsubstantiated.push({
          agent_id: agentId,
          reason: `${HCR_CATEGORIES_NOT_SUPPORTED} (${
            corroborateRefusal ??
            `stored: ${storedText}; homepage: ${platformCategories.join(",") || "none"}${
              lexiconOnly ? `; page keywords: ${productCats.join(",") || "none"}` : ""
            }`
          })`,
        });
      }
    } else if (!storedCategoriesKept && platformCategories.length > 0) {
      // categories (agents table) — JSON array of platform category keys.
      // Only reached for an empty (or unreadable) stored list.
      candidates.push({
        field: "categories",
        value: platformCategories.join(","),
        columnVal: JSON.stringify(platformCategories),
        onAgents: true,
      });
    }

    keepPlanFields();
    scanned++;
    if (candidates.length === 0) {
      if (productsCuratedLocked) skippedCurated.push({ agent_id: agentId, fields: ["products"] });
      return; // nothing extractable — leave as-is.
    }

    // Load existing provenance + curated locks + current column values.
    const kRow = db
      .prepare(
        "SELECT about, products, field_provenance, curated_fields FROM agent_knowledge WHERE agent_id = ?",
      )
      .get(agentId) as
      | {
          about?: string | null;
          products?: string | null;
          field_provenance?: string | null;
          curated_fields?: string | null;
        }
      | undefined;
    let existingProv: Record<string, unknown> = {};
    if (kRow?.field_provenance) {
      try {
        const parsed = JSON.parse(kRow.field_provenance);
        if (parsed && typeof parsed === "object") existingProv = parsed as Record<string, unknown>;
      } catch {
        /* tolerate junk */
      }
    }
    const woUnverified =
      !!existingProv.website_ownership &&
      typeof existingProv.website_ownership === "object" &&
      (existingProv.website_ownership as Record<string, unknown>).status === "unverified";

    let curated: Record<string, unknown> = {};
    if (kRow?.curated_fields) {
      try {
        const parsed = JSON.parse(kRow.curated_fields);
        if (parsed && typeof parsed === "object") curated = parsed as Record<string, unknown>;
      } catch {
        /* tolerate junk */
      }
    }

    // The judges compared the candidate with the stored about read before
    // their awaits; this read and the write below are one synchronous
    // stretch, so a stored text that changed meanwhile was never judged.
    if (judgedStoredAbout !== null && hcrNormalizeAbout(kRow?.about) !== hcrNormalizeAbout(judgedStoredAbout)) {
      for (let i = candidates.length - 1; i >= 0; i--) {
        if (candidates[i].field === "about" || candidates[i].field === "description") candidates.splice(i, 1);
      }
      skippedUnsubstantiated.push({ agent_id: agentId, reason: HCR_ABOUT_REASON_STORED_CHANGED });
    }
    // Admin-corrected about (slice 2), re-checked in this synchronous stretch:
    // a content-correction that landed while the judges ran, or a candidate
    // that never went through the judges, is not written over it.
    {
      const aboutCand = candidates.find((c) => c.field === "about");
      if (aboutCand && adminCorrectedAboutBlocks(db, agentId, aboutCand.columnVal)) {
        for (let i = candidates.length - 1; i >= 0; i--) {
          if (candidates[i].field === "about" || candidates[i].field === "description") candidates.splice(i, 1);
        }
        if (aboutReport) aboutReport.about_gate_reason = HCR_ABOUT_ADMIN_CORRECTED;
        skippedUnsubstantiated.push({ agent_id: agentId, reason: HCR_ABOUT_ADMIN_CORRECTED });
      }
    }

    // Decide each field through the gate. Build the write set + provenance.
    const fieldsToWrite: HcrFieldWrite[] = [];
    const incomingProvForMerge: Record<
      string,
      { sources: Array<{ source_type: string; value: string; fetched_at: string; source_url: string }> }
    > = {};
    const curatedSkipped: string[] = productsCuratedLocked ? ["products"] : [];

    // B5: under the pause exception, `about` is written only when the judges
    // approved it AND the queue row and stored about still hold (this read
    // and the write below are one synchronous stretch).
    const underPauseException = writesUnderPauseException(agentId);
    const pauseExceptionAboutHolds =
      underPauseException &&
      pauseException !== null &&
      judgedStoredAbout !== null &&
      opts.aboutMismatchRepair?.get(agentId) === pauseException.storedValueHash &&
      aboutMismatchRepairApplies(agentId, kRow?.about) &&
      rfbAboutRepairPauseExceptionStillHolds(db, agentId, pauseException.storedValueHash);
    for (const cand of candidates) {
      // AK2: a row taken only for the about repair writes about and nothing else.
      if (cand.field !== "about" && opts.aboutMismatchRepairOnly?.has(agentId)) continue;
      // B5: the pause exception writes `about` and nothing else, and only when it still holds.
      if (underPauseException && (cand.field !== RFB_PAUSE_EXCEPTION_FIELD || cand.provenanceOnly)) continue;
      if (underPauseException && !pauseExceptionAboutHolds) {
        skippedUnsubstantiated.push({ agent_id: agentId, reason: "write_pause_exception_refused (judges, queue row or stored about no longer hold)" });
        continue;
      }
      // extractProductNames: only a list that is STILL generic is replaced
      // (this read and the write are one synchronous stretch).
      if (cand.productNames && !productsAreGenericCategoryNames(kRow?.products)) {
        skippedUnsubstantiated.push({ agent_id: agentId, reason: `${HCR_PRODUCTS_NOT_SUPPORTED} (stored products changed during the refresh)` });
        continue;
      }
      // Incoming provenance for THIS field carries a single website_homepage
      // source — that is what makes canCorrectFactualField allow overwriting a
      // google_places value (and a pure-add when the field is empty).
      const incomingFieldProv = [
        { source_type: "website_homepage", value: cand.value, fetched_at: nowIso, source_url: cand.sourceUrl ?? fetchUrl },
      ];
      const decision = canCorrectFactualField({
        field: cand.field,
        existingFieldProvenance: existingProv[cand.field],
        websiteOwnershipUnverified: woUnverified,
        incomingFieldProvenance: incomingFieldProv,
        isCurated: !!curated[cand.field],
        // Real names over a generic stored list: the gate's
        // ok_existing_generic_category_names rule needs both values.
        ...(cand.productNames ? { existingValue: kRow?.products ?? null, incomingValue: String(cand.columnVal) } : {}),
        // AK2: the stored about (read in this synchronous stretch) is still
        // the text the spot-check judged a mismatch, and the judges approved
        // this candidate against it (never a write that skipped the judges).
        ...(cand.field === "about" && judgedStoredAbout !== null && aboutMismatchRepairApplies(agentId, kRow?.about)
          ? { storedAboutSpotCheckMismatch: true }
          : {}),
      });
      if (aboutReport && cand.field === "about") aboutReport.about_gate_reason = decision.reason;
      if (decision.allowed) {
        fieldsToWrite.push(cand);
        incomingProvForMerge[cand.field] = { sources: incomingFieldProv };
      } else if (decision.reason === "curated_locked") {
        curatedSkipped.push(cand.field);
      } else if (cand.productNames) {
        skippedUnsubstantiated.push({ agent_id: agentId, reason: `${HCR_PRODUCTS_NOT_SUPPORTED} (write refused: ${decision.reason})` });
      }
      // Other refusals (e.g. existing already homepage-sourced) are silently
      // skipped — we never overwrite a non-google_places content value.
    }

    if (aboutReview) {
      aboutReview.decision = fieldsToWrite.some((f) => f.field === "about" || f.field === "description") ? "write" : "skip";
    }
    if (curatedSkipped.length > 0) {
      skippedCurated.push({ agent_id: agentId, fields: Array.from(new Set(curatedSkipped)) });
    }
    if (fieldsToWrite.length === 0) return;
    // B5 belt and braces: the pause exception never writes anything but `about`.
    if (underPauseException && fieldsToWrite.some((f) => f.field !== RFB_PAUSE_EXCEPTION_FIELD || f.provenanceOnly || f.onAgents)) {
      errors.push({ agent_id: agentId, error: "write_failed: write_pause_exception_non_about_field" });
      return;
    }

    const writtenFields = Array.from(
      new Set(fieldsToWrite.map((f) => (f.provenanceOnly ? HCR_CATEGORIES_CORROBORATED : f.field))),
    );
    for (const f of writtenFields) {
      if (f in byField) byField[f] = (byField[f] ?? 0) + 1;
    }
    changed.push({ agent_id: agentId, fields: writtenFields });
    if (aboutReport) aboutReport.would_write_about = writtenFields.includes("about");

    if (dryRun) {
      // planOnlyFields: hand the gate-approved writes back (never a
      // provenance-only one); the caller writes them through the owner lock.
      if (planFields) {
        for (const f of fieldsToWrite) {
          const p = incomingProvForMerge[f.field]?.sources[0];
          if (f.provenanceOnly || !p) continue;
          plannedWrites.push({ agent_id: agentId, field: f.field, table: f.onAgents ? "agents" : "agent_knowledge", column_value: f.columnVal, provenance: { ...p } });
        }
      }
      return; // dry-run: report only, write nothing.
    }

    // ── Apply: column writes + provenance merge in one transaction ───────────
    let mergedProv: Record<string, unknown>;
    try {
      mergedProv = mergeFieldProvenance(existingProv, incomingProvForMerge);
    } catch (mergeErr: any) {
      errors.push({ agent_id: agentId, error: `provenance_merge_failed: ${mergeErr?.message ?? String(mergeErr)}` });
      return;
    }
    const provJson = JSON.stringify(mergedProv);

    // A provenance-only candidate (categoriesCorroborateOnly) writes no column.
    const akUpdates = fieldsToWrite.filter((f) => !f.onAgents && !f.provenanceOnly); // about / products
    const agentUpdates = fieldsToWrite.filter((f) => f.onAgents && !f.provenanceOnly); // description / categories

    try {
      const tx = db.transaction(() => {
        // Ensure an agent_knowledge row exists (auto-created agents may lack one).
        const exists = db
          .prepare("SELECT 1 AS one FROM agent_knowledge WHERE agent_id = ?")
          .get(agentId) as { one: number } | undefined;
        if (!exists) {
          db.prepare(
            "INSERT INTO agent_knowledge (agent_id, field_provenance, updated_at) VALUES (?, '{}', ?)",
          ).run(agentId, nowIso);
        }

        // agent_knowledge content columns (about/products) — never contact fields.
        if (akUpdates.length > 0) {
          const setClause = akUpdates.map((u) => `${u.field} = ?`).join(", ");
          const params: unknown[] = akUpdates.map((u) => u.columnVal);
          params.push(provJson, nowIso, agentId);
          db.prepare(
            `UPDATE agent_knowledge SET ${setClause}, field_provenance = ?, updated_at = ? WHERE agent_id = ?`,
          ).run(...params);
        } else {
          // Only agents-table fields changed — still persist provenance.
          db.prepare(
            "UPDATE agent_knowledge SET field_provenance = ?, updated_at = ? WHERE agent_id = ?",
          ).run(provJson, nowIso, agentId);
        }

        // agents-table content columns (description/categories). Column names
        // come from a fixed allow-list (description/categories), never user
        // input, so the dynamic SET is injection-safe. No updated_at on agents.
        if (agentUpdates.length > 0) {
          const aSet = agentUpdates.map((u) => `${u.field} = ?`).join(", ");
          const aParams: unknown[] = agentUpdates.map((u) => u.columnVal);
          aParams.push(agentId);
          db.prepare(`UPDATE agents SET ${aSet} WHERE id = ?`).run(...aParams);
        }

        // B5: the write passed a live pause as the repair-queue exception —
        // its record lands in the same transaction (a failed insert rolls the
        // write back).
        if (underPauseException && pauseException) {
          recordRfbWritePauseException(db, {
            agentId,
            storedValueHash: pauseException.storedValueHash,
            runId: pauseException.runId,
            pauseReason: pauseException.pauseReason,
            atIso: nowIso,
          });
        }
      });
      tx();
      if (underPauseException) pauseExceptionWrites.push({ agent_id: agentId, field: RFB_PAUSE_EXCEPTION_FIELD });
    } catch (writeErr: any) {
      errors.push({ agent_id: agentId, error: `write_failed: ${writeErr?.message ?? String(writeErr)}` });
      // Roll the reporting back for this agent — the tx aborted atomically.
      if (aboutReport) aboutReport.would_write_about = false;
      const idx = changed.findIndex((c) => c.agent_id === agentId);
      if (idx >= 0) {
        for (const f of changed[idx].fields) {
          if (f in byField && byField[f] > 0) byField[f] -= 1;
        }
        changed.splice(idx, 1);
      }
    }
  }

  for (let i = 0; i < targets.length; i += HCR_CONCURRENCY) {
    const slice = targets.slice(i, i + HCR_CONCURRENCY);
    await Promise.all(slice.map((t) => processOne(t)));
  }


  return {
    scanned,
    by_field: byField,
    changed,
    skipped_curated: skippedCurated,
    // dev-request 2026-08-22-rfbweb-about-guard: about/description candidates
    // dropped for failing the source-substantiation check — additive, absent
    // key would be equally valid here, but an always-present (possibly
    // empty) array matches this endpoint's existing `errors`/`changed`
    // shape better than an optional field would.
    skipped_unsubstantiated: skippedUnsubstantiated,
    errors,
    parked_now: parkedNow,
    // dev-request 2026-10-28-rfb-uttrekk-adresse-og-hjemmeside-forverring (skive B).
    about_reviews: aboutReviews,
    about_judge_rejected: aboutTally.rejected,
    about_not_supported: aboutTally.not_supported,
    about_not_better: aboutTally.not_better,
    about_judge_unavailable: aboutTally.unavailable,
    // Absent unless the about-page logic ran (flag off = unchanged response).
    ...(aboutPageMode ? { about_page_mode: aboutPageMode, about_candidates: aboutCandidates } : {}),
    // Absent unless planOnlyFields applied (every caller today: unchanged response).
    ...(planFields ? { planned_writes: plannedWrites } : {}),
    // Absent unless the B5 pause exception was handed in (nightly content step only).
    ...(pauseException ? { write_pause_exceptions: pauseExceptionWrites } : {}),
  };
}

/**
 * Default time budget (ms) for one POST /admin/homepage-content-refresh call.
 * 20 s (was 40 s): a prod probe on 2026-11-06 (see BM_HARVEST_TIME_BUDGET_MS,
 * admin-bm-producer-harvest.ts) showed the caller→route response window is
 * ~30 s, not ~60 s, so a 40 s run came back as HTTP 502 "upstream request
 * failed". 20 s leaves room for the in-flight fetch (aborted at the
 * deadline) and the response under that window.
 */
export const HCR_ROUTE_TIME_BUDGET_MS = 20_000;

/** Upper bound (ms) for the HCR_ROUTE_TIME_BUDGET_MS env override. */
export const HCR_ROUTE_TIME_BUDGET_MAX_MS = 300_000;

/**
 * HCR_ROUTE_TIME_BUDGET_MS, overridable by the env var of the same name: the
 * trimmed value must be all digits and positive (else the default), and is
 * clamped to HCR_ROUTE_TIME_BUDGET_MAX_MS.
 */
export function resolveHcrRouteTimeBudgetMs(env: Record<string, string | undefined> = process.env): number {
  const raw = String(env.HCR_ROUTE_TIME_BUDGET_MS ?? "").trim();
  if (!/^\d+$/.test(raw)) return HCR_ROUTE_TIME_BUDGET_MS;
  const n = Number(raw);
  if (n <= 0) return HCR_ROUTE_TIME_BUDGET_MS;
  return Math.min(n, HCR_ROUTE_TIME_BUDGET_MAX_MS);
}

/** The route's `limit`: body first, then ?limit=N; default 25, hard cap 100. */
export function resolveHomepageContentRefreshLimit(bodyLimit: unknown, queryLimit: unknown): number {
  const parse = (v: unknown): number | null => {
    if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
    if (typeof v === "string" && /^\s*\d+\s*$/.test(v)) {
      const n = parseInt(v, 10);
      return n > 0 ? n : null;
    }
    return null;
  };
  return Math.min(parse(bodyLimit) ?? parse(queryLimit) ?? 25, 100);
}

/** Number of targets a deadline-bounded refresh did not reach (refresh_deadline_exceeded). */
export function homepageContentRefreshNotReached(result: HomepageContentRefreshResult): number {
  return new Set(
    result.errors.filter((e) => e.error.startsWith(HCR_DEADLINE_EXCEEDED)).map((e) => e.agent_id),
  ).size;
}

homepageContentRefreshRouter.post(
  "/homepage-content-refresh",
  async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;

    const body = (req.body ?? {}) as {
      agentIds?: unknown;
      limit?: unknown;
      apply?: unknown;
      about_page_preview?: unknown;
    };

    // apply: dry-run by default. apply=1 / "1" / true (body) or ?apply=1.
    const apply =
      body.apply === true ||
      body.apply === 1 ||
      body.apply === "1" ||
      body.apply === "true" ||
      req.query?.apply === "1" ||
      req.query?.apply === "true";
    const dryRun = !apply;
    // dev-request 2026-10-27-rfb-berikelse-om-oss-sider-til-beskrivelse, spec
    // 6: `about_page_preview: true` runs the about-page logic for this call
    // without ENRICHMENT_ABOUT_PAGE_ENABLED — in a DRY RUN only. With apply
    // it is ignored (and said so in the response); writes follow the env
    // flag alone.
    const aboutPagePreview = aboutPagePreviewRequested(body.about_page_preview);

    // limit: default 25, hard cap 100. Read from the body or from ?limit=N
    // (dev-request 2026-10-31 S1); the body wins when both are set.
    const limit = resolveHomepageContentRefreshLimit(body.limit, req.query?.limit);

    const db = getDb();

    // ── Target selection ─────────────────────────────────────────────────────
    let targets: HcrTargetRow[];
    // Auto-selected targets are flagged categoriesCorroborateOnly (see the
    // refresh call below); since skive B the rule applies to explicit
    // agentIds as well (refreshHomepageContent applies it to every caller).
    let autoSelected = false;
    if (Array.isArray(body.agentIds) && body.agentIds.length > 0) {
      targets = selectHomepageContentRefreshTargetsByIds(db, body.agentIds as unknown[], limit);
    } else {
      autoSelected = true;
      // Auto-select: producers (non-umbrella) WITH a website AND existing
      // about/products, whose CONTENT provenance does NOT yet carry a
      // website_homepage source for about/products/description/categories — i.e.
      // their content is still google-sourced (the potentially-wrong ones).
      //
      // dev-request 2026-07-29-blacklist-backfill-og-berikelsestriage, slice 3
      // (rfb measurement, 2026-07-30): this auto-select had NO awareness of
      // homepage_unreachable_since/homepage_fetch_attempts — the exact
      // 3-strikes/30-day "dead-cohort parking" mechanism already live for its
      // sibling selector (POST /admin/homepage-provenance-batch, marketplace.ts)
      // on the SAME agent_knowledge columns. Measured against six consecutive
      // daily enrichment reports (2026-07-25..07-30): this endpoint's own
      // ORDER BY k.updated_at ASC never advances on a failed fetch, so the
      // SAME handful of permanently-dead domains (rekoringen.no conn_refused,
      // hjortehagen.no http_401, trondheimkooperativ.no tls_error,
      // sorligard.no dns_not_found [a DNS failure classified "permanent"],
      // sikje.no tls_error) occupied the front of the default limit=25 queue
      // EVERY single day, so only 1-2 of the 25 selected candidates ever had
      // a fetchable homepage (~4-8% hit rate) while genuinely enrichable
      // candidates queued behind them and were never reached. Applying the
      // SAME exclusion clause used by homepage-provenance-batch closes this —
      // env HOMEPAGE_PARKING_DISABLED="true" is the shared rollback flag (read
      // at request time, same idiom as marketplace.ts).
      targets = selectHomepageContentRefreshAutoTargets(db, limit);
    }

    // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
    // pause-mekanisk-gjerde; PR review finding 1) ───────────────────────────
    // `lokal-agent-enrichment` calls this in PHASE 5 (SKILL:
    // `POST $BASE/admin/homepage-content-refresh?apply=1&limit=25`); the apply
    // path writes agent_knowledge about/products/categories + field_provenance
    // and agents.description, plus the fetch-strike/parking bookkeeping below.
    // Gated on the APPLY path only — the dry run writes nothing (every write in
    // this route is already `!dryRun`-gated), and the SKILL's own read-only
    // mode during a pause depends on that preview staying reachable. Placed
    // after target selection so the gate judges the verticals actually about
    // to be written; everything above is pure SELECT, so a rejection changes
    // zero rows. Per-REQUEST, before the first outbound fetch: a paused run
    // does no crawling either. `getDb` as a thunk (finding 3).
    if (apply) {
      const pauseBlock = enrichmentWritePauseBlockForAgents(
        getDb,
        targets.map((t) => t.agent_id),
      );
      if (pauseBlock) {
        res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
        return;
      }
    }

    // ── Per-agent processing: refreshHomepageContent() above (extracted
    // verbatim, dev-request 2026-09-19-rfb-marketing-utsending-inn-i-
    // plattformjobben) — same response shape, same key order. ──────────────
    //
    // dev-request 2026-10-15-homepage-refresh-autoutvalg-erstatter-ikke-
    // ubekreftede-kategorier: an AUTO-selected target (no agentIds — the
    // routine lokal-agent-enrichment's Phase 4c) is refreshed with
    // categoriesCorroborateOnly, the rule R6 uses: a non-empty, uncorroborated
    // stored category list is never REPLACED by the page's keyword extraction
    // (Holm Gård: stored [vegetables] → extracted [meat, vegetables, honey,
    // fish, herbs]); it only gains a website_homepage source when the
    // producer's own page supports every stored category, else nothing is
    // written for categories. Dry run and apply alike. Empty stored categories
    // and every other field: unchanged. Deviation from R2
    // (2026-10-10-rfb-homepage-refresh-kategorinavn-som-produkter), which
    // had the auto-select replace them. Since dev-request 2026-10-28-rfb-
    // uttrekk-adresse-og-hjemmeside-forverring (skive B) explicit agentIds
    // and the morning send follow the same rule (refreshHomepageContent
    // applies it whatever the option says), and every about candidate goes
    // through the LLM judges first (about_reviews in the answer).
    //
    // Time budget (dev-request 2026-10-31 S1): the route now passes a
    // deadline, as the platform-side RFB send already does, so a run of slow
    // producer sites cannot outlive the caller's HTTP timeout. A target not
    // reached by the deadline writes nothing — no fetch strike, no parking,
    // no rotation stamp (the deadline is `transient`, see hcrFetchPage) — and
    // is counted in `not_reached`; `truncated` says whether any were.
    const deadlineAt = Date.now() + resolveHcrRouteTimeBudgetMs();
    const result = await refreshHomepageContent(db, targets, {
      dryRun,
      deadlineAt,
      ...(autoSelected ? { categoriesCorroborateOnly: true } : {}),
      ...(aboutPagePreview && dryRun ? { aboutPagePreview: true } : {}),
    });
    const notReached = homepageContentRefreshNotReached(result);
    res.json({
      dry_run: dryRun,
      ...result,
      truncated: notReached > 0,
      not_reached: notReached,
      // The corroboration tally, keyed like R6's
      // extra.categories_corroboration. Since skive B (dev-request
      // 2026-10-28-rfb-uttrekk-adresse-og-hjemmeside-forverring) every
      // target follows the corroborate-only rule, so explicit agentIds get it too.
      categories_corroboration: homepageContentRefreshCorroborationTally(result),
      // Only when a caller sent about_page_preview with apply and the env flag
      // is off (with the flag on the logic runs anyway: about_page_mode).
      ...(aboutPagePreview && !dryRun && !result.about_page_mode ? { about_page_preview_ignored: "apply" } : {}),
    });
  },
);

/**
 * Per-agent tally of a categoriesCorroborateOnly refresh, keyed like R6's
 * step extra.categories_corroboration: `corroborated` (stored list unchanged,
 * website_homepage source added — or, in a dry run, would be) and
 * `categories_not_supported_by_homepage` (nothing written for categories).
 */
export function homepageContentRefreshCorroborationTally(
  result: HomepageContentRefreshResult,
): { corroborated: number; categories_not_supported_by_homepage: number } {
  const corroborated = new Set(
    result.changed.filter((c) => c.fields.includes(HCR_CATEGORIES_CORROBORATED)).map((c) => c.agent_id),
  );
  const notSupported = new Set(
    result.skipped_unsubstantiated
      .filter((s) => s.reason.startsWith(HCR_CATEGORIES_NOT_SUPPORTED))
      .map((s) => s.agent_id),
  );
  return { corroborated: corroborated.size, categories_not_supported_by_homepage: notSupported.size };
}

// ─── GET/POST /admin/description-truncation-sweep (dev-request ──────────────
//     2026-07-01-cs-corrections-profile-quality, item C) ────────────────────
//
// WHY: a historical bug cut `agents.description` text at a raw BYTE offset
// instead of a JS-string-safe offset, so a multi-byte UTF-8 character
// (æ/ø/å) could get chopped in half, landing a Unicode replacement character
// (U+FFFD, "�") in the stored description — reported live on Olestølen
// Mikroysteri's profile ("...opplevelser p�"). Two nets already exist for
// NEW writes: a render-time guard (safeMetaDescription() in routes/seo.ts,
// now exported for reuse) and a write-time gate — but rows corrupted BEFORE
// those nets existed are still sitting in the DB. This is the one-time
// backfill/cleanup surface for those already-corrupted rows.
//
// NON-GOALS (do not extend this endpoint to cover these): no re-crawl/
// re-enrichment of content; agent_knowledge.about is a DIFFERENT column on a
// DIFFERENT table and is NOT implicated in this byte-slice bug — this sweep
// touches ONLY agents.description.
//
// dev-request 2026-07-11 truncation-sweep fix-up (BLOCKING code-review
// finding): safeMetaDescription()'s trailing-run regex only fires when "�"
// sits at the very end of the string. For an INTERIOR occurrence it falls
// through to the second pass (`/�+/gu` → ""), which just deletes the
// replacement char with no word-boundary awareness — FUSING the two halves
// of surrounding text into new, wrong-but-plausible text (e.g.
// "kj�tt" -> "kjtt", not "kjøtt" and not even a space). That's worse than the
// original bug: the "�" at least signals corruption; fused output looks like
// a real (if misspelled) word and is no longer catchable by a follow-up
// `LIKE '%�%'` sweep. So this sweep's AUTO-APPLY path only ever repairs the
// safe, confirmed case — a SINGLE trailing corruption run (see
// classifyTruncation below) — and routes everything else (interior
// occurrence, multiple occurrences, or a degenerate mostly-"�" string) to
// manual review: it's surfaced in the GET diagnostic and in this POST
// endpoint's dry-run preview, flagged `needs_manual_review: true` /
// `rows_needing_manual_review`, but `POST ?apply` (dry_run:false) never
// calls safeMetaDescription() or issues an UPDATE for it.
//
// GET  /admin/description-truncation-sweep
//   Read-only diagnostic — ZERO writes. Scans every agents.description for a
//   "�", classifies each row (auto-repairable "trailing" vs. manual-review),
//   and returns a capped report (id, name, snippet around the corruption,
//   needs_manual_review) plus a `rows_needing_manual_review` bucket. Capped
//   the same way GET /admin/experiences-dedup-audit caps its response
//   (AUDIT_RESPONSE_GROUP_CAP in routes/opplevelser.ts) so a large corpus
//   can't blow up the response.
//
// POST /admin/description-truncation-sweep
//   Body: { dry_run?: boolean } — dry_run DEFAULTS TO TRUE when absent/not
//   exactly `false` (STRICT-FALSE parse, mirroring POST
//   /admin/experiences-dedup-unmerge's convention exactly: null / "false" /
//   0 / "" / undefined all mean dry-run; only the JSON boolean `false` is a
//   real run). Dry-run reports the same diagnostic plus a preview of the
//   cleaned value for auto-repairable rows, and a separate manual-review
//   preview (no suggested "after" — there isn't a safe one). A real run
//   ONLY ever touches rows classified "trailing": it re-classifies the
//   CURRENT description for each candidate row RIGHT BEFORE writing and
//   ONLY updates it if that row is STILL a clean single-trailing-run case at
//   that moment — a row fixed (or mutated into something else) by anything
//   else between the scan and the write is left alone (never clobbers a
//   since-fixed value, never auto-applies a row that turned out to need
//   manual review), and an already-clean row is never touched or
//   overwritten. Rows classified "manual_review" are NEVER updated by this
//   endpoint, no matter how many sweep runs go by — they must be fixed by a
//   human. The apply response includes a before/after audit trail
//   (`updated: [{id, name, before_snippet, after_snippet}]`) for every row
//   it actually wrote, not just the bare id list.

const REPLACEMENT_CHAR = "�";
const TRUNCATION_SWEEP_RESPONSE_CAP = 100;
const TRUNCATION_SNIPPET_CONTEXT = 30;
// A cleaned (safeMetaDescription'd) result shorter than this is treated as
// degenerate — the "trailing run" swallowed most/all of the string's real
// content, so this is not a confident single-trailing-corruption case.
const MIN_CLEANED_DESCRIPTION_LENGTH = 5;

interface CorruptedDescriptionRow {
  id: string;
  name: string;
  description: string;
}

/** Fetch every agents row whose description still carries the corruption marker. */
function findCorruptedDescriptions(db: ReturnType<typeof getDb>): CorruptedDescriptionRow[] {
  return db
    .prepare("SELECT id, name, description FROM agents WHERE description LIKE ?")
    .all(`%${REPLACEMENT_CHAR}%`) as CorruptedDescriptionRow[];
}

export type TruncationClassification = "trailing" | "manual_review";

/**
 * Classify a "�"-containing `agents.description` as either:
 *   - "trailing": the corruption is a SINGLE trailing run at the very end of
 *     the string — exactly the case safeMetaDescription()'s trailing-run
 *     regex (TRAILING_REPLACEMENT_CHAR_REGEX, imported from ./seo, NOT
 *     re-derived here) repairs safely. Safe to auto-apply.
 *   - "manual_review": anything else — an interior occurrence (the trailing
 *     regex doesn't even match, because the last non-whitespace run isn't
 *     itself a "�" run), multiple occurrences (the trailing regex matches
 *     but "�" remains elsewhere after stripping that run), or a degenerate
 *     string where stripping the trailing run leaves next to no real content
 *     (most/all of the string was "�"). NEVER auto-applied — must be fixed
 *     by a human.
 *
 * Pure — exported for unit-testing. Mirrors (does not duplicate) the two-pass
 * logic in safeMetaDescription(); this function only decides WHETHER that
 * repair is safe to trust for a given row, it never repairs anything itself.
 */
export function classifyTruncation(description: string): TruncationClassification {
  if (!description.includes(REPLACEMENT_CHAR)) return "trailing"; // nothing to repair (caller shouldn't reach here)

  if (!TRAILING_REPLACEMENT_CHAR_REGEX.test(description)) {
    // No trailing run at all — every "�" is interior. This is exactly the
    // fall-through-to-second-pass case the code review flagged.
    return "manual_review";
  }

  const withoutTrailingRun = description.replace(TRAILING_REPLACEMENT_CHAR_REGEX, "");
  if (withoutTrailingRun.includes(REPLACEMENT_CHAR)) {
    // The trailing run matched, but there's ALSO corruption elsewhere —
    // multiple occurrences. Only the trailing one would get a safe repair;
    // the rest would still fall into the unsafe second pass. Manual review.
    return "manual_review";
  }

  // Single trailing run confirmed. Guard against the degenerate case where
  // that "run" is actually most/all of the string (safeMetaDescription would
  // collapse it to near-nothing) — that's not a confident repair either.
  const cleaned = safeMetaDescription(description);
  if (cleaned.trim().length < MIN_CLEANED_DESCRIPTION_LENGTH) return "manual_review";

  return "trailing";
}

/**
 * A short window of text around the FIRST "�" in a description, for a
 * human reviewing the diagnostic report. Pure — exported for unit-testing.
 */
export function truncationSnippet(description: string): string {
  const idx = description.indexOf(REPLACEMENT_CHAR);
  if (idx === -1) return description.slice(0, TRUNCATION_SNIPPET_CONTEXT * 2);
  const start = Math.max(0, idx - TRUNCATION_SNIPPET_CONTEXT);
  const end = Math.min(description.length, idx + TRUNCATION_SNIPPET_CONTEXT);
  return `${start > 0 ? "…" : ""}${description.slice(start, end)}${end < description.length ? "…" : ""}`;
}

export const descriptionTruncationSweepRouter = Router();

descriptionTruncationSweepRouter.get(
  "/description-truncation-sweep",
  (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;

    const db = getDb();
    const corrupted = findCorruptedDescriptions(db);
    const report = corrupted.map((row) => ({
      id: row.id,
      name: row.name,
      snippet: truncationSnippet(row.description),
      needs_manual_review: classifyTruncation(row.description) === "manual_review",
    }));
    const rowsNeedingManualReview = report.filter((r) => r.needs_manual_review);
    const autoRepairableRows = report.filter((r) => !r.needs_manual_review);

    res.json({
      success: true,
      dry_run: true,
      corrupted_count: report.length,
      auto_repairable_count: autoRepairableRows.length,
      manual_review_count: rowsNeedingManualReview.length,
      rows_returned: Math.min(report.length, TRUNCATION_SWEEP_RESPONSE_CAP),
      rows_truncated: report.length > TRUNCATION_SWEEP_RESPONSE_CAP,
      // Combined report (unchanged shape from before this fix-up, now each
      // row also carries needs_manual_review) plus a dedicated bucket for
      // the rows that must NOT be auto-applied, so a human/CS agent can spot
      // them without having to filter the combined list.
      rows: report.slice(0, TRUNCATION_SWEEP_RESPONSE_CAP),
      rows_needing_manual_review: rowsNeedingManualReview.slice(0, TRUNCATION_SWEEP_RESPONSE_CAP),
    });
  },
);

descriptionTruncationSweepRouter.post(
  "/description-truncation-sweep",
  (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;

    // STRICT-FALSE parse (mirrors POST /admin/experiences-dedup-unmerge):
    // writes execute ONLY on the JSON boolean false. Anything else — null,
    // "false", 0, "", undefined — means dry-run, so a caller who leaves
    // dry_run unset gets the documented dry-run default, never a live sweep.
    const body = (req.body ?? {}) as { dry_run?: unknown };
    const dryRun = body.dry_run !== false;

    const db = getDb();
    const candidates = findCorruptedDescriptions(db);

    // Classify every candidate ONCE, up front, so the dry-run preview and
    // the apply path agree on which rows are auto-repairable ("trailing")
    // vs. manual-review (see classifyTruncation's doc comment).
    const classified = candidates.map((row) => ({
      row,
      classification: classifyTruncation(row.description),
    }));
    const autoRepairable = classified.filter((c) => c.classification === "trailing");
    const manualReview = classified.filter((c) => c.classification === "manual_review");

    if (dryRun) {
      const preview = autoRepairable.slice(0, TRUNCATION_SWEEP_RESPONSE_CAP).map(({ row }) => ({
        id: row.id,
        name: row.name,
        before_snippet: truncationSnippet(row.description),
        after: safeMetaDescription(row.description),
      }));
      // No suggested "after" for manual-review rows — there isn't a safe
      // one; that's the whole point of routing them away from auto-apply.
      const manualPreview = manualReview.slice(0, TRUNCATION_SWEEP_RESPONSE_CAP).map(({ row }) => ({
        id: row.id,
        name: row.name,
        before_snippet: truncationSnippet(row.description),
        needs_manual_review: true,
      }));
      res.json({
        success: true,
        dry_run: true,
        would_update_count: autoRepairable.length,
        rows_truncated: autoRepairable.length > TRUNCATION_SWEEP_RESPONSE_CAP,
        would_update: preview,
        manual_review_count: manualReview.length,
        manual_review_rows_truncated: manualReview.length > TRUNCATION_SWEEP_RESPONSE_CAP,
        needs_manual_review: manualPreview,
      });
      return;
    }

    // Apply: ONLY ever auto-repair rows classified "trailing" — see the
    // router-level doc comment above and classifyTruncation's doc comment
    // for why interior/multiple/degenerate corruption is never auto-applied.
    // Re-check each candidate row RIGHT BEFORE writing (never clobber a
    // value that was already fixed since the scan above, and never
    // auto-apply a row that mutated into a manual-review case since the
    // scan) — only write rows that are STILL a clean single-trailing-run
    // case at that moment.
    const getCurrent = db.prepare("SELECT description FROM agents WHERE id = ?");
    const updateDescription = db.prepare("UPDATE agents SET description = ? WHERE id = ?");

    const updated: Array<{ id: string; name: string; before_snippet: string; after_snippet: string }> = [];
    const updatedIds: string[] = [];
    const tx = db.transaction(() => {
      for (const { row } of autoRepairable) {
        const current = getCurrent.get(row.id) as { description: string } | undefined;
        if (!current || !current.description.includes(REPLACEMENT_CHAR)) continue; // since-fixed or gone — leave alone
        if (classifyTruncation(current.description) !== "trailing") continue; // mutated into a manual-review case — leave alone
        const cleaned = safeMetaDescription(current.description);
        updateDescription.run(cleaned, row.id);
        updated.push({
          id: row.id,
          name: row.name,
          before_snippet: truncationSnippet(current.description),
          after_snippet: cleaned.length > 2 * TRUNCATION_SNIPPET_CONTEXT
            ? `${cleaned.slice(0, 2 * TRUNCATION_SNIPPET_CONTEXT)}…`
            : cleaned,
        });
        updatedIds.push(row.id);
      }
    });
    tx();

    res.json({
      success: true,
      dry_run: false,
      scanned: candidates.length,
      updated_count: updatedIds.length,
      updated_ids: updatedIds.slice(0, TRUNCATION_SWEEP_RESPONSE_CAP),
      ids_truncated: updatedIds.length > TRUNCATION_SWEEP_RESPONSE_CAP,
      // Before/after audit trail for every row this run actually wrote — so
      // a human can spot-check the repair, not just see that "some id" changed.
      updated: updated.slice(0, TRUNCATION_SWEEP_RESPONSE_CAP),
      // Rows this run intentionally left alone because they need a human —
      // never auto-applied, but still visible in the response (and in the
      // GET diagnostic's rows_needing_manual_review bucket).
      skipped_manual_review_count: manualReview.length,
      skipped_manual_review_ids: manualReview
        .slice(0, TRUNCATION_SWEEP_RESPONSE_CAP)
        .map((c) => c.row.id),
    });
  },
);

// ─── GET/POST /admin/address-norge-suffix-sweep (dev-request 2026-09-09- ──
//     outreach-profilkvalitet) ────────────────────────────────────────────
//
// One-time (repeatable) sweep for EXISTING agent_knowledge.address rows that
// still carry the trailing ", Norge"/", NORGE" token —
// stripTrailingNorgeSuffix() (above) already keeps this out of every NEW
// write through PUT /admin/knowledge; this is the backfill for rows written
// before that. Same GET-diagnostic / POST-dry-run-by-default-then-apply
// shape as /admin/description-truncation-sweep just above — mirrored
// deliberately rather than inventing a third sweep convention.

const ADDRESS_SWEEP_RESPONSE_CAP = 200;

type AddressSweepRow = { agent_id: string; address: string };

function findNorgeSuffixAddresses(db: ReturnType<typeof getDb>): AddressSweepRow[] {
  const rows = db
    .prepare(`SELECT agent_id, address FROM agent_knowledge WHERE address IS NOT NULL AND TRIM(address) != ''`)
    .all() as AddressSweepRow[];
  return rows.filter((r) => stripTrailingNorgeSuffix(r.address) !== r.address);
}

export const addressNorgeSuffixSweepRouter = Router();

addressNorgeSuffixSweepRouter.get("/address-norge-suffix-sweep", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const db = getDb();
  const candidates = findNorgeSuffixAddresses(db);
  const preview = candidates.slice(0, ADDRESS_SWEEP_RESPONSE_CAP).map((row) => ({
    agent_id: row.agent_id,
    before: row.address,
    after: stripTrailingNorgeSuffix(row.address),
  }));
  res.json({
    success: true,
    dry_run: true,
    matched_count: candidates.length,
    rows_returned: preview.length,
    rows_truncated: candidates.length > ADDRESS_SWEEP_RESPONSE_CAP,
    rows: preview,
  });
});

addressNorgeSuffixSweepRouter.post("/address-norge-suffix-sweep", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  // STRICT-FALSE parse (mirrors /admin/description-truncation-sweep above):
  // writes execute ONLY on the JSON boolean false — anything else (null,
  // "false", 0, "", undefined) means dry-run.
  const body = (req.body ?? {}) as { dry_run?: unknown };
  const dryRun = body.dry_run !== false;

  const db = getDb();
  const candidates = findNorgeSuffixAddresses(db);

  if (dryRun) {
    const preview = candidates.slice(0, ADDRESS_SWEEP_RESPONSE_CAP).map((row) => ({
      agent_id: row.agent_id,
      before: row.address,
      after: stripTrailingNorgeSuffix(row.address),
    }));
    res.json({
      success: true,
      dry_run: true,
      would_update_count: candidates.length,
      rows_truncated: candidates.length > ADDRESS_SWEEP_RESPONSE_CAP,
      would_update: preview,
    });
    return;
  }

  // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
  // pause-mekanisk-gjerde) — mirrors POST /admin/prune-dead-urls above; this
  // route writes agent_knowledge.address, the same column the enrichment
  // SKILL's own write path touches. `getDb` as a thunk (see the import
  // comment at the top of this file).
  {
    const pauseBlock = enrichmentWritePauseBlockForAgents(getDb, candidates.map((c) => c.agent_id));
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  const getCurrent = db.prepare("SELECT address FROM agent_knowledge WHERE agent_id = ?");
  const updateAddress = db.prepare("UPDATE agent_knowledge SET address = ?, updated_at = ? WHERE agent_id = ?");
  const now = new Date().toISOString();

  const updated: Array<{ agent_id: string; before: string; after: string }> = [];
  const tx = db.transaction(() => {
    for (const row of candidates) {
      // Re-check RIGHT BEFORE writing — never clobber a row that was already
      // fixed (or cleared) since the scan above, same discipline as
      // /admin/description-truncation-sweep's apply loop.
      const current = getCurrent.get(row.agent_id) as { address: string | null } | undefined;
      if (!current || !current.address) continue;
      const cleaned = stripTrailingNorgeSuffix(current.address);
      if (cleaned === current.address) continue;
      updateAddress.run(cleaned, now, row.agent_id);
      updated.push({ agent_id: row.agent_id, before: current.address, after: cleaned });
    }
  });
  tx();

  res.json({
    success: true,
    dry_run: false,
    scanned: candidates.length,
    updated_count: updated.length,
    updated: updated.slice(0, ADDRESS_SWEEP_RESPONSE_CAP),
    rows_truncated: updated.length > ADDRESS_SWEEP_RESPONSE_CAP,
  });
});
