/**
 * lokal-agent-verifier-metric-claims.test.ts — dev-request
 * 2026-11-29-verifier-krav-uten-probe-merkes-metrikk, slice 2.
 *
 * Producer rule (platform-verifier.md §4 «Metric claims»): a claim with no
 * probe rule in §4 is sent with `meta.metric: true`. For lokal-agent-verifier
 * (hourly envelope + bulk sweep) that is every claim except `agents_verified`
 * (§4.10 delta probe) and the `hourly_report` file_deployed claim (§4.4).
 * Pure-function coverage, no DB.
 *
 * Exported runLokalAgentVerifierMetricClaimsTests({log}) -> TestSummary;
 * wired into tests/test.ts.
 * Standalone: npx tsx src/agents/lokal-agent-verifier-metric-claims.test.ts
 */

import {
  buildRunEnvelope,
  pickSlotClaims,
  secondLineJudgeOutageClaim,
  type VerifierResult,
} from "./lokal-agent-verifier";
import { buildSweepRunEnvelopeClaims } from "../services/verifier-sweep";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const SNAPSHOT_COUNTERS = [
  "agents_review_required",
  "agents_pending_verify",
  "agents_data_insufficient",
  "http_unreachable_known_total",
  "brreg_inactive_flagged",
  "agents_domain_incoherent",
];

/** Kinds that keep a probe in platform-verifier §4 and must stay unmarked. */
const PROBED_KINDS = new Set(["agents_verified", "hourly_report"]);

