// ─── cross-source-validator — Phase 5.3 / WO-16 ─────────────────────────────
//
// Pure-function module that decides whether a critical field has ≥2 independent
// sources that agree (or 1 Tier-S owner-curated source).
//
// Reference: supervisor-inbox/2026-05-07-work-order-16-phase5.3-cross-source.md
// PR-19 (2026-05-10): added per-field verdict so the verifier can split the
// gate into three buckets — pool_eligible / review_required / data_insufficient.
//
// orchestrator-pr-13 (2026-06-15): consult the conservative contact-normalizer
// as an ADDITIVE relaxation step for the address/phone axes so that two
// high-quality sources whose values differ only in FORMATTING (e.g.
// "+47 911 22 333" vs "91122333", or "Bjørkeveien 20B" vs
// "Bjørkeveien 20B, 1940 Bjørkelangen") are counted as AGREEING rather than
// forced into review_required. This never overrides a genuine disagreement
// and is not applied to the website / domain-coherence axis.
import {
  addressesMatch as contactAddressesMatch,
  prepareAddressForComparison,
  phonesMatch as contactPhonesMatch,
  canonicalizeAddressVariants,
} from "./contact-normalizer";

export type FieldName = "address" | "phone" | "business_status";
export type SourceTier = "S" | "A" | "B" | "C";

// Per-field verdict (PR-19 / 2026-05-10).
//   pool_eligible      — ≥2 high-quality sources agree, or Tier-S override
//   review_required    — exactly 1 source recorded; we have *some* data but
//                        cannot confirm it without a human
//   data_insufficient  — 0 sources recorded; the back-catalogue case where
//                        field_provenance is empty / missing → needs more
//                        enrichment, not human review
export type CrossSourceVerdict = "pool_eligible" | "review_required" | "data_insufficient";

export type ProvenanceRecord = {
  value: string;
  source_type: string;
  source_url?: string;
  fetched_at: string;
};

export type CrossSourceResult = {
  agree: boolean;
  source_count: number;
  sources_used: string[];
  verdict: CrossSourceVerdict;
  conflict?: {
    values: { source: string; value: string }[];
    severity: "minor" | "major";
  };
  // dev-request 2026-11-15-rfb-adressekonflikt-smal-regel-torrkjoring, G2:
  // set (true) only when the same-postcode address rule turned a final
  // high-quality disagreement into pool_eligible. Absent otherwise.
  same_postcode_rule?: boolean;
};

/**
 * dev-request 2026-11-15-rfb-adressekonflikt-smal-regel-torrkjoring, G2:
 * the same-postcode address rule is on only when
 * RFB_ADDRESS_SAME_POSTCODE_RULE_ENABLED is exactly "1". Read at call time
 * (not cached at module load) so tests can toggle it. Default: off.
 */
export function isSamePostcodeRuleEnabled(): boolean {
  return process.env.RFB_ADDRESS_SAME_POSTCODE_RULE_ENABLED === "1";
}

// ─── Tier classification ────────────────────────────────────────────────────

const TIER_S: readonly string[] = ["owner"];
// "website_homepage" (PR-A, 2026-06-16): the producer's OWN homepage as the
// source of CONTENT fields (about/products/description/categories). It is added
// to Tier-A as owner-published, high-trust evidence. This is SAFE for the
// address/phone agreement math (and the domain_coherence gate it feeds):
// website_homepage is only ever written for CONTENT fields, never for
// address/phone — those continue to use "homepage"/"google_places" — so no
// existing address/phone provenance record's tier or count changes.
const TIER_A: readonly string[] = ["homepage", "website_homepage", "google_places"];
// "directory_listing" (BM-harvest AC4, 2026-08-14): a curated 3rd-party
// directory listing surfaced by the Bondens Marked harvest. Not owner-published
// so it does not qualify for Tier S/A, but it is a curated (not scraped/guessed)
// listing — the same trust class as brreg/facebook_official_page — so it is
// added to Tier B to co-count toward the 2-high-quality-source `address`
// agreement gate.
const TIER_B: readonly string[] = ["brreg", "facebook_official_page", "directory_listing"];

// ─── Existence-only sources (enrichment-kadens S1b) ──────────────────────────
// `facebook_official_page` is set merely because a Facebook link exists in
// external_links — no Facebook content is ever read. It still counts as Tier-B
// evidence that the producer EXISTS, but must never corroborate `address` or
// `phone`: for those fields it is treated as if the record did not exist.
export const EXISTENCE_ONLY_SOURCES: readonly string[] = ["facebook_official_page"];
export const CONTACT_FIELDS: readonly FieldName[] = ["address", "phone"];

/** False when `sourceType` is existence-only and `field` is address/phone. */
export function countsForField(sourceType: string, field?: FieldName): boolean {
  if (!field) return true;
  return !(EXISTENCE_ONLY_SOURCES.includes(sourceType) && CONTACT_FIELDS.includes(field));
}

export function tierForSource(sourceType: string): SourceTier {
  if (TIER_S.includes(sourceType)) return "S";
  if (TIER_A.includes(sourceType)) return "A";
  if (TIER_B.includes(sourceType)) return "B";
  return "C";
}

// ─── PR-A: preferred CONTENT source (Option A, surgical) ─────────────────────
//
// For CONTENT fields (about / products / description / categories) the
// producer's OWN homepage is the highest-trust source and must be PREFERRED over
// google_places. This helper marks the source_types that may, on their own,
// override google_places content. Deliberately NOT wired into the FieldName
// (address/phone/business_status) agreement math or the domain_coherence gate —
// it is consulted only by the content-write path (routes/admin-knowledge.ts).
//
//   website_homepage → producer's own published homepage content (PR-A).
//   owner            → owner-attested (Tier-S); already the top of every tier.
//
// Matches the bare token and the prefixed form ("website_homepage:rfb.no"):
// compares the part before the first ':'.
export function isPreferredContentSource(sourceType: string | null | undefined): boolean {
  if (!sourceType) return false;
  const head = String(sourceType).trim().toLowerCase().split(":")[0]!;
  return head === "website_homepage" || head === "owner";
}

// ─── Inference-source deny-list (orchestrator-pr-16, Guard #2) ───────────────
//
// AI/heuristic "sources" that are NOT real evidence of a producer's factual
// data. They are inferences (category guessing, seasonal priors, name analysis,
// generic web-search snippets) and must NEVER, on their own, make a factual
// field (products / address / phone / about-specifics) trustworthy enough for
// the outreach pool.
//
// Real failure that motivated this (2026-06-15): Bærsentralen got the product
// "jordbær" written from `seasonal_knowledge` / `category_inference` — they
// actually do *multer*. Fabricated factual content sourced solely from a guess.
//
// These types are already Tier-C (tierForSource → "C") and Tier-C is excluded
// from the >=2-high-quality-source agreement path, so they can never make a
// field `pool_eligible` by themselves. This deny-list makes that explicit and
// adds two things on top:
//   1. inference records do NOT count toward `source_count` (honest counting —
//      a field with 3 inference guesses is not "well-sourced").
//   2. a verifier flag is raised when a factual field has ONLY inference
//      sources (factualFieldHasOnlyInference) so it is quarantined/re-enriched
//      rather than silently promoted.
//
// NB: this is a FACTUAL-FIELD guard only. It deliberately does not touch how
// emails (incl. free-mail gmail/hotmail) are handled — see Guard notes.
const INFERENCE_SOURCE_TYPES: ReadonlySet<string> = new Set([
  "category_inference",
  "seasonal_knowledge",
  "name_analysis",
  "name-analysis",
  "web_search",
  "web-search",
]);

// True when a provenance source_type is an AI/heuristic inference rather than
// real evidence. Matches both the bare token ("web_search") and the prefixed
// form the enrichment pipeline writes ("web_search:gmail.com") — the part
// before the first ':' is compared against the deny-list.
export function isInferenceSource(sourceType: string | null | undefined): boolean {
  if (!sourceType) return false;
  const head = String(sourceType).trim().toLowerCase().split(":")[0]!;
  return INFERENCE_SOURCE_TYPES.has(head);
}

// ─── Field-specific value normalization ────────────────────────────────────

function normalizeAddress(raw: string): string {
  return raw
    .toLowerCase()
    // normalize spacing around commas
    .replace(/\s*,\s*/g, ",")
    .replace(/\s+/g, " ")
    .trim();
}

// PR-130 (2026-06-10): parse a Norwegian address into a { core, postcode } pair
// for subset-aware agreement. The recurring false positive (~60+ review_required
// producers): a homepage gives a street-only address ("Nygårdsveien 10") while
// google_places gives the full form ("Nygårdsveien 10, 7320 Fannrem"). These are
// the SAME place but normalizeAddress() keyed them differently, so they never
// grouped and the agent stayed review_required despite 2 agreeing Tier-A sources.
// core = the first comma-segment (street + house number), space/punct-normalized.
// postcode = the first standalone 4-digit token anywhere (Norwegian postnummer).
export function parseAddressCore(
  raw: string,
  ownName?: string | null,
): { core: string; postcode: string | null } {
  // dev-request 2026-10-01-rfb-adressenormalisering-c1: same preprocessing as
  // contactAddressesMatch (label/own-name/company-form strip + accent fold).
  const lower = prepareAddressForComparison(raw || "", ownName).toLowerCase().trim();
  const firstSeg = lower.split(",")[0] ?? lower;
  const core = canonicalizeAddressVariants(
    firstSeg
      .replace(/[^\p{L}\p{N}\s/.-]/gu, " ")
      .replace(/\s+/g, " ")
      .replace(/^[\s.,-]+|[\s.,-]+$/g, "")
      .trim()
  );
  const pcMatch = lower.match(/(?<!\d)(\d{4})(?!\d)/);
  return { core, postcode: pcMatch ? pcMatch[1] : null };
}

/**
 * dev-request 2026-11-15-rfb-adressekonflikt-smal-regel-torrkjoring, G2
 * (review r1, B1): the postnummer as the G2 same-postcode rule reads it. The
 * LAST 4-digit token (not part of a longer number) that is followed by
 * whitespace and a place name of ≥2 letters ("0150 Oslo", "1500 Moss").
 * No such token → null (postcode missing). Stricter than parseAddressCore(),
 * which takes the first standalone 4-digit token anywhere and so reads a
 * house number ("Storgata 1000") or a postboks number ("Postboks 1234") as
 * a postcode. Used ONLY by the G2 rule in crossSourceAgreement() and by the
 * g2_dry_run in admin-address-conflict-breakdown. parseAddressCore(), the
 * PR-130 byCore grouping and G1's classifyAddressValues() keep using
 * parseAddressCore() unchanged; the postboks-number misread there (N6:
 * "Postboks 1234, 0150 Oslo" + "Postboks 1234, 5003 Bergen" agree via
 * PR-130) is pre-existing and not changed by G2.
 */
export function extractPostcodeForSamePostcodeRule(raw: string): string | null {
  const matches = [...String(raw ?? "").matchAll(/(?<!\d)(\d{4})\s+\p{L}{2,}/gu)];
  return matches.length > 0 ? matches[matches.length - 1][1] : null;
}

function normalizePhone(raw: string): string {
  // Strip +47, 0047, leading +, then remove all non-digit characters
  return raw
    .replace(/^\+47/, "")
    .replace(/^0047/, "")
    .replace(/^\+/, "")
    .replace(/[\s\-().]/g, "")
    .replace(/\D/g, "");
}

function normalizeBusinessStatus(raw: string): string {
  const v = raw.toLowerCase().trim().replace(/[\s-]+/g, "_");
  // PR-126: canonicalize business-status synonyms so that values describing
  // the SAME real-world state compare equal. The recurring false positive
  // (n=46 agents): Google-Places enrichment writes business_status
  // "OPERATIONAL" while the is_active-synthesized provenance writes "active".
  // Both mean "open for business" and both originate from google_places, yet
  // a raw lowercase compare flagged them as a MAJOR conflict and forced
  // review_required. PR-26 made business_status non-gating at the aggregate
  // level, but the per-field conflict still surfaced to downstream consumers
  // (enrichment worker, review-queue). Collapsing synonyms removes the
  // phantom conflict at the source so every consumer agrees.
  const OPEN = new Set(["active", "operational", "open", "open_now", "in_business", "aktiv"]);
  const TEMP_CLOSED = new Set(["closed_temporarily", "temporarily_closed", "midlertidig_stengt"]);
  const PERM_CLOSED = new Set([
    "closed", "inactive", "closed_permanently", "permanently_closed",
    "shut", "shutdown", "konkurs", "avviklet", "stengt",
  ]);
  if (OPEN.has(v)) return "operational";
  if (TEMP_CLOSED.has(v)) return "closed_temporarily";
  if (PERM_CLOSED.has(v)) return "closed_permanently";
  return v;
}

