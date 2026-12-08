// ─── GET /admin/address-conflict-breakdown ──────────────────────────────────
//
// dev-request 2026-11-15-rfb-adressekonflikt-smal-regel-torrkjoring (slookisen/
// A2A), skive G1. READ-ONLY count that lets Daniel decide on a narrow address
// rule before anything is changed. It writes nothing and changes no verdict,
// no GATING_FIELDS and no pool membership.
//
// Cohort (the same one /admin/pool-blocker-explain reports on, read in bulk):
//   - agents.vertical_id = 'rfb', is_active = 1
//   - agent_knowledge.verification_status = 'review_required'
//   - e-mail present (agent_knowledge.email, the field pool-blocker-explain
//     reads as `email_present`)
//   - homepage present (COALESCE(k.website, a.url), same as `homepage_url`)
//   - uncontacted: no CRM outbound contact (buildContactedAtSql) and no
//     outreach_sent_log row (ALREADY_SENT_SQL) — both shared with
//     pool-blocker-explain, not re-derived here
//   - quarantineReasons() (pool-blocker-explain's own mapping) names
//     quarantine:address_conflict(<severity>) or
//     quarantine:address_uncorroborated
//
// Groups (`groups`, DISJOINT, every cohort row lands in exactly one, so
// sum_of_groups == total — AK2). Decided from the verifier's stored address
// verdict (verification_review_reason.address.conflict.values), i.e. the
// values the verifier actually compared:
//   same_postcode                     — every value has a postnummer, all equal
//   same_kommune_different_postcode   — >1 postnummer, all in one kommune
//   different_kommune                 — postnumre in >1 kommune
//   postcode_missing_or_unknown       — some value has no postnummer, or one
//                                       the Kartverket register does not know
//   fewer_than_two_sources            — no conflict to compare (the
//                                       address_uncorroborated case, or a
//                                       stored conflict with <2 values)
//
// `source_pairs.brreg_vs_own_website` is a SEPARATE dimension, not a group:
// a row is counted there when the compared values include a Brønnøysund
// (source_type `brreg`) value AND an own-website (`homepage` /
// `website_homepage`) value. It overlaps the groups above on purpose; its
// `by_group` split shows where those rows sit (and sums to its own count).
//
// Postnummer -> kommune uses the bundled Kartverket file via
// norway-postnummer.ts (no network). Postnummer is parsed with the
// validator's own parseAddressCore(). G1's groups (classifyAddressValues) keep
// using parseAddressCore() on purpose, so the G1 numbers stay comparable; it
// takes the first standalone 4-digit token, so a house or postboks number can
// be read as a postcode (pre-existing, review r1 N6). The G2 rule and
// g2_dry_run use the stricter extractPostcodeForSamePostcodeRule() instead.
//
// `g2_dry_run` (skive G2, same dev-request): READ-ONLY preview of the
// same-postcode address rule in crossSourceAgreement(). For every cohort row
// the stored field_provenance is re-run through
// crossSourceAgreement(…, "address", { ownName, samePostcodeRule: true }) —
// the rule forced on regardless of RFB_ADDRESS_SAME_POSTCODE_RULE_ENABLED —
// and compared with the stored verdict:
//   would_change                    — stored address verdict is
//                                     review_required with a conflict, and the
//                                     re-run is cleared by the G2 rule itself
//                                     (same_postcode_rule === true; review r1 N4)
//   same_postcode_group_unchanged   — rows in the same_postcode group that
//                                     would NOT change (e.g. the conflict came
//                                     from the Tier-C / <2 high-quality branch)
//   flag_enabled                    — the current env flag
//   examples                        — up to ADDRESS_BREAKDOWN_EXAMPLES_PER_GROUP
//                                     would_change rows: id, name, addresses
//                                     (source, address, postcode); no e-mail,
//                                     no phone
//   rows                            — EVERY would_change row, uncapped, same
//                                     shape as an example (rows.length ===
//                                     would_change), so a reviewer can see all
//                                     of them (dev-request 2026-11-15-rfb-
//                                     adressekonflikt-smal-regel-torrkjoring,
//                                     slice G2b)
// Nothing is written; no stored verdict changes.
//
// Kommune by NUMBER (dev-request 2026-11-29-rfb-adresseregel-vid-adressen-
// stopper-ikke-profilen, spec 3): each value carries `kommunenummer`, and the
// groups same_kommune_different_postcode / different_kommune compare
// kommunenummer, not the name (Herøy and Våler exist in two fylker).
//
// `address_uncertain_marked` (same dev-request, spec 4): rfb, active rows of
// ANY status whose stored verdict carries the wide rule's address-uncertain
// marker (verification_review_reason.address_uncertain), by status, decision
// and kommune_check. 0 while the flag has never been on.
//
// `?rule=wide` (same dev-request, spec 5): adds `wide_rule_dry_run`, a
// READ-ONLY preview of the wide address rule over the same cohort, using the
// verifier's own evaluateWideAddressRule() on the stored address verdict:
//   passes            («består»)        — the address is the only stored
//                                         blocker and the kommuner agree (or
//                                         there is one source)
//   to_judge          («til dommeren»)  — the address is the only stored
//                                         blocker, but the values lie in
//                                         different kommuner by number, or a
//                                         kommune cannot be resolved
//   blocked_by_other  («stoppes av annet») — another quarantine reason
//                                         (pool-blocker-explain mapping)
//                                         holds the row anyway
// The three are disjoint and sum to `total`. passes/to_judge also count
// `otherwise_pool_ready`: enrichment rich, or partial over the content
// threshold, and a URL probe within 30 days that answered 2xx/3xx (the
// outreach_ready_pool VIEW's legs this cohort does not already fix).
// Any other `rule` value → 400. Nothing is written.
//
// Auth: X-Admin-Key via pool-blocker-explain's requireAdmin (same check as
// every admin route). Mounted under adminLimiter in index.ts.

