// Why an enriched clinic is not 'verified' (A2A dev-request
// 2026-09-02-dental-verifier-website-ownership): counts for
// GET /admin/dental/parking-stats. Read-only, stored columns only -- no Brreg
// lookup and no page fetch, so it shows what the verifier last saw.
//
// Which of the three conditions a row lacks is asked of the Verified rule
// itself (computeDentalVerifiedRule): the row's own value for one condition,
// passing values for the other two. No threshold or class exception is
// repeated here, so these counts follow the rule if it changes.

import { DENTAL_CLINIC_CLASS_SQL } from "./dental-catalog-class";
import { DENTAL_NOT_SYNTHETIC_PROBE_SQL } from "./dental-contamination";
import { computeDentalVerifiedRule, countRichFields, DENTAL_RICH_FIELDS } from "./dental-verifier";

/**
 * The first thing that stops the row, in this order. Every row has exactly one,
 * so the counts add up to the number of enriched clinics without 'verified'.
 * - rejected / inactive / not_a_clinic: the verifier never picks the row.
 * - not_seen: in the pool, but not checked yet.
 * - nace_mismatch: Brreg has it under another trade.
 * - brreg_not_active, website_ownership, rich_fields: the rule's conditions.
 * - passes_on_stored_values: nothing is missing now; the next check decides.
 */
export const DENTAL_VERIFICATION_GAP_REASONS = [
  "rejected",
  "inactive",
  "not_a_clinic",
  "not_seen",
  "nace_mismatch",
  "brreg_not_active",
  "website_ownership",
  "rich_fields",
  "passes_on_stored_values",
] as const;
export type DentalVerificationGapReason = (typeof DENTAL_VERIFICATION_GAP_REASONS)[number];

const RULE_CONDITIONS = ["brreg_not_active", "website_ownership", "rich_fields"] as const;
type RuleCondition = (typeof RULE_CONDITIONS)[number];

export interface DentalVerificationGaps {
  total: number;
  /** One reason per row; sums to `total`. */
  first_reason: Record<DentalVerificationGapReason, number>;
  /** Rows the verifier has checked and that have no NACE mismatch: the base of the counts below. */
  checked: number;
  /** Rows lacking each condition. A row lacking two is counted in both. */
  missing: Record<RuleCondition, number>;
  /** Rows lacking that condition and nothing else: what fixing it alone would release. */
  missing_only: Record<RuleCondition, number>;
  /**
   * Stored brreg_status of the rows that lack an active one. "(null)" = no org
   * number; "orgnr_not_found_or_unreachable" can also be a failed lookup.
   */
  brreg_status_values: Record<string, number>;
  /** Stored website_ownership of the rows that lack it ("(null)" = never settled). */
  website_ownership_values: Record<string, number>;
  /** Rich-field count of the rows that have too few. */
  rich_field_counts: Record<string, number>;
}

type RuleInput = Parameters<typeof computeDentalVerifiedRule>[0];

function missingConditions(input: RuleInput): RuleCondition[] {
  const passing = { brregStatus: "active", websiteOwnership: "verified", richFieldCount: Number.MAX_SAFE_INTEGER } as const;
  const lacks = (own: Partial<RuleInput>): boolean => !computeDentalVerifiedRule({ ...input, ...passing, ...own });
  const out: RuleCondition[] = [];
  if (lacks({ brregStatus: input.brregStatus })) out.push("brreg_not_active");
  if (lacks({ websiteOwnership: input.websiteOwnership })) out.push("website_ownership");
  if (lacks({ richFieldCount: input.richFieldCount })) out.push("rich_fields");
  return out;
}

function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
}

export function countDentalVerificationGaps(db: any): DentalVerificationGaps {
  const rows = db
    .prepare(
      `SELECT verification_status, is_inactive, last_verified_at, verifier_review_reason,
              brreg_status, website_ownership, catalog_class, directory_url,
              ${DENTAL_RICH_FIELDS.join(", ")},
              ${DENTAL_CLINIC_CLASS_SQL} AS in_clinic_class
         FROM dental_agents
        WHERE enrichment_state = 'enriched'
          AND verification_status IS NOT 'verified'
          AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}`
    )
    .all() as any[];

  const gaps: DentalVerificationGaps = {
    total: rows.length,
    first_reason: zeroCounts(DENTAL_VERIFICATION_GAP_REASONS),
    checked: 0,
    missing: zeroCounts(RULE_CONDITIONS),
    missing_only: zeroCounts(RULE_CONDITIONS),
    brreg_status_values: {},
    website_ownership_values: {},
    rich_field_counts: {},
  };
  const bump = (counts: Record<string, number>, key: string): void => {
    counts[key] = (counts[key] ?? 0) + 1;
  };

  for (const row of rows) {
    // Same exclusions as pickDentalVerifierBatch, then its first check.
    const outside: DentalVerificationGapReason | null =
      row.verification_status === "rejected" ? "rejected"
      : row.is_inactive ? "inactive"
      : !row.in_clinic_class ? "not_a_clinic"
      : row.last_verified_at === null ? "not_seen"
      : row.verifier_review_reason === "brreg_nace_mismatch" ? "nace_mismatch"
      : null;
    if (outside) {
      gaps.first_reason[outside]++;
      continue;
    }

    const richFieldCount = countRichFields(row);
    const missing = missingConditions({
      brregStatus: row.brreg_status,
      websiteOwnership: row.website_ownership,
      catalogClass: row.catalog_class,
      directoryUrl: row.directory_url,
      richFieldCount,
    });
    gaps.checked++;
    gaps.first_reason[missing[0] ?? "passes_on_stored_values"]++;
    for (const m of missing) gaps.missing[m]++;
    if (missing.length === 1) gaps.missing_only[missing[0]]++;
    if (missing.includes("brreg_not_active")) bump(gaps.brreg_status_values, row.brreg_status ?? "(null)");
    if (missing.includes("website_ownership")) bump(gaps.website_ownership_values, row.website_ownership ?? "(null)");
    if (missing.includes("rich_fields")) bump(gaps.rich_field_counts, String(richFieldCount));
  }
  return gaps;
}