function normalizeValue(fieldName: FieldName, value: string): string {
  switch (fieldName) {
    case "address":
      return normalizeAddress(value);
    case "phone":
      return normalizePhone(value);
    case "business_status":
      return normalizeBusinessStatus(value);
  }
}

// ─── Main cross-source agreement logic ─────────────────────────────────────

/**
 * Records of `fieldName` with a usable value, after S1b: existence-only sources
 * (facebook_official_page) are dropped for address/phone as if absent. Inference
 * sources are still included here (they show up in sources_used). Shared by
 * crossSourceAgreement and admin-outreach-pool so their counts cannot drift.
 */
export function usableFieldRecords(
  fieldProvenance: Record<string, ProvenanceRecord[] | ProvenanceRecord | unknown>,
  fieldName: FieldName,
): ProvenanceRecord[] {
  const raw = fieldProvenance[fieldName];
  let records: ProvenanceRecord[];
  if (!raw) records = [];
  else if (Array.isArray(raw)) records = raw as ProvenanceRecord[];
  else if (typeof raw === "object") records = [raw as ProvenanceRecord];
  else records = [];
  return records.filter(
    (r) =>
      !!r &&
      typeof r.value === "string" &&
      r.value.trim() !== "" &&
      countsForField(r.source_type, fieldName),
  );
}

/** usableFieldRecords minus inference sources: the real evidence records. */
export function validEvidenceRecords(
  fieldProvenance: Record<string, ProvenanceRecord[] | ProvenanceRecord | unknown>,
  fieldName: FieldName,
): ProvenanceRecord[] {
  return usableFieldRecords(fieldProvenance, fieldName).filter((r) => !isInferenceSource(r.source_type));
}

/**
 * Given the field_provenance for an agent (keyed by field name, value is an
 * array of ProvenanceRecord), decide whether the named field has sufficient
 * cross-source agreement to be considered trustworthy.
 *
 * fieldProvenance: the parsed field_provenance JSON from agent_knowledge.
 *   Shape: { address: ProvenanceRecord[], phone: ProvenanceRecord[], ... }
 *   Also accepts the legacy single-object shape per field (pre-WO-16 rows
 *   that the migration has not yet touched): detected by checking whether
 *   the field value is an object (not array), and treated as a 1-element
 *   array automatically.
 */
export function crossSourceAgreement(
  fieldProvenance: Record<string, ProvenanceRecord[] | ProvenanceRecord | unknown>,
  fieldName: FieldName,
  // dev-request 2026-10-01-rfb-adressenormalisering-c1: the row's own name, so a
  // leading own-name ("Solvang Gård Bergenvegen 18") can be ignored when
  // comparing addresses. Optional — callers without it keep the company-form rule.
  // G2 (dev-request 2026-11-15-rfb-adressekonflikt-smal-regel-torrkjoring):
  // samePostcodeRule overrides RFB_ADDRESS_SAME_POSTCODE_RULE_ENABLED. Internal,
  // for the read-only dry run in admin-address-conflict-breakdown; production
  // callers do not pass it, so they follow the env flag.
  opts: { ownName?: string | null; samePostcodeRule?: boolean } = {}
): CrossSourceResult {
  const raw = fieldProvenance[fieldName];

  const allValid = usableFieldRecords(fieldProvenance, fieldName);

  // Guard #2 (orchestrator-pr-16): inference source_types (category_inference,
  // seasonal_knowledge, name_analysis, web_search, …) are NOT real evidence.
  // They must not count toward source_count nor toward agreement. We keep them
  // out of `valid` entirely so every downstream count (source_count, the
  // Tier-S/A/B partitions, conflict listing) ignores them. They remain visible
  // in `sources_used` for observability/debugging only.
  const valid = allValid.filter((r) => !isInferenceSource(r.source_type));

  if (allValid.length === 0) {
    // PR-19: 0 sources → the back-catalogue case. Cannot review without data.
    return { agree: false, source_count: 0, sources_used: [], verdict: "data_insufficient" };
  }

  // sources_used lists EVERY source we saw (incl. inference) so the review
  // queue can show "only had a web_search guess"; source_count below counts
  // evidence only.
  const sources_used = allValid.map((r) => r.source_type);

  if (valid.length === 0) {
    // Only inference "sources" present → no real evidence. Treat exactly like
    // the 1-source-but-unconfirmable case so the field stays out of the pool
    // (review_required, not data_insufficient — we DO have a guessed value a
    // human could check / re-enrich).
    return {
      agree: false,
      source_count: 0,
      sources_used,
      verdict: "review_required",
    };
  }

  // ── Tier-S override ───────────────────────────────────────────────────────
  const tierSRecord = valid.find((r) => tierForSource(r.source_type) === "S");
  if (tierSRecord) {
    return {
      agree: true,
      source_count: valid.length,
      sources_used,
      verdict: "pool_eligible",
    };
  }

  // ── Tier-A and Tier-B sources only ───────────────────────────────────────
  const highQuality = valid.filter((r) => {
    const t = tierForSource(r.source_type);
    return t === "A" || t === "B";
  });

  if (highQuality.length < 2) {
    // Fewer than 2 high-quality sources — cannot meet the bar regardless of agreement.
    // Verdict depends on total source_count: 1 source → review_required; ≥2 (but
    // mostly Tier-C) → review_required as well, since we have some data and could
    // potentially confirm by hand.
    const mayHaveConflict = valid.length >= 2;
    return {
      agree: false,
      source_count: valid.length,
      sources_used,
      verdict: "review_required",
      ...(mayHaveConflict
        ? {
            conflict: {
              values: valid.map((r) => ({ source: r.source_type, value: r.value })),
              severity: computeConflictSeverity(fieldName, valid),
            },
          }
        : {}),
    };
  }

  // ── Check agreement among Tier-A/B sources ────────────────────────────────
  const normalized = highQuality.map((r) => ({
    source: r.source_type,
    value: r.value,
    norm: normalizeValue(fieldName, r.value),
  }));

  // Check if any normalized value has >=2 agreeing Tier-A/B sources.
  let bestGroupCount = 0;
  if (fieldName === "address") {
    // PR-130: subset-aware address agreement. Group by street+number core; within
    // a core group the records agree only if their PRESENT postcodes do not
    // conflict (<=1 distinct postcode). So "Nygårdsveien 10" + "Nygårdsveien 10,
    // 7320 Fannrem" agree (one omits the postcode), while "Storgata 1, 0150 Oslo"
    // + "Storgata 1, 5003 Bergen" stay gated (two distinct postcodes = different
    // place). Exact street-core equality only — no prefix matching, so "Storgata 1"
    // never matches "Storgata 10".
    const byCore = new Map<string, { sources: string[]; postcodes: Set<string>; norms: Set<string> }>();
    for (const n of normalized) {
      const { core, postcode } = parseAddressCore(n.value, opts.ownName);
      if (!core) continue;
      const g = byCore.get(core) ?? { sources: [], postcodes: new Set<string>(), norms: new Set<string>() };
      g.sources.push(n.source);
      if (postcode) g.postcodes.add(postcode);
      g.norms.add(n.norm);
      byCore.set(core, g);
    }
    for (const g of byCore.values()) {
      if (g.sources.length < 2 || g.postcodes.size > 1) continue;
      // PR-130 review hardening (finding 1): the subset merge (street-only ⊂
      // street+postcode) is only allowed when a postcode is actually present to
      // disambiguate. If NO postcode appears anywhere in the group, fall back to
      // the pre-PR-130 behaviour — agree only if the raw values are identical —
      // so two different "Storgata 1"-type addresses in different towns (neither
      // carrying a postcode) are NOT vacuously merged.
      if (g.postcodes.size === 0 && g.norms.size !== 1) continue;
      if (g.sources.length > bestGroupCount) bestGroupCount = g.sources.length;
    }
  } else {
    // Exact normalized-value grouping (unchanged) for phone / business_status.
    const groups = new Map<string, string[]>(); // norm → [source_types]
    for (const n of normalized) {
      const existing = groups.get(n.norm) ?? [];
      existing.push(n.source);
      groups.set(n.norm, existing);
    }
    for (const srcs of groups.values()) {
      if (srcs.length > bestGroupCount) bestGroupCount = srcs.length;
    }
  }

  if (bestGroupCount >= 2) {
    return {
      agree: true,
      source_count: valid.length,
      sources_used,
      verdict: "pool_eligible",
    };
  }

  // ── orchestrator-pr-13: conservative formatting-only relaxation ───────────
  // ADDITIVE. Only reached when the grouping above did NOT already find ≥2
  // agreeing high-quality sources. For the address/phone axes only, consult
  // the conservative contact-normalizer predicates: two sources AGREE when
  // their values are formatting-equivalent, one is a clean whole-token prefix
  // of the other (address), or they differ only by an appended postal tail
  // (address). The predicates reject genuinely different street/number/phone
  // values and conflicting postcodes, so this can only clear formatting-only
  // false positives — it can never make two clearly-different values agree.
  // business_status is intentionally excluded (its synonym handling lives in
  // normalizeBusinessStatus); the website/domain-coherence axis is untouched.
  if (fieldName === "address" || fieldName === "phone") {
    const match = (a: string, b: string): boolean =>
      fieldName === "address"
        ? contactAddressesMatch(a, b, { ownName: opts.ownName })
        : contactPhonesMatch(a, b);
    // A group AGREES when some anchor record is matched by ≥1 OTHER
    // high-quality record (≥2 sources total clustering on that anchor).
    // Pairwise against a fixed anchor — no transitive chaining — so the
    // built-in postcode-conflict / different-number guards always apply.
    let relaxedGroupCount = 0;
    for (let i = 0; i < normalized.length; i++) {
      let count = 1; // the anchor itself
      for (let j = 0; j < normalized.length; j++) {
        if (i === j) continue;
        if (match(normalized[i].value, normalized[j].value)) count++;
      }
      if (count > relaxedGroupCount) relaxedGroupCount = count;
    }
    if (relaxedGroupCount >= 2) {
      return {
        agree: true,
        source_count: valid.length,
        sources_used,
        verdict: "pool_eligible",
      };
    }
  }

  // ── G2: same-postcode address rule (behind a flag, default off) ──────────
  // dev-request 2026-11-15-rfb-adressekonflikt-smal-regel-torrkjoring, G2.
  // Only reached for ≥2 Tier-A/B sources that neither the byCore grouping nor
  // the orchestrator-pr-13 relaxation could reconcile. When EVERY high-quality
  // record carries a postnummer (extractPostcodeForSamePostcodeRule — not
  // parseAddressCore, which misreads house numbers) and they are all the same,
  // the sources point at the same postal area and this is not counted as an
  // address conflict. A missing postcode on any record, or two different
  // postcodes, keeps the disagreement below. The Tier-C / single-source
  // branch above (highQuality.length < 2) is deliberately not touched: that
  // is a source-quality problem, not this rule. Flag off → unchanged result.
  if (fieldName === "address" && (opts.samePostcodeRule ?? isSamePostcodeRuleEnabled())) {
    const postcodes = highQuality.map((r) => extractPostcodeForSamePostcodeRule(r.value));
    if (postcodes.every((pc) => !!pc) && new Set(postcodes).size === 1) {
      return {
        agree: true,
        source_count: valid.length,
        sources_used,
        verdict: "pool_eligible",
        same_postcode_rule: true,
      };
    }
  }

  // ── Disagreement among all high-quality sources ───────────────────────────
  return {
    agree: false,
    source_count: valid.length,
    sources_used,
    verdict: "review_required",
    conflict: {
      values: normalized.map((n) => ({ source: n.source, value: n.value })),
      severity: computeConflictSeverity(fieldName, highQuality),
    },
  };
}