import { Router, Request, Response } from "express";
import { getDb, isContentQualified } from "../database/init";
import {
  requireAdmin,
  parseReviewReason,
  quarantineReasons,
  buildContactedAtSql,
  ALREADY_SENT_SQL,
} from "./admin-pool-blocker-explain";
import {
  parseAddressCore,
  usableFieldRecords,
  coerceProvenanceToArrayShape,
  isInferenceSource,
  crossSourceAgreement,
  isSamePostcodeRuleEnabled,
  extractPostcodeForSamePostcodeRule,
} from "../services/cross-source-validator";
import { resolveKommuneFromPostnummer } from "../services/norway-postnummer";
import { evaluateWideAddressRule, isWideAddressRuleEnabled } from "../services/address-wide-rule";

const router = Router();

export const ADDRESS_BREAKDOWN_EXAMPLES_PER_GROUP = 10;

export const ADDRESS_BREAKDOWN_GROUPS = [
  "same_postcode",
  "same_kommune_different_postcode",
  "different_kommune",
  "postcode_missing_or_unknown",
  "fewer_than_two_sources",
] as const;
export type AddressBreakdownGroup = (typeof ADDRESS_BREAKDOWN_GROUPS)[number];

export interface AddressValue {
  source: string;
  address: string;
  postcode: string | null;
  kommune: string | null;
  // Spec 3 (wide-rule dev-request): the comparison key. Optional only so
  // callers that build values by hand without it read as "unknown".
  kommunenummer?: string | null;
}

interface CohortRow {
  id: string;
  name: string | null;
  k_address: string | null;
  field_provenance: string | null;
  verification_review_reason: string | null;
  enrichment_status: string | null;
  about: string | null;
  products: string | null;
  url_last_status: number | null;
  url_last_probed: string | null;
}

function sourceHead(source: string): string {
  return String(source || "").trim().toLowerCase().split(":")[0] ?? "";
}