export function runLokalAgentVerifierMetricClaimsTests(opts: { log?: boolean } = {}): TestSummary {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);
    }
  }

  const result = (over: Partial<VerifierResult>): VerifierResult =>
    ({
      agent_id: "x",
      passed: true,
      flags: [],
      fields_verified: [],
      fields_failed: [],
      http_status: 200,
      brreg_status: null,
      new_verification_status: "verified",
      new_enrichment_status: "rich",
      outreach_eligible_at: null,
      cross_source_reason: {},
      url_last_probed: null,
      url_last_status: null,
      url_demoted: false,
      ...over,
    }) as VerifierResult;

  const results = [
    result({ agent_id: "a1", new_verification_status: "verified", pick_slot: "verified_fill" }),
    result({ agent_id: "a2", new_verification_status: "review_required", flags: ["website_unreachable"] }),
  ];
  const snapshotCounts = {
    agents_review_required: 71,
    agents_pending_verify: 5,
    agents_data_insufficient: 3,
    http_unreachable: 40,
    brreg_inactive_flagged: 2,
    agents_domain_incoherent: 0,
  };
  const env: any = buildRunEnvelope({
    run_id: "r",
    started_at: "2026-12-01T00:00:00.000Z",
    finished_at: "2026-12-01T00:01:00.000Z",
    results,
    snapshotCounts,
    snapshotReadAt: "2026-12-01T00:00:00.000Z",
    reportPath: "verifier-runs/2026-12-01/r.md",
  });
  const claims: any[] = env.claims;
  const byKind = (k: string) => claims.find((c) => c.meta?.kind === k);

  // (a) the six snapshot counters are metrics.
  for (const k of SNAPSHOT_COUNTERS) {
    assertEq(byKind(k)?.meta?.metric, true, `mc-01: snapshot counter ${k} carries meta.metric === true`);
  }
  // (b) probed kinds keep no mark.
  assertEq(byKind("agents_verified")?.meta?.metric, undefined, "mc-02: agents_verified (§4.10 probe) is NOT marked");
  assertEq(byKind("hourly_report")?.type, "file_deployed", "mc-03a: hourly_report present as file_deployed");
  assertEq(byKind("hourly_report")?.meta?.metric, undefined, "mc-03: hourly_report (§4.4 probe) is NOT marked");
  // Every other claim is marked, including the controller-read target kinds.
  const unmarked = claims.filter((c) => c.meta?.metric !== true).map((c) => c.meta?.kind).sort();
  assertEq(unmarked, ["agents_verified", "hourly_report"], "mc-04: only the probed kinds are unmarked");
  for (const k of ["outreach_pool_added", "http_unreachable", "agents_newly_verified", "verified_demoted", "verifier_slots_verified_fill"]) {
    assertEq(byKind(k)?.meta?.metric, true, `mc-05: unprobed kind ${k} is marked`);
  }
  // The mark is additive: kind/scope/batch_count/read_at stay as they were.
  assertEq(
    byKind("agents_review_required")?.meta,
    { kind: "agents_review_required", scope: "snapshot", batch_count: 1, metric: true, read_at: "2026-12-01T00:00:00.000Z" },
    "mc-06: snapshot meta keeps its fields, metric added",
  );
  assertEq(byKind("agents_review_required")?.value, 71, "mc-07: value unchanged");
  // Without snapshotCounts the batch-tally fallback is marked too.
  const legacy: any = buildRunEnvelope({ run_id: "r", started_at: "s", finished_at: "f", results });
  for (const k of ["agents_review_required", "agents_pending_verify", "agents_data_insufficient", "brreg_inactive_flagged", "agents_domain_incoherent"]) {
    assertEq(legacy.claims.find((c: any) => c.meta?.kind === k)?.meta?.metric, true, `mc-08: legacy ${k} marked`);
  }
  assertEq(legacy.claims.find((c: any) => c.meta?.kind === "agents_verified")?.meta?.metric, undefined, "mc-09: legacy agents_verified unmarked");

  // N4 (same dev-request, spec point 1): counters nobody reads are in notes,
  // not in claims; counters a charter/controller reads stay claims.
  const n4Results = [
    ...results,
    result({ agent_id: "a3", new_verification_status: "paraply_epost_mangler" as any }),
    result({ agent_id: "a4", new_verification_status: "review_required", email_ownership_unproven: true } as any),
  ];
  const n4: any = buildRunEnvelope({ run_id: "r4", started_at: "s", finished_at: "f", results: n4Results, snapshotCounts });
  for (const k of ["agents_email_ownership_unproven_enforced", "agents_paraply_epost_mangler"]) {
    assertEq(n4.claims.some((c: any) => c.meta?.kind === k), false, `mc-13: unread counter ${k} is not a claim`);
  }
  assertEq(
    String(n4.notes).endsWith("; agents_email_ownership_unproven_enforced=1 agents_paraply_epost_mangler=1"),
    true,
    `mc-14: unread counters are in notes as kind=value (notes: ${n4.notes})`,
  );
  for (const k of ["agents_verified", "outreach_pool_added", "http_unreachable", "agents_newly_verified", "agents_reverified", "verified_demoted", "agents_terminal_unconfirmable", "review_required_reevaluated", "review_required_promoted", "verifier_slots_verified_fill", "verifier_slots_growth_other", "agents_verified_second_line"]) {
    assertEq(n4.claims.some((c: any) => c.meta?.kind === k), true, `mc-15: read counter ${k} is still a claim`);
  }
  assertEq(n4.claims.find((c: any) => c.meta?.kind === "outreach_pool_added")?.meta?.kind, "outreach_pool_added", "mc-16: controller-read outreach_pool_added kept as claim");

  // Shared helpers.
  assertEq(pickSlotClaims([]).every((c) => c.meta.metric === true), true, "mc-10: verifier_slots_* claims marked");
  const outage = secondLineJudgeOutageClaim({ infra_failures: 2, judge_unavailable: 0, first_error: "x" });
  assertEq(outage?.meta.metric, true, "mc-11: second_line_judge_infra_failure marked");
  assertEq(outage?.meta.kind, "second_line_judge_infra_failure", "mc-11b: kind unchanged");

  // Bulk sweep envelope: agents_verified unmarked, everything else marked.
  const sweep = buildSweepRunEnvelopeClaims({
    verified: 5,
    newly_verified: 3,
    outreach_pool_added: 2,
    review_required: 1,
    data_insufficient: 1,
    processed: 9,
  });
  assertEq(
    sweep.filter((c) => c.meta.metric !== true).map((c) => c.meta.kind),
    ["agents_verified"],
    "mc-12: sweep envelope marks every claim but agents_verified",
  );

  return { passed, failed, failures };
}

if (require.main === module) {
  const s = runLokalAgentVerifierMetricClaimsTests({ log: true });
  console.log(`${s.passed} passed, ${s.failed} failed`);
  if (s.failed) {
    console.log(s.failures.join("\n"));
    process.exit(1);
  }
}