function computeConflictSeverity(
  fieldName: FieldName,
  records: ProvenanceRecord[]
): "minor" | "major" {
  // If all values normalize to the same string, it's a minor formatting diff.
  // If any pair differs after normalization, it's a major conflict.
  const norms = records.map((r) => normalizeValue(fieldName, r.value));
  const first = norms[0] ?? "";
  const allSame = norms.every((n) => n === first);
  return allSame ? "minor" : "major";
}

// ─── Per-agent aggregate verdict (PR-19 / 2026-05-10, PR-26 / 2026-05-11) ────
//
// Given a map of field → CrossSourceResult, compute the agent-level verdict:
//   - any gating field with verdict='data_insufficient' → agent is data_insufficient
//   - else any gating field with verdict='review_required' → agent is review_required
//   - else (all gating fields pool_eligible) → agent is pool_eligible
//
// PR-26 (2026-05-11) policy: ONLY `address` and `phone` gate pool eligibility.
// `business_status` is intentionally excluded — it answers "is the business
// open?" and that's a Google-Places-canonical signal that is never
// crosscheckable against a homepage. Requiring 2-source cross-check on it
// makes it impossible for an agent to become pool-eligible without
// facebook/brreg data, which most Norwegian small producers don't have.
// The cross-source value for outreach is in address + phone (the fields
// used for delivery). business_status is still computed and surfaced in
// CrossSourceResult outputs for review-queue display — it just doesn't gate.
//
// Steg B (dev-request 2026-07-31-rfb-poolgate-uten-telefon-og-batchkapasitet,
// 2026-08-07): `phone` removed from the gating set too — same rationale as
// business_status above, PLUS phone has no reliable second corroborating
// source for most small Norwegian producers (brreg's phone field is sparse),
// so requiring 2-source agreement on it was blocking otherwise-solid agents
// on a field that adds little marketing value over email. `phone` is still
// COMPUTED via crossSourceAgreement and surfaced in CrossSourceResult /
// cross_source_reason for review-queue display — it just no longer gates.
// In its place, lokal-agent-verifier.ts's runVerifierBatch gates
// `pending_verify -> verified` on a corroborated `agents.contact_email` +
// this run's own live website probe — a field-agnostic boolean check on a
// single send-address fact, deliberately NOT modeled here as a fake "email"
// FieldName (this module's per-field agreement machinery is for multi-source
// cross-checking, which doesn't apply to that check).
//
// This is the gate-split logic that the verifier and the migration both need.
const GATING_FIELDS: readonly string[] = ["address"];

export function aggregateVerdict(
  perField: Record<string, CrossSourceResult>
): CrossSourceVerdict {
  let hasInsufficient = false;
  let hasReview = false;
  for (const [field, r] of Object.entries(perField)) {
    // PR-26: skip non-gating fields (currently business_status).
    if (!GATING_FIELDS.includes(field)) continue;
    if (r.verdict === "data_insufficient") hasInsufficient = true;
    else if (r.verdict === "review_required") hasReview = true;
  }
  if (hasInsufficient) return "data_insufficient";
  if (hasReview) return "review_required";
  return "pool_eligible";
}

// ─── Domain-coherence check (orch-PR-20260512-33 / Eidsmo fix) ──────────────
//
// WO-16 cross-source agreement checks per-field self-consistency, but does
// not notice when fields are individually agreed-upon yet point to DIFFERENT
// legal entities. The Eidsmo case (2026-05-12): two companies share the same
// physical address; Google-Places enrichment overwrote the homepage/email
// for `Eidsmo Kjøtt` (orgnr 995662175, eidsmokjott.no) with the values from
// the SLAUGHTERHOUSE at the same address (Slakthuset Eidsmo Dullum AS,
// orgnr 988300020, slakthuset.no). The agent ended up with
// agents.url=eidsmokjott.no but knowledge.website=slakthuset.no and
// knowledge.email=post@slakthuset.no. Marketing then mailed the wrong
// company. This check compares the registrable domain of agents.url against
// knowledge.website + knowledge.email and flags mismatches as
// review_required.

export type DomainCoherenceResult = {
  coherent: boolean;
  reason?: string;
  agentHost?: string;
  knowledgeWebsiteHost?: string;
  knowledgeEmailHost?: string;
};

export const FREE_MAIL_DOMAINS: readonly string[] = [
  "gmail.com",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "proton.me",
  "protonmail.com",
  "icloud.com",
  "live.com",
  "msn.com",
  // Extended 2026-06-05 (lokal-agent-enrichment): Norwegian ISP / freemail
  // hosts surfaced as domain-coherence false positives in the review queue
  // (n=14 agents blocked solely by a personal email at one of these hosts;
  // online.no alone accounted for 12). A producer using a personal ISP
  // mailbox is not a distributor-misattribution signal.
  "online.no",
  "live.no",
  "hotmail.no",
  "yahoo.no",
  "outlook.no",
  "me.com",
  "mac.com",
  "posteo.no",
  "posteo.de",
  "frisurf.no",
  "altibox.no",
  "lyse.net",
  "c2i.net",
  "epost.no",
  "start.no",
  "broadpark.no",
  "getmail.no",
];

// Directory / aggregator hosts that frequently end up saved as `agents.url`
// by discovery (e.g. "https://hanen.no/produsent/<slug>"). When the agent
// URL itself is a directory listing, it is NOT the entity-truth signal —
// downstream enrichment correctly upgrades knowledge.website to the
// producer's real site. Skip the mismatch check entirely in that case.
// orch-PR-20260512-33 iteration 2: directory-host bypass.
// Extended 2026-05-19 (orch-PR-81): additional Norwegian discovery directories
// surfaced by domain-coherence false-positives in the review queue (n=102
// agents blocked solely by mismatches against these hosts). Categories:
// tourism guides (Visit-*), food-route directories (siderlandet, ostelandet,
// gronnguidetrondheim), REKO/Bondens-marked regional umbrellas (rekonorge,
// bondensmarkedtroms), Mathallen Oslo, self-pick directory (selvplukk),
// and local-food shop platforms (rensmak, godtlokalt). Both unicode and
// punycode forms included for IDN hosts (visitjæren.com).
export const KNOWN_DIRECTORY_HOSTS: ReadonlySet<string> = new Set([
  "1881.no",
  "bondebladet.no",
  "bondensmarked.no",
  "bondensmarkedtroms.no",
  "bondesmarked.no",
  "brreg.no",
  "facebook.com",
  "gettyourguide.com",
  "godtlokalt.no",
  "gronnguidetrondheim.no",
  "gulesider.no",
  "hanen.no",
  "instagram.com",
  "kortreist.no",
  "kortreistmat.no",
  "linkedin.com",
  "lokalmat.no",
  "mathallenoslo.no",
  "matnyhetene.no",
  "matprat.no",
  "ostelandet.no",
  "proff.no",
  "reko.no",
  "rekonorge.no",
  "rekoring.no",
  "rensmak.no",
  "selvplukk.com",
  "siderlandet.no",
  "siderruta.no",
  "visitgreateroslo.com",
  "visitjæren.com",
  "visitnorway.com",
  "visitnorway.no",
  "visittelemark.no",
  "xn--visitjren-w1a.com",
  // Extended 2026-06-04 (lokal-agent-enrichment): tourism guides and
  // local-food directories surfaced as domain-coherence false positives in
  // the review queue (n≈19 agents blocked solely by these agentHost values).
  "fjordnorway.com",
  "ivaldres.no",
  "matfatetringsaker.no",
  "meny.no",
  "smakavnordhordland.no",
  "sorlandssenteret.no",
  "statsforvalteren.no",
  "vingelen.com",
  "visitbo.no",
  "visitfredrikskadhvaler.com",
  "visitvestfold.com",
  // Extended orch-pr-9 (2026-06-14): global consumer-review / listing
  // aggregators that surface in agent_knowledge.website from enrichment
  // runs that scraped a directory page rather than the producer's real site.
  // These are never a producer's own website.
  "tripadvisor.com",
  "yelp.com",
  // Extended 2026-06-15 (lokal-agent-enrichment): tourism guides, shared
  // food-hall venues, andelslandbruk/CSA networks and farm-shop e-com
  // platforms surfaced as domain-coherence false positives in the review
  // queue (n=13 producers blocked SOLELY by these agentHost values, each
  // with knowledge.website correctly set to the producer's own domain, e.g.
  // dirdalstraen.no, ranasgard.no, kilnesgard.no). Whitelisting only makes
  // the verifier trust the already-correct knowledge.website, so it cannot
  // cause a misattributed promotion. NB: "xn--visitjren-l3a.com" is the
  // correct punycode for visitjæren.com — the pre-existing
  // "xn--visitjren-w1a.com" decodes to "visitjràen" (a typo encoding).
  "dyperoetter.org",
  "fuud.no",
  "gaardsbutikken.net",
  "husetsandefjord.no",
  "hvalerguide.no",
  "lokalmat.coop.no",
  "posebyhaven.no",
  "route26.no",
  "stuttreist.is",
  "visit.kongsvingerregionen.no",
  "visitsorlandet.com",
  "xn--visitjren-l3a.com",
  // Extended orch-pr-27 (2026-06-17, controller-handoff lokal-agent-enrichment-1):
  // confirmed dead-URL/aggregator misses that kept tripping http_unreachable_per_run
  // (28d mean 49 vs guardrail 25). matfra.no is a defunct local-food directory whose
  // listing pages were being stored as producer "websites".
  "matfra.no",
  // Extended 2026-07-19 (dev-request 2026-07-12-experiences-enrichment-supply-and-
  // aggregator-hygiene, item 2): visitinnlandet.no is a regional tourism-aggregator
  // page, not a producer's own site. Confirmed via the 2026-07-12 experiences-
  // enrichment run report: 5 providers' `hjemmeside` had been bulk-loaded to
  // visitinnlandet.no URLs and every content-refresh fetch against them failed
  // (http_unreachable) — the aggregator blocks scraping. This is the same
  // aggregator-URL-in-hjemmeside leak this dev-request's item 2 closes at the
  // bulk-load write path; adding the confirmed domain here so the classifier
  // actually catches the incident that motivated the fix (not a speculative add).
  "visitinnlandet.no",
  // Extended 2026-07-27 (dev-request 2026-07-27-harvest-hjemmeside-feltnavn-tapes,
  // independent review finding 4): the bulk-load aggregator screen was being
  // described — in code comments and tests — as guarding against
  // "visitnorway.com / visithelgeland.com", but only the former was ever on
  // this list, so the second host in our own motivating example sailed through.
  // Not a speculative add, same evidence bar as visitinnlandet.no above: the
  // 2026-07-25 enrichment run recorded fetch_failed against five distinct
  // visithelgeland.com/en/product/… URLs stored as provider homepages
  // (2790299b, 4289141d, 137b97ad, 68399325, b6a82118) and named the pattern
  // itself — "4 visithelgeland.com + 2 visitnorway.com errors in one run =
  // aggregator-URL rot pattern … these providers need own-homepage URLs, not
  // aggregator sub-pages".
  //
  // Known remaining gap, deliberately NOT closed here: the harvest SKILL names
  // nordnorge.com, visittromso.no, visitbergen.com, visitoslo.com,
  // visittrondheim.no and fjordtours.com as sources, and none of them are on
  // this list either. They are left out because no run report yet shows one of
  // them stored as a homepage and failing — adding them would be the
  // speculative add the visitinnlandet.no note above explicitly refuses.
  "visithelgeland.com",
]);

export function isKnownDirectoryHost(host: string): boolean {
  return KNOWN_DIRECTORY_HOSTS.has(host);
}

// Placeholder/template sentinel domains left behind by boilerplate contact
// forms / CMS themes (e.g. "info@domain.com"). These are not a second real
// entity's mailbox, so a knowledge.email host match here must not be treated
// as a distributor-misattribution signal.
// dev-request 2026-06-30-open-stuck-verification-bucket, 2026-07-12T10:55Z
// slice: n=1 agent (guldkolla.no) blocked solely by knowledge.email host
// domain.com — a category error, same shape as FREE_MAIL_DOMAINS above.
export const PLACEHOLDER_EMAIL_DOMAINS: readonly string[] = [
  "domain.com",
  "example.com",
  "example.org",
  "example.net",
  "yourdomain.com",
  "yourcompany.com",
  "website.com",
  "test.com",
  "company.com",
  "email.com",
];