function describeValue(source: string, value: string, ownName: string | null): AddressValue {
  const { postcode } = parseAddressCore(value, ownName);
  let kommune: string | null = null;
  let kommunenummer: string | null = null;
  if (postcode) {
    const k = resolveKommuneFromPostnummer(postcode);
    if ("kommune" in k) {
      kommune = k.kommune;
      kommunenummer = k.kommunenummer;
    }
  }
  return { source, address: value, postcode, kommune, kommunenummer };
}

/**
 * Pure grouping of the compared address values (exported for tests).
 * Disjoint: returns exactly one group per input.
 */
export function classifyAddressValues(values: AddressValue[]): AddressBreakdownGroup {
  if (values.length < 2) return "fewer_than_two_sources";
  if (values.some((v) => !v.postcode)) return "postcode_missing_or_unknown";
  const postcodes = new Set(values.map((v) => v.postcode));
  if (postcodes.size === 1) return "same_postcode";
  // Spec 3 (wide-rule dev-request): by kommunenummer, never by name.
  if (values.some((v) => !v.kommunenummer)) return "postcode_missing_or_unknown";
  const kommuner = new Set(values.map((v) => v.kommunenummer));
  return kommuner.size === 1 ? "same_kommune_different_postcode" : "different_kommune";
}

/** True when the values pair a Brønnøysund value with an own-website value. */
export function isBrregVsOwnWebsite(values: AddressValue[]): boolean {
  const heads = values.map((v) => sourceHead(v.source));
  const hasBrreg = heads.includes("brreg");
  const hasOwnSite = heads.some((h) => h === "homepage" || h === "website_homepage");
  return hasBrreg && hasOwnSite;
}

function provenanceAddressValues(raw: string | null): { source: string; value: string }[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    return usableFieldRecords(coerceProvenanceToArrayShape(parsed), "address").map((r) => ({
      source: r.source_type,
      value: r.value,
    }));
  } catch {
    return [];
  }
}

