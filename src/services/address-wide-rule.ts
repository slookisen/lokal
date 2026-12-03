// ─── Wide address rule (rfb) ────────────────────────────────────────────────
//
// dev-request 2026-11-29-rfb-adresseregel-vid-adressen-stopper-ikke-profilen
// (slookisen/A2A), spec 1–6. Builds on the narrow rule (G2,
// RFB_ADDRESS_SAME_POSTCODE_RULE_ENABLED, cross-source-validator.ts).
//
// When the address is the ONLY reason the first line does not pass
// (quarantine:address_conflict / quarantine:address_uncorroborated — the
// stored address verdict is review_required), the profile passes anyway and
// the address is marked uncertain. Guard against the wrong business: when the
// compared address values lie in DIFFERENT kommuner (compared by
// kommunenummer, never by name — Herøy and Våler exist in two fylker), or when
// the kommune of a compared value cannot be resolved, the profile goes to the
// existing second-line judge with the addresses as evidence instead.
//
// This module is PURE (no DB, no network): the verifier
// (lokal-agent-verifier.ts runVerifierBatch) and the read-only dry run
// (GET /admin/address-conflict-breakdown?rule=wide) both call
// evaluateWideAddressRule(), so the dry run cannot drift from the rule.
//
// Flag: RFB_ADDRESS_WIDE_RULE_ENABLED, on only when exactly "1", read at call
// time. Default off: the verifier never calls into this module then.

import type { CrossSourceResult, ProvenanceRecord } from "./cross-source-validator";
import { extractPostcodeForSamePostcodeRule, validEvidenceRecords } from "./cross-source-validator";
import { resolveKommuneFromPostnummer } from "./norway-postnummer";

export const WIDE_ADDRESS_RULE_ENV = "RFB_ADDRESS_WIDE_RULE_ENABLED";

/** On only when RFB_ADDRESS_WIDE_RULE_ENABLED is exactly "1" (read at call time). */
export function isWideAddressRuleEnabled(): boolean {
  return process.env[WIDE_ADDRESS_RULE_ENV] === "1";
}

export interface WideRuleAddressValue {
  source: string;
  address: string;
  postcode: string | null;
  kommunenummer: string | null;
  kommune: string | null;
}

/**
 *   same          — ≥2 compared values, every one resolves to one kommunenummer
 *   different     — ≥2 compared values resolve to ≥2 kommunenumre
 *   unknown       — ≥2 compared values, some kommune not resolvable (postcode
 *                   missing or not in the register) and the known ones agree
 *   single_source — fewer than two compared values (nothing to disagree with)
 */
export type WideRuleKommuneCheck = "same" | "different" | "unknown" | "single_source";

export interface WideAddressRuleDecision {
  /** pass: the address no longer stops the profile. judge: second-line judge decides. */
  decision: "pass" | "judge";
  /** Which address quarantine the rule lifts (pool-blocker-explain naming). */
  reason: "address_conflict" | "address_uncorroborated";
  kommune_check: WideRuleKommuneCheck;
  values: WideRuleAddressValue[];
}

/**
 * The kommunenummer a raw address value lies in: its postnummer (the strict
 * G2 extractor — the last 4-digit token followed by a place name, so a house
 * or postboks number is not read as a postcode) through the bundled
 * Kartverket register. null when there is no postnummer or the register does
 * not know it — "unknown", never "same".
 */
export function describeWideRuleAddress(source: string, value: string): WideRuleAddressValue {
  const postcode = extractPostcodeForSamePostcodeRule(value);
  let kommunenummer: string | null = null;
  let kommune: string | null = null;
  if (postcode) {
    const k = resolveKommuneFromPostnummer(postcode);
    if ("kommunenummer" in k) {
      kommunenummer = k.kommunenummer;
      kommune = k.kommune;
    }
  }
  return { source, address: value, postcode, kommunenummer, kommune };
}

/** Kommune comparison by NUMBER only (pure, exported for tests). */
export function compareKommuner(values: { kommunenummer: string | null }[]): WideRuleKommuneCheck {
  if (values.length < 2) return "single_source";
  const known = new Set(values.map((v) => v.kommunenummer).filter((k): k is string => !!k));
  if (known.size >= 2) return "different";
  if (values.some((v) => !v.kommunenummer)) return "unknown";
  return "same";
}

/**
 * The wide rule's decision for one profile's address verdict, or null when
 * the rule does not apply (the address verdict is not review_required: it is
 * pool_eligible already, or data_insufficient — no address at all, which the
 * rule does not cover).
 *
 * Compared values: the verdict's own conflict list when present (the values
 * crossSourceAgreement() actually compared); otherwise the real (non-
 * inference) address evidence in field_provenance (0 or 1 record — the
 * address_uncorroborated case).
 */
export function evaluateWideAddressRule(
  address: Pick<CrossSourceResult, "verdict" | "conflict"> | null | undefined,
  fieldProvenance: Record<string, ProvenanceRecord[] | ProvenanceRecord | unknown>,
): WideAddressRuleDecision | null {
  if (!address || address.verdict !== "review_required") return null;
  const hasConflict = !!address.conflict;
  const raw: { source: string; value: string }[] = hasConflict
    ? (Array.isArray(address.conflict?.values) ? address.conflict!.values : [])
    : validEvidenceRecords(fieldProvenance, "address").map((r) => ({ source: r.source_type, value: r.value }));
  const values = raw
    .filter((v) => v && typeof v.value === "string" && v.value.trim() !== "")
    .map((v) => describeWideRuleAddress(String(v.source ?? ""), v.value));
  const kommune_check = compareKommuner(values);
  return {
    decision: kommune_check === "different" || kommune_check === "unknown" ? "judge" : "pass",
    reason: hasConflict ? "address_conflict" : "address_uncorroborated",
    kommune_check,
    values,
  };
}

/**
 * The addresses as second-line judge evidence (at most 5 — the judge's own
 * cap). Rendered fenced by the judge (fenceEvidence), since the values come
 * from third-party sources.
 */
export function wideRuleJudgeEvidence(values: WideRuleAddressValue[]): { source_url: string; content_excerpt: string }[] {
  return values.slice(0, 5).map((v) => ({
    source_url: `adresse fra kilden ${v.source}`,
    content_excerpt:
      `${v.address} (postnummer ${v.postcode ?? "ukjent"}, kommune ${v.kommune ?? "ukjent"}` +
      `${v.kommunenummer ? `, kommunenummer ${v.kommunenummer}` : ""}). ` +
      `Kildene oppgir ulike adresser for produsenten; vurder om de gjelder samme virksomhet.`,
  }));
}