// ─── orch-pr-27 (2026-06-17): broadened aggregator/directory matcher ──────────
// Host *families* where EVERY subdomain is an aggregator/municipal/placeholder
// host and therefore never a producer's own website. Used ONLY by the
// dead-URL prune classifier (admin-knowledge.ts) — NOT by isKnownDirectoryHost
// above, so the verifier's domain-coherence bypass is left byte-unchanged
// (this change cannot alter producer promotion, only what /admin/prune-dead-urls
// nulls). Kept deliberately small + unambiguous to keep wrong_contact_rate ~0.
const AGGREGATOR_FAMILY_SUFFIXES: ReadonlyArray<string> = [
  "kommune.no",        // *.kommune.no — municipal sites (oslo.kommune.no, …)
  "fylkeskommune.no",  // county sites
  "business.site",     // Google "business.site" page-builder placeholders
];

// True when `host` is a directory/aggregator/municipal/placeholder host and so
// must never be stored as a producer's own website. Unlike isKnownDirectoryHost
// (exact-match only), this:
//   (1) suffix-walks the host so multi-label entries already in
//       KNOWN_DIRECTORY_HOSTS match (e.g. lokalmat.coop.no, whose eTLD+1
//       "coop.no" is NOT in the set but whose full host IS);
//   (2) matches the explicit family suffixes above (any subdomain).
//   Tourism-board hosts are NOT pattern-matched (false-positive risk on an
//   irreversible NULL): the real ones are explicit entries in the set above,
//   and new ones are added there as enrichment surfaces them.
// Input may be a bare host ("lokalmat.coop.no") — caller passes the parsed host.
export function isDirectoryOrAggregatorHost(host: string): boolean {
  if (!host) return false;
  const h = host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  if (!h) return false;
  const labels = h.split(".").filter(Boolean);
  if (labels.length < 2) return false;

  // (1) suffix-walk: full host down to the eTLD+1 (each suffix has >= 2 labels)
  for (let i = 0; i + 2 <= labels.length; i++) {
    if (KNOWN_DIRECTORY_HOSTS.has(labels.slice(i).join("."))) return true;
  }

  // (2) family suffixes
  for (const fam of AGGREGATOR_FAMILY_SUFFIXES) {
    if (h === fam || h.endsWith("." + fam)) return true;
  }


  return false;
}

// Multi-label public suffixes — kept tiny on purpose. For .co.uk / .com.au
// we take the last three labels; for everything else (incl. .no) the last
// two labels are the registrable domain.
const MULTI_LABEL_SUFFIXES: readonly string[] = ["co.uk", "com.au", "co.nz", "co.jp"];

function stripProtocol(s: string): string {
  return s.replace(/^https?:\/\//i, "").replace(/^\/\//, "");
}

export function hostFromUrlLike(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  s = stripProtocol(s);
  // Drop path / query / fragment
  s = s.split("/")[0]!.split("?")[0]!.split("#")[0]!;
  // Drop userinfo / port
  s = s.split("@").pop()!.split(":")[0]!;
  s = s.replace(/^www\./i, "").toLowerCase();
  // Strip trailing FQDN root dot(s) — "domain.com." is DNS-syntactically
  // identical to "domain.com"; degenerate input could in principle carry
  // more than one, so strip all of them (dev-request
  // 2026-06-30-open-stuck-verification-bucket, 2026-07-12T11:15Z fast
  // follow-up: knowledge.email "info@domain.com." wasn't matching
  // PLACEHOLDER_EMAIL_DOMAINS's "domain.com" entry because of this gap).
  s = s.replace(/\.+$/, "");
  if (!s) return null;
  // IDN normalization (2026-06-05, lokal-agent-enrichment): unicode and
  // punycode forms of the same host must compare equal (svanøylaks.no vs
  // svanoylaks.no false positives in the review queue). URL() converts
  // unicode hostnames to their punycode (ASCII) form.
  if (/[^\x00-\x7f]/.test(s)) {
    try {
      s = new URL(`http://${s}`).hostname.replace(/^www\./i, "");
    } catch {
      /* keep the raw lowercase host if it cannot be parsed */
    }
  }
  return s || null;
}

function hostFromEmail(raw: string): string | null {
  if (!raw.includes("@")) return null;
  const after = raw.split("@").pop();
  if (!after) return null;
  return hostFromUrlLike(after);
}

// Registrable domain (eTLD+1 with simple heuristics, sufficient for .no).
export function registrableDomain(host: string): string {
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return host;
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_LABEL_SUFFIXES.includes(lastTwo) && labels.length >= 3) {
    return labels.slice(-3).join(".");
  }
  return lastTwo;
}

// PR-126: hyphen/separator-insensitive registrable-domain equality. The
// recurring false positive (n=38 agents): a producer whose homepage/website
// is `liagard.no` but whose contact email is `post@lia-gard.no` (Lia Gard) —
// the same company using a cosmetic hyphenated alias of its own domain. A
// strict `!==` compare flagged this as distributor-misattribution and forced
// review_required. Collapsing separators before comparison treats
// `lia-gard.no` and `liagard.no` as the same registrable entity, while
// genuinely different domains (slakthuset.no vs eidsmokjott.no — the Eidsmo
// case) remain non-equivalent and stay gated.
//
// Exported (dev-request 2026-09-14-svarteliste-navnematch-bommer-pa-
// listenavn-varianter) so experience-store.ts's getProviderByDomain() can
// reuse this SAME hyphen-insensitive comparison instead of duplicating it —
// see that function's doc comment.
export function collapseDomain(root: string): string {
  // Strip hyphens from labels; keep dots (label/TLD separators) intact.
  return root.replace(/-/g, "");
}

// PR-129 (2026-06-10): the registrable label without its public suffix, with
// hyphens stripped. "vesteraalens.no" -> "vesteraalens", "brand.co.uk" -> "brand".
// Used for cross-TLD same-brand equivalence below.
function registrableLabel(root: string): string {
  const first = (root.split(".")[0] ?? root);
  return first.replace(/-/g, "");
}

// ─── orch-PR-20260613-domain-coherence FP reduction ──────────────────────────
//
// Problem: 93 of 124 review_required agents in the production queue are held by
// domain_coherence.coherent=false, many as FALSE POSITIVES caused by same-entity
// domain variants: IDN/punycode encoding, Norwegian char transliteration
// (æ↔ae, ø↔oe, å↔aa), www/shop prefixes (stripped earlier), hyphenation
// (handled by collapseDomain), possessive-s / definite-article suffix.
//
// Solution: add a host-normalization + similarity step that recognises same-entity
// variants while keeping real misattributions (aggregators, directories,
// municipalities) blocked. The denylist below ensures known aggregator labels
// are NEVER coerced to coherent by the new rules.

// Minimal RFC-3492 Bootstring decoder — decodes a single `xn--` ACE label to
// the unicode string it encodes. Only the label (without the `xn--` prefix) is
// passed in. Avoids the deprecated `node:punycode` module.
export function decodePunycodeLabel(label: string): string {
  if (!label.startsWith("xn--")) return label;
  const BASE = 36, TMIN = 1, TMAX = 26, SKEW = 38, DAMP = 700;
  const INITIAL_BIAS = 72, INITIAL_N = 128;
  const input = label.slice(4); // strip "xn--"
  const output: number[] = [];
  let n = INITIAL_N, idx = 0, bias = INITIAL_BIAS;
  const dash = input.lastIndexOf("-");
  if (dash > 0) {
    for (let j = 0; j < dash; j++) output.push(input.charCodeAt(j));
  }
  let pos = dash > 0 ? dash + 1 : 0;
  const decodeDigit = (cp: number): number =>
    cp - 48 < 10 ? cp - 22 : cp - 65 < 26 ? cp - 65 : cp - 97 < 26 ? cp - 97 : BASE;
  const adaptBias = (delta: number, numPoints: number, first: boolean): number => {
    delta = first ? Math.floor(delta / DAMP) : delta >> 1;
    delta += Math.floor(delta / numPoints);
    let k = 0;
    while (delta > ((BASE - TMIN) * TMAX) >> 1) { delta = Math.floor(delta / (BASE - TMIN)); k += BASE; }
    return Math.floor(k + (BASE - TMIN + 1) * delta / (delta + SKEW));
  };
  while (pos < input.length) {
    const oldi = idx; let w = 1;
    for (let k = BASE; ; k += BASE) {
      if (pos >= input.length) return label; // malformed/truncated — fail safe
      const digit = decodeDigit(input.charCodeAt(pos++));
      idx += digit * w;
      const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
      if (digit < t) break;
      w *= BASE - t;
    }
    const out = output.length + 1;
    bias = adaptBias(idx - oldi, out, oldi === 0);
    n += Math.floor(idx / out);
    idx %= out;
    output.splice(idx, 0, n);
    idx++;
  }
  try { return String.fromCodePoint(...output); } catch { return label; }
}

// Transliterate Norwegian/Nordic unicode characters to their ASCII equivalents.
// Handles both directions of the common mappings used by Norwegian domain registrants:
//   æ → ae   ø → oe   å → aa
// (ø→o is not applied globally as it can cause spurious collapses)
export function transliterateNorwegian(s: string): string {
  return s
    .replace(/æ/g, "ae")
    .replace(/ø/g, "oe")
    .replace(/å/g, "aa");
}

// Compute the normalized brand token for similarity comparison.
// Steps: decode IDN label → transliterate Norwegian → strip hyphens →
// collapse double-a (aa→a) to unify å→aa vs å→a variants → lowercase.
// Input: a registrable-domain string like "xn--strehonning-98a.no" or "aakre-gard.no".
function normalizedBrandToken(root: string): string {
  const firstLabel = root.split(".")[0] ?? root;
  // Decode punycode if this label uses ACE encoding
  const unicode = decodePunycodeLabel(firstLabel);
  // Strip hyphens, lowercase
  let token = unicode.replace(/-/g, "").toLowerCase();
  // Transliterate Norwegian unicode → ASCII
  token = transliterateNorwegian(token);
  // Normalize double-a to single-a: catches "åkre→aakre" vs "åkre→akre" variants.
  // Limited to 'aa' sequences (not 'aaa') to avoid over-collapsing.
  token = token.replace(/(?<!a)aa(?!a)/g, "a");
  return token;
}

// Levenshtein edit distance (character-level), bounded to avoid O(n²) on long strings.
function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length > 40 || b.length > 40) return Infinity; // safety guard
  const m = a.length, n = b.length;
  // Use a rolling two-row DP for space efficiency
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i, ...Array(n).fill(0)];
    for (let j = 1; j <= n; j++) {
      curr[j] = a[i - 1] === b[j - 1]
        ? prev[j - 1]!
        : 1 + Math.min(prev[j]!, curr[j - 1]!, prev[j - 1]!);
    }
    prev = curr;
  }
  return prev[n]!;
}

// Aggregator / directory / municipality labels that must NEVER be coerced
// coherent by the new normalization-similarity rules, even if their normalized
// token happens to be close to a legitimate brand token. This is a defence-in-
// depth guard: the registrable-domain mismatch check already catches most of
// these, but belt-and-suspenders protection is warranted here.
const SIMILARITY_DENYLIST: ReadonlySet<string> = new Set([
  // Social / travel aggregators
  "yelp", "facebook", "instagram", "gettyourguide", "tripadvisor",
  "airbnb", "booking", "visitnorway", "visitnorwayno",
  // Norwegian directories / platforms
  "rettfrabonden", "bondensmarked", "bondensmarkedtroms", "lokalmat",
  "lokalmaten", "hanen", "rekonorge", "rekoring", "reko",
  "kortreist", "kortreistmat", "mathallenoslo", "godtlokalt",
  "selvplukk", "rensmak", "ostelandet", "siderlandet", "siderruta",
  "gronnguidetrondheim", "dehistoriske", "compassgroup",
  // Municipality / government
  "kommune", "statsforvalteren", "fylkeskommune",
  // Cooperatives / retailers
  "coop", "kiwi", "rema", "rema1000", "meny", "extra",
]);