/** Parsed field_provenance as the verifier reads it ({} when absent/unparseable). */
function parseFieldProvenance(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function emptyCounts(): Record<AddressBreakdownGroup, number> {
  const out = {} as Record<AddressBreakdownGroup, number>;
  for (const g of ADDRESS_BREAKDOWN_GROUPS) out[g] = 0;
  return out;
}

const WIDE_RULE_CATEGORIES = ["passes", "to_judge", "blocked_by_other"] as const;
type WideRuleCategory = (typeof WIDE_RULE_CATEGORIES)[number];
const WIDE_RULE_LABELS: Record<WideRuleCategory, string> = {
  passes: "består",
  to_judge: "til dommeren",
  blocked_by_other: "stoppes av annet",
};

function isAddressQuarantine(reason: string): boolean {
  return (
    reason.startsWith("quarantine:address_conflict(") ||
    reason === "quarantine:address_uncorroborated" ||
    reason === "quarantine:address_wide_rule_judge_rejected"
  );
}

/** The outreach_ready_pool legs the cohort does not already fix (see header). */
function otherwisePoolReady(row: CohortRow, nowMs: number): boolean {
  const enrichmentOk =
    row.enrichment_status === "rich" ||
    (row.enrichment_status === "partial" && isContentQualified({ about: row.about, products: row.products }));
  const status = row.url_last_status;
  const healthy = typeof status === "number" && status >= 200 && status < 400;
  let fresh = false;
  if (row.url_last_probed) {
    const iso = row.url_last_probed.includes("T") ? row.url_last_probed : row.url_last_probed.replace(" ", "T") + "Z";
    const t = Date.parse(iso);
    fresh = !Number.isNaN(t) && nowMs - t < 30 * 24 * 60 * 60 * 1000;
  }
  return enrichmentOk && healthy && fresh;
}

router.get("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const ruleParam = typeof req.query?.rule === "string" ? req.query.rule : undefined;
  if (ruleParam !== undefined && ruleParam !== "wide") {
    res.status(400).json({ success: false, error: "rule må være «wide» eller utelatt" });
    return;
  }
  const wideDryRun = ruleParam === "wide";

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT a.id AS id, a.name AS name,
              k.address AS k_address,
              k.field_provenance AS field_provenance,
              k.verification_review_reason AS verification_review_reason,
              k.enrichment_status AS enrichment_status,
              k.about AS about,
              k.products AS products,
              k.url_last_status AS url_last_status,
              k.url_last_probed AS url_last_probed
         FROM agents a
         JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE a.vertical_id = ?
          AND a.is_active = 1
          AND k.verification_status = ?
          AND TRIM(COALESCE(k.email, '')) != ''
          AND (TRIM(COALESCE(k.website, '')) != '' OR TRIM(COALESCE(a.url, '')) != '')
          AND ${buildContactedAtSql(db)} IS NULL
          AND NOT ${ALREADY_SENT_SQL}
        ORDER BY a.name COLLATE NOCASE, a.id`,
    )
    .all("rfb", "review_required") as CohortRow[];

  const counts = emptyCounts();
  const examples = {} as Record<AddressBreakdownGroup, unknown[]>;
  for (const g of ADDRESS_BREAKDOWN_GROUPS) examples[g] = [];
  const byReason = { address_conflict: 0, address_uncorroborated: 0 };
  const pair = { count: 0, by_group: emptyCounts(), examples: [] as unknown[] };
  let total = 0;
  const g2 = { would_change: 0, same_postcode_group_unchanged: 0, examples: [] as unknown[], rows: [] as unknown[] };
  const nowMs = Date.now();
  const wide = {} as Record<WideRuleCategory, { count: number; otherwise_pool_ready: number; examples: unknown[] }>;
  for (const c of WIDE_RULE_CATEGORIES) wide[c] = { count: 0, otherwise_pool_ready: 0, examples: [] };
  const wideJudgeBy = { different: 0, unknown: 0 };

  for (const row of rows) {
    const verdict = parseReviewReason(row.verification_review_reason);
    const reasons = quarantineReasons(row.field_provenance, verdict);
    const reason = reasons.find(
      (r) => r.startsWith("quarantine:address_conflict(") || r === "quarantine:address_uncorroborated",
    );
    if (!reason) continue;
    total++;
    const isConflict = reason.startsWith("quarantine:address_conflict(");
    if (isConflict) byReason.address_conflict++;
    else byReason.address_uncorroborated++;

    // The values the verifier compared. For address_uncorroborated there is no
    // conflict list; the stored address provenance is shown instead (0 or 1
    // real source, plus any inference guess) and the row is always
    // fewer_than_two_sources, so the group follows the verdict, not a newer
    // field_provenance the verifier has not judged yet.
    const conflictValues = isConflict ? verdict?.address?.conflict?.values ?? [] : [];
    const compared: AddressValue[] = (Array.isArray(conflictValues) ? conflictValues : [])
      .filter((v) => v && typeof v.value === "string" && v.value.trim() !== "")
      .map((v) => describeValue(String(v.source ?? ""), v.value, row.name));
    const group: AddressBreakdownGroup = isConflict ? classifyAddressValues(compared) : "fewer_than_two_sources";
    counts[group]++;

    const shown: AddressValue[] = isConflict
      ? compared
      : provenanceAddressValues(row.field_provenance).map((v) => describeValue(v.source, v.value, row.name));
    const example = {
      agent_id: row.id,
      name: row.name,
      quarantine_reason: reason,
      addresses: shown,
      inference_only: !isConflict && shown.length > 0 && shown.every((v) => isInferenceSource(v.source)),
      profile_address: row.k_address,
    };
    if (examples[group].length < ADDRESS_BREAKDOWN_EXAMPLES_PER_GROUP) examples[group].push(example);

    if (isBrregVsOwnWebsite(compared)) {
      pair.count++;
      pair.by_group[group]++;
      if (pair.examples.length < ADDRESS_BREAKDOWN_EXAMPLES_PER_GROUP) pair.examples.push(example);
    }

    // G2 dry run: the rule forced on, compared with the stored verdict.
    const storedConflict =
      isConflict && verdict?.address?.verdict === "review_required" && !!verdict?.address?.conflict;
    const underRule = crossSourceAgreement(parseFieldProvenance(row.field_provenance), "address", {
      ownName: row.name,
      samePostcodeRule: true,
    });
    // Review r1 N4: only a change MADE BY the G2 rule counts. A re-run that is
    // pool_eligible without the rule (newer provenance the stored verdict has
    // not judged yet) is not a G2 change.
    const wouldChange = storedConflict && underRule.same_postcode_rule === true;
    if (wouldChange) {
      g2.would_change++;
      const g2Row = {
        id: row.id,
        name: row.name,
        addresses: provenanceAddressValues(row.field_provenance)
          .filter((v) => !isInferenceSource(v.source))
          .map((v) => ({ source: v.source, address: v.value, postcode: extractPostcodeForSamePostcodeRule(v.value) })),
      };
      g2.rows.push(g2Row);
      if (g2.examples.length < ADDRESS_BREAKDOWN_EXAMPLES_PER_GROUP) g2.examples.push(g2Row);
    } else if (group === "same_postcode") {
      g2.same_postcode_group_unchanged++;
    }

    // Wide-rule dry run (?rule=wide): the verifier's own decision function on
    // the stored address verdict; another quarantine reason wins.
    if (wideDryRun) {
      const other = reasons.filter((r) => !isAddressQuarantine(r));
      const decision = other.length === 0
        ? evaluateWideAddressRule(verdict?.address as Parameters<typeof evaluateWideAddressRule>[0], parseFieldProvenance(row.field_provenance))
        : null;
      const category: WideRuleCategory = !decision ? "blocked_by_other" : decision.decision === "judge" ? "to_judge" : "passes";
      const bucket = wide[category];
      bucket.count++;
      const ready = category !== "blocked_by_other" && otherwisePoolReady(row, nowMs);
      if (ready) bucket.otherwise_pool_ready++;
      if (decision && decision.decision === "judge") {
        if (decision.kommune_check === "different") wideJudgeBy.different++;
        else wideJudgeBy.unknown++;
      }
      if (bucket.examples.length < ADDRESS_BREAKDOWN_EXAMPLES_PER_GROUP) {
        bucket.examples.push({
          id: row.id,
          name: row.name,
          ...(decision
            ? {
                reason: decision.reason,
                kommune_check: decision.kommune_check,
                otherwise_pool_ready: ready,
                addresses: decision.values.map((v) => ({
                  source: v.source,
                  address: v.address,
                  postcode: v.postcode,
                  kommunenummer: v.kommunenummer,
                  kommune: v.kommune,
                })),
              }
            : { other_reasons: other }),
        });
      }
    }
  }

  // Spec 4: rows of any status the verifier marked address-uncertain.
  const markedRows = db
    .prepare(
      `SELECT k.verification_status AS verification_status,
              k.verification_review_reason AS verification_review_reason
         FROM agents a
         JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE a.vertical_id = ?
          AND a.is_active = 1
          AND k.verification_review_reason LIKE ?`,
    )
    .all("rfb", '%"address_uncertain"%') as { verification_status: string | null; verification_review_reason: string | null }[];
  const marked = {
    count: 0,
    by_status: {} as Record<string, number>,
    by_decision: {} as Record<string, number>,
    by_kommune_check: {} as Record<string, number>,
    judge_rejected: 0,
  };
  for (const m of markedRows) {
    const au = parseReviewReason(m.verification_review_reason)?.address_uncertain;
    if (!au || typeof au !== "object" || Array.isArray(au)) continue;
    marked.count++;
    const st = m.verification_status ?? "NULL";
    marked.by_status[st] = (marked.by_status[st] ?? 0) + 1;
    const dec = typeof au.decision === "string" ? au.decision : "unknown";
    marked.by_decision[dec] = (marked.by_decision[dec] ?? 0) + 1;
    const kc = typeof au.kommune_check === "string" ? au.kommune_check : "unknown";
    marked.by_kommune_check[kc] = (marked.by_kommune_check[kc] ?? 0) + 1;
    if (au.judge && typeof au.judge === "object" && au.judge.approved === false &&
        au.judge.infra_failure !== true && au.judge.judge_unavailable !== true) {
      marked.judge_rejected++;
    }
  }

  const sumOfGroups = ADDRESS_BREAKDOWN_GROUPS.reduce((s, g) => s + counts[g], 0);

  res.json({
    success: true,
    read_only: true,
    cohort:
      "rfb, active, review_required, e-mail and homepage present, not contacted and not sent; " +
      "quarantine:address_conflict or quarantine:address_uncorroborated (pool-blocker-explain mapping)",
    total,
    sum_of_groups: sumOfGroups,
    by_quarantine_reason: byReason,
    groups: ADDRESS_BREAKDOWN_GROUPS.map((g) => ({ group: g, count: counts[g], examples: examples[g] })),
    source_pairs: {
      brreg_vs_own_website: {
        note: "separate dimension, overlaps groups; by_group sums to count",
        count: pair.count,
        by_group: pair.by_group,
        examples: pair.examples,
      },
    },
    examples_per_group: ADDRESS_BREAKDOWN_EXAMPLES_PER_GROUP,
    g2_dry_run: {
      note:
        "same-postcode address rule forced on (samePostcodeRule) against stored field_provenance; " +
        "read-only, no verdict changed. would_change counts rows whose stored address verdict has a " +
        "conflict and whose re-run is cleared by the G2 rule itself (same_postcode_rule). Rows in the " +
        "same_postcode group whose conflict comes from the Tier-C branch (fewer than two Tier-A/B " +
        "sources) are NOT changed by G2; same_postcode_group_unchanged counts them (with any other " +
        "same_postcode row G2 does not clear). Postcodes here use the G2 extractor (last 4-digit token " +
        "followed by a place name), not the G1 groups' parser. examples is capped at examples_per_group; " +
        "rows lists ALL would_change rows, uncapped (rows.length === would_change).",
      flag_enabled: isSamePostcodeRuleEnabled(),
      would_change: g2.would_change,
      same_postcode_group_unchanged: g2.same_postcode_group_unchanged,
      examples: g2.examples,
      rows: g2.rows,
    },
    address_uncertain_marked: {
      note:
        "rfb, active, any status: rows whose stored verdict carries the wide address rule's " +
        "address-uncertain marker (stamped by the verifier only while RFB_ADDRESS_WIDE_RULE_ENABLED is on)",
      ...marked,
    },
    ...(wideDryRun
      ? {
          wide_rule_dry_run: {
            read_only: true,
            note:
              "wide address rule (dev-request 2026-11-29-rfb-adresseregel-vid-adressen-stopper-ikke-profilen) " +
              "evaluated on the stored address verdict with the verifier's own evaluateWideAddressRule(); " +
              "kommuner compared by kommunenummer; an unresolvable kommune goes to the judge. Another stored " +
              "quarantine reason puts the row in blocked_by_other. A first-line hold not stored on the verdict " +
              "(e.g. a NACE flag) is not visible here. Nothing is written.",
            flag_enabled: isWideAddressRuleEnabled(),
            total,
            sum_of_categories: WIDE_RULE_CATEGORIES.reduce((sum, c) => sum + wide[c].count, 0),
            categories: WIDE_RULE_CATEGORIES.map((c) => ({
              category: c,
              label: WIDE_RULE_LABELS[c],
              count: wide[c].count,
              ...(c === "blocked_by_other" ? {} : { otherwise_pool_ready: wide[c].otherwise_pool_ready }),
              ...(c === "to_judge" ? { by_kommune_check: wideJudgeBy } : {}),
              examples: wide[c].examples,
            })),
          },
        }
      : {}),
  });
});

export default router;