// Return true when two normalized brand tokens are same-entity variants.
// Criteria (applied after denylist guard):
//   1. Exact match after normalization (catches IDN/punycode + transliteration variants)
//   2. One token is a substring of the other, both tokens ≥4 chars
//      (catches brand+suffix like kaffebrenneriet vs kaffebrenneriet-pv,
//       or eidsmo vs eidsmokjott — same Eidsmo company, different domains)
//   3. Edit distance ≤ 2, both tokens ≥6 chars
//      (catches single-char transliteration residuals like kraneskjokken vs kranekjokken,
//       bringebarlandet vs bringebaerlandet — the ae vs aer variant)
function brandTokensSimilar(ta: string, tb: string): boolean {
  if (!ta || !tb) return false;
  // Denylist: known aggregator / directory / municipality tokens must never be
  // coerced coherent by these rules (belt-and-suspenders on top of the
  // registrable-domain mismatch check that already blocks these).
  if (SIMILARITY_DENYLIST.has(ta) || SIMILARITY_DENYLIST.has(tb)) return false;
  // Generic domain stems (from GENERIC_DOMAIN_LABELS) must also not be coerced
  // coherent — two different producers can each own gard.no and gard.com.
  // (PR-129 already blocks this in the registrableLabel path; guard here too.)
  if (GENERIC_DOMAIN_LABELS.has(ta) || GENERIC_DOMAIN_LABELS.has(tb)) return false;
  // Short tokens (< 6 chars) risk false-positive collapses — e.g. "mat", "gard",
  // "fisk" — skip all similarity rules for them.
  if (ta.length < 6 || tb.length < 6) return false;
  if (ta === tb) return true;
  // Substring: one token wholly contains the other (brand + suffix / compound).
  // Both must be >= 4 chars (already satisfied by the len-6 guard above).
  if (ta.includes(tb) || tb.includes(ta)) return true;
  // Edit distance: normalisation residuals (ae/a variants, possessive-s, etc.).
  if (levenshteinDistance(ta, tb) <= 2) return true;
  return false;
}

export function domainsEquivalent(a: string, b: string): boolean {
  if (a === b) return true;
  if (collapseDomain(a) === collapseDomain(b)) return true;
  // PR-129: cross-TLD same-brand equality. A producer using the same brand on a
  // different TLD (vesteraalens.no website vs post@vesteraalens.com email;
  // teksloseafood.no/.com) is the SAME company — these were stuck in
  // review_required as domain-coherence false positives. We treat the registrable
  // LABELS as equal only when they are identical AND distinctive (length >= 4),
  // so genuinely different companies (eidsmokjott.no vs slakthuset.no — the
  // Eidsmo contamination case) stay gated, and short generic labels
  // (mat.no vs mat.com) are NOT collapsed.
  const la = registrableLabel(a);
  const lb = registrableLabel(b);
  // Require an identical, distinctive label (>=6 chars) that is NOT a generic
  // local-food common noun — two different producers can each own e.g. gard.no
  // and gard.com, so generic stems must NOT collapse across TLDs (PR-129 review).
  if (la.length >= 6 && la === lb && !GENERIC_DOMAIN_LABELS.has(la)) return true;
  // orch-PR-20260613: Norwegian-variant / IDN-variant same-entity check.
  // After all exact/hyphen/TLD equivalences have been tried, compute the
  // normalised brand tokens (IDN-decoded, Norwegian-transliterated, aa-collapsed)
  // and apply the similarity rules. Genuine misattributions stay incoherent
  // because their brand tokens are far apart and not on the denylist.
  if (brandTokensSimilar(normalizedBrandToken(a), normalizedBrandToken(b))) return true;
  return false;
}

// Generic local-food / geography stems that are too common to treat as a unique
// brand across TLDs. Stored hyphen-stripped + lowercase (registrableLabel form).
const GENERIC_DOMAIN_LABELS: ReadonlySet<string> = new Set([
  "lokalmat", "kortreist", "kortreistmat", "produsent", "produsenter",
  "gardsmat", "gaardsmat", "bondensmarked", "bondemat", "norskmat",
  "bakeri", "bakeriet", "ysteri", "ysteriet", "bryggeri", "bryggeriet",
  "gartneri", "slakteri", "honning", "frukthage", "fiskemat", "sjomat",
  "kjottmat", "spekemat", "okologisk", "naturmat", "fjordmat", "fjellmat",
  // PR-129 review round 2 — compound generic food/geo stems that can collide
  // across TLDs between unrelated producers (false-positive direction).
  "fjordlaks", "fjellaks", "sjokolade", "villsau", "reinsdyr", "fjordrein",
  "gardsbakeri", "gardsysteri", "gardsost", "gardsmeieri", "bondegard",
  "fjellgard", "ostegard", "seterhonning", "gardshonning", "fjordfisk",
  "lokalmaten", "kortreistmat", "andelslandbruk", "selvplukk",
  // Norwegian geographic region stems — must NOT collapse unrelated entities sharing a region name
  "lofoten", "hardanger", "valdres", "setesdal", "sunnmore",
  "nordland", "telemark", "vestland", "trondelag", "sorlandet",
  "finnmark", "gudbrandsdalen",
]);

// ─── Homepage-email acceptance gate (orch-PR-20260614-7) ─────────────────────
//
// Decides whether an email address extracted from a producer's OWN verified
// website should be accepted as that producer's contact email.
//
// Rule (applied during homepage-provenance enrichment, NOT domain-coherence):
//   ACCEPT iff:
//     (a) emailRoot === siteRoot  (own branded domain)
//       OR
//     (b) emailRoot is in FREE_MAIL_DOMAINS  (personal/ISP mailbox — normal for
//         small Norwegian producers)
//   AND
//     (c) isKnownDirectoryHost(emailRoot) === false
//         (never accept an aggregator/market/directory address such as
//          post@bondensmarked.no or post@hanen.no regardless of (a)/(b))
//
// The guard keeps the Eidsmo/Heimstølen distributor-contamination case blocked
// because a different-company non-free-mail domain satisfies neither (a) nor (b).
//
// siteUrl may be a full URL or a bare hostname — parsed the same way as
// agents.url in domainCoherenceCheck.
export function isAcceptableHomepageEmail(email: string, siteUrl: string): boolean {
  if (!email || !email.includes("@")) return false;
  const emailHost = hostFromEmail(email);
  if (!emailHost) return false;
  const emailRoot = registrableDomain(emailHost);

  // (c) Never accept known aggregator/directory addresses.
  if (isKnownDirectoryHost(emailRoot)) return false;

  const siteHost = hostFromUrlLike(siteUrl);
  const siteRoot = siteHost ? registrableDomain(siteHost) : null;

  // (a) Own domain match.
  if (siteRoot && emailRoot === siteRoot) return true;

  // (b) Personal/ISP freemail — producer's own mailbox, not a company domain.
  if (FREE_MAIL_DOMAINS.includes(emailRoot)) return true;

  // Otherwise: different real company domain — reject.
  return false;
}

// ─── Slice 3b (dev-request 2026-07-15-gate-integrity-unverified-agent-bypass) ─
//
// Field-agnostic homepage-evidence check. Generalizes the inline check that
// used to live only in lokal-agent-verifier.ts's Guard #3
// (email_ownership_unproven): true when `records` (a field_provenance[field]
// value — array, legacy single-object, or missing/unknown) contains a
// `source_type: "homepage"` record whose value matches `value` exactly,
// case-insensitive/trimmed. Field-agnostic — callers pass whichever field's
// provenance records they want checked (email / phone / address / …).
// Inlines the same legacy-shape coercion `coerceFieldRecords` in
// lokal-agent-verifier.ts performs, so callers don't need their own
// coercion step.
//
// review fix-up (2026-07-18, follow-up to slice 3b): `field_provenance` is
// APPEND-ONLY (mergeFieldProvenance in admin-knowledge.ts dedupes on
// `${source_type}::${value}` but never drops/invalidates old records when
// agents.url later changes). A homepage record proves the value was once
// published on *some* page fetched at `rec.source_url` — NOT that it was
// published on the site the caller is validating THIS agent against right
// now. Without binding to `rec.source_url`, a stale homepage record from
// when agents.url was correct can wrongly rescue coherence after agents.url
// is later corrupted/scrambled to a different entity's host (the exact
// Solheim/Bi1-class circular-scramble incident this gate exists to catch).
// So: the record only counts when `rec.source_url`'s host is equivalent to
// `expectedHost` (the host the caller is trying to anchor identity to).
// Fail CLOSED — missing/unparseable source_url, or missing/empty
// expectedHost, means the record does NOT satisfy the check. This is a
// security-relevant gate, not a UX nicety.
export function hasHomepageEvidence(
  records: ProvenanceRecord[] | ProvenanceRecord | unknown,
  value: string | null | undefined,
  expectedHost: string | null
): boolean {
  if (!value) return false;
  const target = value.trim().toLowerCase();
  if (!target) return false;
  if (!expectedHost || !expectedHost.trim()) return false;
  const expectedRoot = registrableDomain(expectedHost.trim().toLowerCase());

  let arr: ProvenanceRecord[];
  if (!records) {
    arr = [];
  } else if (Array.isArray(records)) {
    arr = records as ProvenanceRecord[];
  } else if (typeof records === "object") {
    arr = [records as ProvenanceRecord];
  } else {
    arr = [];
  }

  return arr.some((rec) => {
    if (!rec || typeof rec !== "object") return false;
    if (rec.source_type !== "homepage") return false;
    if (typeof rec.value !== "string" || rec.value.trim().toLowerCase() !== target) return false;
    // Fail closed: source_url must be present and parse to a host equivalent
    // to expectedHost. A record with no source_url (or one that fails to
    // parse) does not satisfy the check.
    if (typeof rec.source_url !== "string" || !rec.source_url.trim()) return false;
    const recHost = hostFromUrlLike(rec.source_url);
    if (!recHost) return false;
    const recRoot = registrableDomain(recHost);
    return domainsEquivalent(recRoot, expectedRoot);
  });
}

export function domainCoherenceCheck(
  agentUrl: string | null | undefined,
  knowledgeWebsite: string | null | undefined,
  knowledgeEmail: string | null | undefined,
  opts?: {
    fieldProvenance?: Record<string, ProvenanceRecord[] | ProvenanceRecord | unknown>;
    knowledgePhone?: string | null;
    knowledgeAddress?: string | null;
  }
): DomainCoherenceResult {
  // No agent URL → nothing to validate against; do not penalize.
  if (!agentUrl || !agentUrl.trim()) return { coherent: true };

  const agentHost = hostFromUrlLike(agentUrl);
  if (!agentHost) return { coherent: true };
  const agentRoot = registrableDomain(agentHost);

  const websiteHost = knowledgeWebsite && knowledgeWebsite.trim()
    ? hostFromUrlLike(knowledgeWebsite)
    : null;
  const emailHost = knowledgeEmail && knowledgeEmail.trim() && knowledgeEmail.includes("@")
    ? hostFromEmail(knowledgeEmail)
    : null;

  // Slice 3b: a homepage-proven contact value (email, phone, or address —
  // field_provenance record with source_type:"homepage" whose value matches
  // the corresponding knowledge.* value exactly, case-insensitive/trimmed)
  // rescues coherence even when agents.url's host differs from
  // knowledge.website/knowledge.email's host (the post@b1.no vs bi1.no
  // class — same evidentiary bar as Guard #3's email-ownership check, just
  // widened to anchor identity too). Omitting `opts` reproduces today's
  // exact behavior — this is always false when opts is undefined.
  const fieldProvenance = opts?.fieldProvenance;
  // review fix-up (2026-07-18): the rescue must be bound to the CURRENT
  // agentUrl's host (agentRoot), not just to a value match — otherwise a
  // stale homepage record from before agents.url was corrupted can rescue
  // coherence against the new, wrong host. See hasHomepageEvidence's
  // doc-comment.
  const homepageEvidenceAnchors = !!fieldProvenance && (
    hasHomepageEvidence(fieldProvenance.email, knowledgeEmail, agentRoot) ||
    hasHomepageEvidence(fieldProvenance.phone, opts?.knowledgePhone, agentRoot) ||
    hasHomepageEvidence(fieldProvenance.address, opts?.knowledgeAddress, agentRoot)
  );

  // Directory-host bypass: if agents.url points at a known directory/aggregator
  // (Hanen, Lokalmat, Brreg, …), it cannot be used as the entity-truth signal.
  // Trust knowledge.website / knowledge.email instead and return coherent.
  if (isKnownDirectoryHost(agentRoot)) {
    return {
      coherent: true,
      reason: undefined,
      agentHost,
      knowledgeWebsiteHost: websiteHost ?? undefined,
      knowledgeEmailHost: emailHost ?? undefined,
    };
  }

  // Website check (stronger signal — checked first so it takes precedence).
  if (websiteHost) {
    const websiteRoot = registrableDomain(websiteHost);
    if (!domainsEquivalent(websiteRoot, agentRoot)) {
      // orch-PR-20260614-1 (Option A / email-anchor): website-host mismatch is
      // non-blocking when the contact email host is equivalent to the agent host
      // (the deliverable contact confirms identity). Eidsmo-type cases (email host
      // != agent host) stay blocked.
      //
      // Real false-positive examples rescued by this rule:
      //   Gangstad Gårdsysteri: agent=ysteri.no, website=gangstad.no, email=post@ysteri.no
      //   Macks Ølbryggeri:     agent=mack.no,   website=mfrp.no,     email=kontakt@mack.no
      //   Domstein Sjømat:      agent=domstein.no,website=enghav.no,   email=post@domstein.no
      //
      // Must NOT rescue Eidsmo contamination:
      //   agent=eidsmokjott.no, website=slakthuset.no, email=post@slakthuset.no
      //   → email host (slakthuset.no) != agent host → no rescue → stays blocked.
      const emailAnchorsSite =
        emailHost !== null &&
        !FREE_MAIL_DOMAINS.includes(emailHost) &&
        domainsEquivalent(registrableDomain(emailHost), agentRoot);
      if (!emailAnchorsSite && !homepageEvidenceAnchors) {
        return {
          coherent: false,
          reason: `knowledge.website host ${websiteHost} != agents.url host ${agentHost}`,
          agentHost,
          knowledgeWebsiteHost: websiteHost,
          knowledgeEmailHost: emailHost ?? undefined,
        };
      }
      // Email anchors the agent identity — fall through to the email check below,
      // which will confirm consistency and return coherent: true.
    }
  }

  // Email check — free-mail domains get a pass (personal address, not a
  // distributor-misattribution signal). Placeholder/template sentinel
  // domains (dev-request 2026-06-30-open-stuck-verification-bucket,
  // 2026-07-12 slice) get the same pass: "info@domain.com" is boilerplate
  // contact-form residue, not a second entity's real mailbox.
  if (emailHost) {
    if (!FREE_MAIL_DOMAINS.includes(emailHost) && !PLACEHOLDER_EMAIL_DOMAINS.includes(emailHost)) {
      const emailRoot = registrableDomain(emailHost);
      if (!domainsEquivalent(emailRoot, agentRoot) && !homepageEvidenceAnchors) {
        return {
          coherent: false,
          reason: `knowledge.email host ${emailHost} != agents.url host ${agentHost}`,
          agentHost,
          knowledgeWebsiteHost: websiteHost ?? undefined,
          knowledgeEmailHost: emailHost,
        };
      }
    }
  }

  return {
    coherent: true,
    agentHost,
    knowledgeWebsiteHost: websiteHost ?? undefined,
    knowledgeEmailHost: emailHost ?? undefined,
  };
}

// ─── Migration helper: coerce field_provenance from legacy single-record shape ─
// Used in the DB migration at boot time (see init.ts).
// Exported so tests can exercise the transformation directly.
export function coerceProvenanceToArrayShape(
  raw: Record<string, unknown>
): Record<string, ProvenanceRecord[]> {
  const result: Record<string, ProvenanceRecord[]> = {};
  for (const [field, val] of Object.entries(raw)) {
    if (Array.isArray(val)) {
      result[field] = val as ProvenanceRecord[];
    } else if (val && typeof val === "object") {
      // Single-record legacy shape → wrap in array
      result[field] = [val as ProvenanceRecord];
    }
    // null / primitive / undefined → skip (treated as [] by crossSourceAgreement)
  }
  return result;
}

// ─── Guard #1 — website-ownership name-match (orchestrator-pr-16) ─────────────
//
// The wrong-entity fix. When the pipeline extracts contact/about data from a
// producer's homepage, it currently trusts whatever site is stored as the
// producer's own (recording Tier-A `homepage` provenance). That is how
// "Grette Andelslandbruk" ended up anchored to grettegaard.no — which is a
// DIFFERENT business (Grette *Gård*). Before trusting a fetched page as the
// producer's own site we require the producer's name to actually be reflected
// by the page/host.
//
// ── The Grette-vs-Lega discriminator (read carefully) ────────────────────────
// A bare name-stem match is NOT enough, because two unrelated businesses can
// share a surname/place stem:
//   • "Grette Andelslandbruk" → grettegaard.no  (Grette *Gård*) — WRONG entity,
//     yet the stem "grette" appears both in the domain label ("grettegaard")
//     AND on the page (it's literally Grette Gård's site). A stem check alone
//     would WRONGLY accept it.
//   • "Lega — Rauland" → lega.no  (their real site) — CORRECT, stem "lega" is
//     the whole domain label.
//
// CALIBRATION (orchestrator-pr-16 review): the discriminator is the DISTINCTIVE
// SPECIALIST token, NOT any business-type token. The "gård" family (gard, gaard,
// gardsmat, mat, frukt, bruk, …) is NON-distinctive — practically every Norwegian
// farm domain can legitimately carry it — so a leftover gård-family token must
// NEVER be read as "different entity-type". Treating it as a contradiction was
// wrongly quarantining the very common <navn>gard.no pattern (Sætre@satregard.no,
// Brekke@brekkegard.no, Moen@moengard.no, Bjørke Frukt@bjorkegard.no, …). Only the
// RARE specialist tokens (ysteri, meieri, bakeri, bryggeri, brenneri, slakteri,
// gartneri, andelslandbruk, vingård, kjøtt, fisk, sjokolade, kafe, kro) discriminate.
//   grettegaard = "grette" + "gaard": "gaard" is gård-family (benign), so the
//     HOST no longer contradicts. But the producer's NAME carries the distinctive
//     "andelslandbruk", which appears in neither the domain nor the page → the
//     name-driven specialist check fires → ownership UNVERIFIED (still caught).
//   lega = "lega" with no leftover at all → label fully explained → confirmed.
//   satregard = "satre"/"saetre" + "gaard": leftover is benign gård-family, the
//     name carries NO distinctive token → confirmed (no longer over-gated).
//
// Exact rule implemented by pageMentionsProducer(producerName, signals):
//   stems       = identity tokens (≥4-char, accent-stripped, stopwords removed)
//   nameTokens  = all ≥3-char name tokens (incl. business-type words)
//   1. DISTINCTIVE-SPECIALIST check (name-driven): if the NAME carries one or
//      more distinctive specialist tokens, EACH must appear in the domain label
//      OR the page text, AND the domain must not carry a DIFFERENT distinctive
//      token. If violated → UNVERIFIED (Grette Andelslandbruk; Vik Ysteri @
//      vikbakeri.no). gård-family tokens are NOT in this set, so plainly-named
//      farms are never flagged here.
//   2. If there are no usable stems → return true (conservative; the distinctive
//      check above, if any, already ran — e.g. "Vik Ysteri" with empty stems is
//      still evaluated by step 1).
//   3. HOST check: take the registrable label, greedily remove every stem
//      occurrence, classify the leftover:
//        - leftover empty / only tiny (<3) fragments        → host CONFIRMS.
//        - leftover is a DISTINCTIVE specialist word the name does NOT carry
//                                                            → host CONTRADICTS.
//        - a stem appeared AND every leftover frag is benign gård-family
//                                                            → host CONFIRMS.
//        - any other leftover                               → INCONCLUSIVE.
//   4. PAGE-TEXT check: a stem appears as a whole word in the page text.
//        - Accept UNLESS the host CONTRADICTS (a different distinctive domain).
//   Result: confirmed iff step 1 passes AND (host CONFIRMS, OR page-text stem
//   hit AND host does not CONTRADICT).
//
// This is intentionally simple and advisory: when it returns false the caller
// records the website ownership as `unverified` (omits the Tier-A homepage
// provenance) so the verifier quarantines the agent from the pool — it never
// deletes the producer or blocks contactability.


// Local producer-name stemmer (kept dependency-free so cross-source-validator
// does not import search-enrich, which already imports FROM this module).
// Aligned with search-enrich.nameStems: lowercase → accent-strip → split on
// non-alphanumerics → drop generic business/legal stopwords → keep tokens
// length >= 4, plus a trailing-'s'-stripped (genitive) variant.
//   "Grette Andelslandbruk" → ["grette"]   (andelslandbruk is a stopword)
//   "Lega — Rauland"        → ["lega", "rauland"]
//   "Nalums Gardsbutikk"    → ["nalums", "nalum"]
const NAME_STEM_STOPWORDS: ReadonlySet<string> = new Set([
  "gard", "gaard", "gardsbutikk", "gaardsbutikk",
  "as", "sa", "og", "the", "ad", "da",
  // business-type / legal-form words carry no entity identity for a stem.
  "andelslandbruk", "ysteri", "ysteriet", "bakeri", "bakeriet",
  "bryggeri", "bryggeriet", "gartneri", "meieri", "meieriet",
  "samvirke", "kooperativ",
]);

function producerNameStems(name: string): string[] {
  if (!name) return [];
  const lowered = stripAccentsLocal(name.toLowerCase());
  const rawTokens = lowered.split(/[^a-z0-9]+/).filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of rawTokens) {
    if (NAME_STEM_STOPWORDS.has(tok)) continue;
    if (tok.length < 4) continue;
    if (!seen.has(tok)) { seen.add(tok); out.push(tok); }
    if (tok.endsWith("s")) {
      const stripped = tok.slice(0, -1);
      if (stripped.length >= 3 && !seen.has(stripped)) { seen.add(stripped); out.push(stripped); }
    }
  }
  return out;
}

// Business-type / legal-form tokens that commonly appear in Norwegian producer
// domains and names. Stored accent-stripped + lowercase.
//
// CALIBRATION (orchestrator-pr-16 review): these tokens split into two classes
// by how much entity-type signal a *domain leftover* actually carries. The
// "gård" family is NON-distinctive — practically every Norwegian farm domain
// can legitimately contain it (<navn>gard.no, <navn>gardsmat.no, …), so a
// leftover from that family must NEVER be read as "different entity-type". Only
// the RARE specialist tokens (ysteri, bakeri, …) are discriminating enough that
// a domain carrying one the producer's own name lacks signals a wrong entity.
//
// BENIGN (gård-family) — NON-distinctive, never a contradiction on its own. A
// leftover domain fragment from this set is fully expected on a farm's own site
// and must NOT downgrade ownership.
export const BENIGN_BUSINESS_TOKENS: ReadonlySet<string> = new Set([
  "gard", "gaard", "gards", "gaards",
  "gardsmat", "gaardsmat", "gardsutsalg", "gaardsutsalg",
  "mat", "frukt", "bruk",
]);

// DISTINCTIVE specialist tokens — discriminating. When the producer's OWN name
// carries one of these but the domain (and page) does not — or the domain
// carries a DIFFERENT one — the site plausibly belongs to a different entity.
export const DISTINCTIVE_SPECIALIST_TOKENS: ReadonlySet<string> = new Set([
  "ysteri", "ysteriet", "meieri", "meieriet",
  "bakeri", "bakeriet", "bryggeri", "bryggeriet",
  "brenneri", "brenneriet", "slakteri", "gartneri",
  "andelslandbruk", "vingard", "vingaard",
  "kjott", "fisk", "sjokolade", "kafe", "kro",
  // PR-A (2026-06-16): added distinctions behind today's WRONG-business-type
  // complaints, where google_places mislabelled the producer's own type:
  //   - "besøkshage" (a visiting garden / pick-your-own) ≠ "hagekonsulent"
  //     (a garden-consultancy service). Ingunnshage is a besøkshage.
  //   - "andelslandbruk" (CSA — community-supported vegetable farming) ≠ a
  //     meat ("kjøtt") producer. Grette is an andelslandbruk.
  "besokshage", "hagekonsulent",
]);

// Helper predicates (compare under aa-collapse so "gaard" ≡ "gård"→"gard").
function isBenignBusinessToken(tok: string): boolean {
  return BENIGN_BUSINESS_TOKENS.has(tok) || BENIGN_BUSINESS_TOKENS.has(collapseAa(tok));
}
function isDistinctiveSpecialistToken(tok: string): boolean {
  return DISTINCTIVE_SPECIALIST_TOKENS.has(tok) || DISTINCTIVE_SPECIALIST_TOKENS.has(collapseAa(tok));
}

// Same accent-stripping the existing name/email matchers use (search-enrich's
// stripNorwegianAccents is not exported, so we keep a local copy aligned with
// it: å→a, æ→ae, ø→o, plus NFD diacritic strip).
function stripAccentsLocal(s: string): string {
  return s
    .replace(/å/g, "a").replace(/Å/g, "a")
    .replace(/æ/g, "ae").replace(/Æ/g, "ae")
    .replace(/ø/g, "o").replace(/Ø/g, "o")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

// Collapse the "aa" digraph to a single "a" so the two common ASCII renderings
// of Norwegian "å" compare equal: domain "grettegaard" vs name "Grette Gård"
// (→ "gard"), "aakre" vs "akre", etc. Limited to 'aa' (not 'aaa') to avoid
// over-collapsing. Mirrors normalizedBrandToken's aa-normalization.
function collapseAa(s: string): string {
  return s.replace(/(?<!a)aa(?!a)/g, "a");
}

// All accent-stripped name tokens (length >= 3), INCLUDING business-type/legal
// words — used to know which business-type word (if any) the producer's name
// itself carries, so "Grette Gård" + gard.no is NOT contradicted while
// "Grette Andelslandbruk" + grettegaard.no IS.
function allNameTokens(name: string): Set<string> {
  const lowered = stripAccentsLocal((name || "").toLowerCase());
  const toks = lowered.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  const out = new Set<string>();
  for (const t of toks) {
    out.add(t);
    out.add(collapseAa(t)); // gard ≡ gaard, akre ≡ aakre
  }
  return out;
}

type HostOwnership = "confirms" | "contradicts" | "inconclusive";

// Classify what the registrable host label tells us about ownership.
function classifyHost(
  host: string | null | undefined,
  stems: string[],
  nameTokens: Set<string>
): HostOwnership {
  if (!host || !host.trim()) return "inconclusive";
  const parsed = hostFromUrlLike(host);
  if (!parsed) return "inconclusive";
  // Derive the registrable label on the SAME normalization ground as the stems:
  // IDN-decode (punycode -> unicode), accent-strip, drop hyphens, lowercase.
  // This lets us subtract the (accent-stripped) producer stems from the label
  // and inspect what business-type word, if any, is left over.
  const root = registrableDomain(parsed);
  const label = stripAccentsLocal(decodePunycodeLabel(root.split(".")[0] ?? root))
    .replace(/-/g, "")
    .toLowerCase();
  if (!label) return "inconclusive";

  // Greedily remove every stem occurrence from the label.
  let leftover = label;
  for (const st of stems) {
    if (!st) continue;
    // remove all occurrences of the stem
    leftover = leftover.split(st).join(" ");
  }
  // Split leftover into fragments; drop tiny (<3) noise fragments.
  const frags = leftover.split(/[^a-z0-9]+/).filter((f) => f.length >= 3);

  const anyStemInLabel = stems.some((st) => st && label.includes(st));

  if (frags.length === 0) {
    // Nothing meaningful left → label is fully explained by the producer name.
    // But only COUNT as confirms if at least one stem actually appeared in the
    // label (avoid vacuously confirming a label that shares no stem at all).
    return anyStemInLabel ? "confirms" : "inconclusive";
  }

  // Leftover fragments exist. CALIBRATION (orchestrator-pr-16 review): only a
  // DISTINCTIVE specialist leftover that the producer's OWN name does not carry
  // signals a different entity-type → contradiction (e.g. domain advertises
  // "bakeri" but the name is a "ysteri"). The gård-family (gard/gaard/gardsmat/
  // mat/frukt/…) is NON-distinctive: practically every farm domain carries it,
  // so it must NEVER contradict — that was over-gating plainly-named farms on
  // <navn>gard.no (Sætre/Brekke/Moen/Bjørke). Compare under aa-collapse so
  // "gaard" (domain) and "gard" (name) are the same token.
  for (const f of frags) {
    const fc = collapseAa(f);
    const inOwnName = nameTokens.has(f) || nameTokens.has(fc);
    if (isDistinctiveSpecialistToken(f) && !inOwnName) {
      return "contradicts";
    }
  }

  // No distinctive contradiction. If a stem actually appeared in the label AND
  // every leftover fragment is a benign gård-family token, the label is fully
  // explained by "<producer> + gård-family" → host CONFIRMS ownership (this is
  // the Sætre/Brekke/Moen/Bjørke <navn>gard.no pattern, even domain-only).
  if (anyStemInLabel && frags.every((f) => isBenignBusinessToken(f))) {
    return "confirms";
  }

  // Otherwise inconclusive (leftover is some other word — e.g. a region the
  // page-text check can still confirm via a stem hit).
  return "inconclusive";
}

export interface PageMentionSignals {
  /** Visible page text (title + h1 + body) fetched from the candidate site. */
  pageText?: string | null;
  /** The candidate site host or URL (e.g. "grettegaard.no" or full URL). */
  host?: string | null;
}

/**
 * Guard #1 — does this page/host plausibly belong to `producerName`?
 *
 * Returns true when ownership is CONFIRMED (safe to record a Tier-A `homepage`
 * source), false when it is UNVERIFIED (caller should mark website ownership
 * unverified / omit the homepage provenance so the verifier quarantines it).
 *
 * PURE. Conservative: unknown/unjudgeable inputs return true (never downgrade
 * a producer we cannot evaluate). See the module header for the full rule and
 * the Grette-vs-Lega discriminator.
 */
export function pageMentionsProducer(
  producerName: string,
  signals: PageMentionSignals | string
): boolean {
  // Convenience: a bare string is treated as page text.
  const sig: PageMentionSignals =
    typeof signals === "string" ? { pageText: signals } : (signals || {});

  const stems = producerNameStems(producerName);
  const nameTokens = allNameTokens(producerName);

  // Normalised domain label (IDN-decode → accent-strip → drop hyphens), aligned
  // with classifyHost, so distinctive-token substring checks see the same text.
  const hostLabel = registrableLabelOf(sig.host);
  // Normalised page-text haystack (accent-stripped, aa-collapsed) for token
  // membership checks.
  const pageHayC =
    sig.pageText && sig.pageText.trim()
      ? collapseAa(stripAccentsLocal(sig.pageText.toLowerCase()))
      : "";
  const hostLabelC = collapseAa(hostLabel);

  // ── DISTINCTIVE-SPECIALIST LAYER (orchestrator-pr-16 calibration) ──────────
  // The ONLY name-driven contradiction. If the producer's NAME carries a
  // distinctive specialist token (ysteri/bakeri/bryggeri/andelslandbruk/…), the
  // site must reflect that specialty: the token must appear in the domain OR the
  // page text, and the domain must NOT advertise a DIFFERENT distinctive token.
  // Otherwise the page plausibly belongs to a different entity → UNVERIFIED.
  //   • Grette Andelslandbruk @ grettegaard.no — "andelslandbruk" is in neither
  //     the domain nor the page → UNVERIFIED (still caught).
  //   • Vik Ysteri @ vikbakeri.no — domain carries a DIFFERENT distinctive token
  //     ("bakeri" ≠ "ysteri") → UNVERIFIED.
  // The gård-family is NOT in the distinctive set, so plainly-named farms on
  // <navn>gard.no are never flagged here.
  const nameDistinctive = new Set<string>();
  for (const t of nameTokens) {
    const tc = collapseAa(t);
    if (isDistinctiveSpecialistToken(t)) nameDistinctive.add(tc);
  }
  if (nameDistinctive.size > 0) {
    const labelDistinctive: string[] = [];
    for (const d of DISTINCTIVE_SPECIALIST_TOKENS) {
      if (hostLabelC.includes(d)) labelDistinctive.push(d);
    }
    for (const d of nameDistinctive) {
      const inDomain = hostLabelC.includes(d);
      const inPage = pageHayC.includes(d);
      const domainHasDifferent = labelDistinctive.some((x) => x !== d);
      if ((!inDomain && !inPage) || domainHasDifferent) {
        return false; // ownership UNVERIFIED — specialist mismatch.
      }
    }
  }

  if (stems.length === 0) {
    // No usable identity stem (e.g. name is only "Gård AS"). The distinctive
    // layer above (if any) already passed → cannot judge further, be
    // conservative and never downgrade what we can't read.
    return true;
  }

  const hostVerdict = classifyHost(sig.host, stems, nameTokens);

  if (hostVerdict === "confirms") return true;

  // Page-text whole-word stem hit.
  let pageHasStem = false;
  if (sig.pageText && sig.pageText.trim()) {
    const hay = stripAccentsLocal(sig.pageText.toLowerCase());
    pageHasStem = stems.some((st) => {
      if (!st) return false;
      // whole-word-ish match: stem bounded by non-alphanumerics or string ends.
      const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(st)}([^a-z0-9]|$)`);
      return re.test(hay);
    });
  }

  if (pageHasStem && hostVerdict !== "contradicts") return true;

  // Either no stem on the page, or the host actively contradicts (a different
  // DISTINCTIVE specialist domain) and only a shared bare stem appears →
  // UNVERIFIED.
  return false;
}

// Registrable label of a host/URL, normalised identically to classifyHost:
// IDN-decode (punycode -> unicode), accent-strip, drop hyphens, lowercase.
// Returns "" when the host is missing/unparseable.
function registrableLabelOf(host: string | null | undefined): string {
  if (!host || !host.trim()) return "";
  const parsed = hostFromUrlLike(host);
  if (!parsed) return "";
  const root = registrableDomain(parsed);
  return stripAccentsLocal(decodePunycodeLabel(root.split(".")[0] ?? root))
    .replace(/-/g, "")
    .toLowerCase();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ─── Guard #2 — verifier flag: factual field has ONLY inference sources ──────
//
// Factual fields that must not be promoted on AI inference alone. (about is a
// long-form description; its FACTUAL specifics are captured via products/
// address/phone — the cross-checkable fields — so we gate those.)
export const FACTUAL_FIELDS: readonly string[] = ["products", "address", "phone"];

/**
 * True when `records` for a factual field contain at least one usable value
 * but EVERY usable source is an inference type (category_inference,
 * seasonal_knowledge, name_analysis, web_search, …). Such a field was
 * fabricated from a guess and should be quarantined / re-enriched, not
 * promoted. Returns false when there are no values at all (that is the
 * data_insufficient case, handled elsewhere) or when ≥1 real source exists.
 */
export function fieldHasOnlyInferenceSources(
  records: ProvenanceRecord[] | ProvenanceRecord | unknown
): boolean {
  let arr: ProvenanceRecord[];
  if (!records) arr = [];
  else if (Array.isArray(records)) arr = records as ProvenanceRecord[];
  else if (typeof records === "object") arr = [records as ProvenanceRecord];
  else arr = [];

  const withValue = arr.filter(
    (r) => r && typeof r.value === "string" && r.value.trim() !== ""
  );
  if (withValue.length === 0) return false; // no data → not an inference-only case
  return withValue.every((r) => isInferenceSource(r.source_type));
}

/**
 * Scan an agent's field_provenance and return the list of FACTUAL fields that
 * are sourced SOLELY from inference. Empty array → no inference-only factual
 * fields. Used by the verifier to raise an advisory `inference_only_field:<f>`
 * flag and quarantine the agent from the pool.
 */
export function factualFieldsWithOnlyInference(
  fieldProvenance: Record<string, ProvenanceRecord[] | ProvenanceRecord | unknown>
): string[] {
  const out: string[] = [];
  if (!fieldProvenance || typeof fieldProvenance !== "object") return out;
  for (const field of FACTUAL_FIELDS) {
    if (fieldHasOnlyInferenceSources(fieldProvenance[field])) out.push(field);
  }
  return out;
}

// ─── Website-corroboration gap — dev-request 2026-09-09-rfb-kategori-og-
// beskrivelse-provenance-audit ──────────────────────────────────────────────
//
// Daniel's 14-day reply-review found CONTENT fields (categories most visibly
// — "Soli Brug", an art gallery/café, got category "fish" + product "Fisk")
// that were NEVER checked against the producer's own website: a bare NACE-
// code/harvest guess, sent straight to outreach. The dev-request's own text
// asks for this to use "samme mekanisme som held-for-reenrichment" — THAT
// NAME DOES NOT EXIST ANYWHERE IN THIS CODEBASE (grepped the whole src/ tree,
// zero matches). The real, analogous mechanism this codebase already has for
// "don't trust a fabricated value" is the inference-only-factual-field guard
// immediately above (fieldHasOnlyInferenceSources / factualFieldsWithOnlyInference,
// orchestrator-pr-16, consumed by admin-outreach-candidates.ts's suppression
// gate) — this helper extends that same family with the ONE broadening it is
// missing for this dev-request's exact claim.
//
// fieldHasOnlyInferenceSources() only fires when a field HAS provenance
// records and EVERY one of them is inference-typed (category_inference /
// seasonal_knowledge / ...). That undercounts here: a NACE-seeded `agents.
// categories` row from before this dev-request typically has NO
// field_provenance.categories entry at all (categories predates per-field
// provenance entirely — see PR-A / admin-knowledge.ts CONTENT_FIELDS comment;
// nothing back-filled it the way Phase 5.1 back-filled address/phone/about/
// products). "No evidence" and "only-fabricated evidence" are the SAME claim
// from outreach's point of view — the value was never corroborated from the
// producer's own site — so this predicate fires on BOTH shapes, using the
// SAME "preferred content source" bar PR-A already defined for CONTENT fields
// (isPreferredContentSource: website_homepage or owner) instead of the
// narrower inference-deny-list test.
//
// Pure. `hasValue` lets the caller decide what "the field has a value worth
// gating" means for its own column shape (JSON array length, non-empty
// string, ...) without this module needing to know every field's on-disk
// representation.
export function fieldLacksWebsiteCorroboration(
  hasValue: boolean,
  fieldRecords: ProvenanceRecord[] | ProvenanceRecord | unknown
): boolean {
  if (!hasValue) return false; // nothing to gate — empty is data_insufficient, a different claim
  let arr: ProvenanceRecord[];
  if (!fieldRecords) arr = [];
  else if (Array.isArray(fieldRecords)) arr = fieldRecords as ProvenanceRecord[];
  else if (typeof fieldRecords === "object") arr = [fieldRecords as ProvenanceRecord];
  else arr = [];
  return !arr.some((r) => r && typeof r === "object" && isPreferredContentSource(r.source_type));
}

/**
 * Convenience wrapper for the one write site that currently needs this at
 * the raw-JSON-column boundary: `agents.categories` (a JSON array on the
 * `agents` table) cross-referenced against `agent_knowledge.field_provenance`
 * (a JSON object on a DIFFERENT table, keyed by agent_id — the two are read
 * together by every call site, never independently). Malformed JSON in
 * either column is treated as absent (defensive — never throws, matching
 * websiteOwnershipUnverified / hasInferenceOnlyFactualField's posture in
 * admin-outreach-candidates.ts).
 */
export function categoriesLackWebsiteCorroboration(
  categoriesJson: string | null | undefined,
  fieldProvenanceJson: string | null | undefined
): boolean {
  let categories: unknown;
  try {
    categories = categoriesJson ? JSON.parse(categoriesJson) : [];
  } catch {
    categories = [];
  }
  const hasValue = Array.isArray(categories) && categories.length > 0;

  let fieldProv: unknown;
  try {
    fieldProv = fieldProvenanceJson ? JSON.parse(fieldProvenanceJson) : {};
  } catch {
    fieldProv = {};
  }
  const coerced =
    fieldProv && typeof fieldProv === "object" && !Array.isArray(fieldProv)
      ? coerceProvenanceToArrayShape(fieldProv as Record<string, unknown>)
      : {};
  if (!fieldLacksWebsiteCorroboration(hasValue, coerced.categories)) return false;
  return !categoriesCorroboratedByOwnListing(categoriesJson, coerced);
}

// ─── Listing categories (dev-request 2026-11-29-rfb-uten-egen-nettside-
//     trinn-1-bondens-marked-og-hanen, slice 3) ──────────────────────────────
// For a profile registered from its own Bondens marked / Hanen listing (no
// own website), the categories shown on that listing count as support, the
// same way website_homepage does for a website profile. The verifier writes a
// field_provenance.categories record with the listing's source_type and URL
// (services/rfb-listing-evidence.ts recordListingCategoryProvenance) once the
// second line has confirmed the listing and found every category on it.
// It counts only when:
//   - its source_type is a listing type and its source_url is the profile's
//     OWN listing (field_provenance.listing_source, written only by the
//     listing registration path — a website profile has none, so nothing
//     changes for it);
//   - its value is the profile's CURRENT category list (order/case/dupes
//     ignored) — categories changed after the check are not covered.
// Source-type strings are repeated here (not imported from
// rfb-listing-source) to keep this module free of that import graph.
const OWN_LISTING_SOURCE_TYPES: ReadonlySet<string> = new Set([
  "bondensmarked_listing", "hanen_listing", "smakfravest_listing", "osteloypa_listing",
]);

/** Sorted, lower-cased, de-duplicated JSON of a category list (array or JSON string), else null. PURE. */
export function normaliseCategoryList(value: unknown): string | null {
  let arr: unknown = value;
  if (typeof value === "string") {
    try {
      arr = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr)) return null;
  const keys = arr
    .map((c) => (typeof c === "string" ? c.trim().toLowerCase() : ""))
    .filter((c) => c.length > 0);
  return JSON.stringify(Array.from(new Set(keys)).sort());
}

function categoriesCorroboratedByOwnListing(
  categoriesJson: string | null | undefined,
  coerced: Record<string, ProvenanceRecord[]>,
): boolean {
  const ownListingUrls = new Set(
    (coerced.listing_source ?? [])
      .filter((r) => r && typeof r === "object" && OWN_LISTING_SOURCE_TYPES.has(String(r.source_type)))
      .map((r) => String(r.source_url ?? ""))
      .filter((u) => u.length > 0),
  );
  if (ownListingUrls.size === 0) return false;
  const want = normaliseCategoryList(categoriesJson ?? "");
  if (!want || want === "[]") return false;
  return (coerced.categories ?? []).some(
    (r) =>
      !!r &&
      typeof r === "object" &&
      OWN_LISTING_SOURCE_TYPES.has(String(r.source_type)) &&
      ownListingUrls.has(String(r.source_url ?? "")) &&
      normaliseCategoryList(r.value) === want,
  );
}

// ─── Public provenance summary (dev-request 2026-07-13-proveniens-transparens-
// side, slice 2 — orch-pr-20260725-proveniens-api-provenance) ───────────────
//
// ADDITIVE entity-level rollup for public/agent-facing detail-JSON responses:
//   provenance: { sources: [...], last_verified: "<ISO-8601>" }
// v1 is a summary ONLY — it deliberately does not expose which field came
// from which source (that stays admin-only, see routes/admin-knowledge.ts).
// Reuses the SAME per-field field_provenance data this module already reads
// (coerceProvenanceToArrayShape / the ProvenanceRecord shape) — no new
// tracking mechanism is introduced.
//
// `sources` = the distinct source_type values actually backing ANY field on
// the entity today. Inference/heuristic "sources" (category_inference,
// web_search, …) are EXCLUDED — matching the /proveniens page's own framing
// ("AI guesses are never enough on their own … explicitly excluded from
// counting as evidence", src/routes/seo.ts) and this slice's non-goal of not
// reintroducing an overclaim (slice 1 had two overclaim defects caught in
// review). Multi-token source_types ("web_search:gmail.com") are reduced to
// their head token before the inference check / dedup, mirroring
// isInferenceSource's own convention.
//
// `last_verified` is never fabricated here — callers pass in whatever
// verification timestamp already exists on the entity's own row (e.g.
// agent_knowledge.last_verified_at / dental_agents.last_verified_at).
//
// Returns undefined — never null/empty — when there is nothing real to
// summarize, so callers can omit the `provenance` key entirely rather than
// emit an empty/null field (additive means silence when absent).
export type ProvenanceSummary = { sources: string[]; last_verified: string };

export function buildProvenanceSummary(
  fieldProvenance: Record<string, unknown> | null | undefined,
  lastVerifiedAt: string | null | undefined
): ProvenanceSummary | undefined {
  if (typeof lastVerifiedAt !== "string" || !lastVerifiedAt.trim()) return undefined;
  if (!fieldProvenance || typeof fieldProvenance !== "object") return undefined;

  const coerced = coerceProvenanceToArrayShape(fieldProvenance);
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const records of Object.values(coerced)) {
    if (!Array.isArray(records)) continue;
    for (const r of records) {
      if (!r || typeof r !== "object") continue;
      const sourceType = (r as ProvenanceRecord).source_type;
      const value = (r as ProvenanceRecord).value;
      if (typeof sourceType !== "string" || !sourceType.trim()) continue;
      if (typeof value !== "string" || !value.trim()) continue;
      const head = sourceType.trim().toLowerCase().split(":")[0]!;
      if (!head || isInferenceSource(head)) continue;
      if (seen.has(head)) continue;
      seen.add(head);
      sources.push(head);
    }
  }
  if (sources.length === 0) return undefined;
  return { sources, last_verified: lastVerifiedAt };
}

// ─── Gårdssalg (experience_providers) variant ───────────────────────────────
//
// experience_providers.field_provenance uses a DIFFERENT on-disk shape than
// agent_knowledge/dental_agents — one entry per written field of the form
// { source_url, fetched_at }, with no source_type token at all (see the
// "NOT the same thing as rfb's field_provenance" comment in
// src/database/init-experiences.ts). buildProvenanceSummary() above cannot
// read it, so this classifies each entry's source_url host instead: a
// brreg.no URL is the Brønnøysundregistrene source; every other host is the
// provider's own site (the only other writer of this column — see
// experience-store.ts's applyGardssalgProviderContent /
// applyGardssalgProviderAddress / applyGardssalgOrgnrFill /
// applyGardssalgHjemmesideFill, which all stamp evidenceUrl as either a
// Brreg lookup URL or the provider's own homepage/Facebook URL). Also folds
// in the provider row's own brreg_verified flag (1 = matched to an org_nr in
// Brreg) — real, already-existing entity-level evidence, not a new signal.
export function classifyGardssalgProvenanceSourceUrl(sourceUrl: string): "brreg" | "provider_site" {
  try {
    const host = new URL(sourceUrl).hostname.toLowerCase();
    if (host === "brreg.no" || host.endsWith(".brreg.no")) return "brreg";
  } catch {
    /* not a parseable absolute URL — fall through to provider_site */
  }
  return "provider_site";
}

export function buildGardssalgProvenanceSummary(
  fieldProvenance: Record<string, unknown> | null | undefined,
  lastVerifiedAt: string | null | undefined,
  brregVerified?: boolean | 0 | 1 | null
): ProvenanceSummary | undefined {
  if (typeof lastVerifiedAt !== "string" || !lastVerifiedAt.trim()) return undefined;

  const sources: string[] = [];
  const seen = new Set<string>();
  const add = (token: string) => {
    if (seen.has(token)) return;
    seen.add(token);
    sources.push(token);
  };

  if (fieldProvenance && typeof fieldProvenance === "object") {
    for (const entry of Object.values(fieldProvenance)) {
      if (!entry || typeof entry !== "object") continue;
      const sourceUrl = (entry as { source_url?: unknown }).source_url;
      if (typeof sourceUrl !== "string" || !sourceUrl.trim()) continue;
      add(classifyGardssalgProvenanceSourceUrl(sourceUrl));
    }
  }
  if (brregVerified === true || brregVerified === 1) add("brreg");

  if (sources.length === 0) return undefined;
  return { sources, last_verified: lastVerifiedAt };
}
