/**
 * cross-source-same-postcode-g2.test.ts — dev-request
 * 2026-11-15-rfb-adressekonflikt-smal-regel-torrkjoring, skive G2: the
 * same-postcode address rule in crossSourceAgreement()
 * (src/services/cross-source-validator.ts), behind
 * RFB_ADDRESS_SAME_POSTCODE_RULE_ENABLED (on only when exactly "1").
 *
 * Covers:
 *   AK3  flag off ("0", "true", unset) → every representative input gives
 *        the same result as with the env unset (deep-equal), and that result
 *        equals the pre-change expectation pinned below.
 *   AK4  flag on → two Tier-A/B sources, different street, same postcode →
 *        pool_eligible, no conflict, same_postcode_rule: true; different
 *        postcodes / a missing postcode / a Tier-C pair → unchanged.
 *   ovr  opts.samePostcodeRule overrides the env both ways.
 *   iso  phone / business_status are never touched by the rule.
 *
 * All names and addresses are fictitious.
 *
 * Exported runCrossSourceSamePostcodeG2Tests({log}) -> TestSummary, wired
 * into tests/test.ts. Standalone:
 *   npx tsx src/services/cross-source-same-postcode-g2.test.ts
 */

import { crossSourceAgreement, isSamePostcodeRuleEnabled } from "./cross-source-validator";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const ENV = "RFB_ADDRESS_SAME_POSTCODE_RULE_ENABLED";

function rec(source_type: string, value: string) {
  return { value, source_type, fetched_at: "2026-11-01T00:00:00Z" };
}

// Representative provenance inputs (address field).
const FIXTURES: Record<string, Record<string, unknown>> = {
  same_pc_diff_street: {
    address: [rec("homepage", "Testveien 1, 0150 Oslo"), rec("google_places", "Annenveien 2, 0150 Oslo")],
  },
  diff_pc: {
    address: [rec("homepage", "Testveien 1, 0150 Oslo"), rec("brreg", "Kontorgata 4, 5003 Bergen")],
  },
  missing_pc: {
    address: [rec("homepage", "Testgata 5"), rec("google_places", "Testgata 6, 0150 Oslo")],
  },
  tier_c_pair: {
    address: [rec("homepage", "Testveien 1, 0150 Oslo"), rec("osm", "Annenveien 2, 0150 Oslo")],
  },
  single_source: {
    address: [rec("homepage", "Testveien 1, 0150 Oslo")],
  },
  agreeing_pair: {
    address: [rec("homepage", "Testveien 1, 0150 Oslo"), rec("google_places", "Testveien 1, 0150 Oslo")],
  },
  three_same_pc: {
    address: [
      rec("homepage", "Testveien 1, 0150 Oslo"),
      rec("google_places", "Annenveien 2, 0150 Oslo"),
      rec("brreg", "Postboks 3, 0150 Oslo"),
    ],
  },
};

// Pre-change expectations (the result before G2, and with the flag off).
const PRE_CHANGE: Record<string, unknown> = {
  same_pc_diff_street: {
    agree: false, source_count: 2, sources_used: ["homepage", "google_places"], verdict: "review_required",
    conflict: {
      values: [
        { source: "homepage", value: "Testveien 1, 0150 Oslo" },
        { source: "google_places", value: "Annenveien 2, 0150 Oslo" },
      ],
      severity: "major",
    },
  },
  diff_pc: {
    agree: false, source_count: 2, sources_used: ["homepage", "brreg"], verdict: "review_required",
    conflict: {
      values: [
        { source: "homepage", value: "Testveien 1, 0150 Oslo" },
        { source: "brreg", value: "Kontorgata 4, 5003 Bergen" },
      ],
      severity: "major",
    },
  },
  missing_pc: {
    agree: false, source_count: 2, sources_used: ["homepage", "google_places"], verdict: "review_required",
    conflict: {
      values: [
        { source: "homepage", value: "Testgata 5" },
        { source: "google_places", value: "Testgata 6, 0150 Oslo" },
      ],
      severity: "major",
    },
  },
  tier_c_pair: {
    agree: false, source_count: 2, sources_used: ["homepage", "osm"], verdict: "review_required",
    conflict: {
      values: [
        { source: "homepage", value: "Testveien 1, 0150 Oslo" },
        { source: "osm", value: "Annenveien 2, 0150 Oslo" },
      ],
      severity: "major",
    },
  },
  single_source: {
    agree: false, source_count: 1, sources_used: ["homepage"], verdict: "review_required",
  },
  agreeing_pair: {
    agree: true, source_count: 2, sources_used: ["homepage", "google_places"], verdict: "pool_eligible",
  },
  three_same_pc: {
    agree: false, source_count: 3, sources_used: ["homepage", "google_places", "brreg"], verdict: "review_required",
    conflict: {
      values: [
        { source: "homepage", value: "Testveien 1, 0150 Oslo" },
        { source: "google_places", value: "Annenveien 2, 0150 Oslo" },
        { source: "brreg", value: "Postboks 3, 0150 Oslo" },
      ],
      severity: "major",
    },
  },
};

export async function runCrossSourceSamePostcodeG2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
      const msg = `✗ ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }

  const prev = process.env[ENV];
  const setEnv = (v: string | undefined) => {
    if (v === undefined) delete process.env[ENV];
    else process.env[ENV] = v;
  };
  const run = (name: string, o: { samePostcodeRule?: boolean } = {}) =>
    crossSourceAgreement(FIXTURES[name], "address", { ownName: "Testgard", ...o });

  try {
    // ── AK3: flag off → byte-identical to env unset and to pre-change ──
    setEnv(undefined);
    assertEq(isSamePostcodeRuleEnabled(), false, "ak3-0: unset → rule off");
    const unset: Record<string, unknown> = {};
    for (const name of Object.keys(FIXTURES)) {
      unset[name] = run(name);
      assertEq(unset[name], PRE_CHANGE[name], `ak3-pre ${name}: env unset == pre-change expectation`);
    }
    for (const off of ["0", "true", "yes", " 1", ""]) {
      setEnv(off);
      assertEq(isSamePostcodeRuleEnabled(), false, `ak3-flag ${JSON.stringify(off)}: rule off`);
      for (const name of Object.keys(FIXTURES)) {
        assertEq(run(name), unset[name], `ak3 ${JSON.stringify(off)} ${name}: deep-equal to env unset`);
      }
    }

    // ── AK4: flag on ──
    setEnv("1");
    assertEq(isSamePostcodeRuleEnabled(), true, "ak4-0: \"1\" → rule on");
    const on = run("same_pc_diff_street");
    assertEq(on, {
      agree: true, source_count: 2, sources_used: ["homepage", "google_places"], verdict: "pool_eligible",
      same_postcode_rule: true,
    }, "ak4-1: same postcode, different street → pool_eligible, same_postcode_rule");
    assertEq("conflict" in on, false, "ak4-1b: no conflict object");
    assertEq(run("three_same_pc").verdict, "pool_eligible", "ak4-2: three Tier-A/B, one postcode → pool_eligible");
    assertEq(run("diff_pc"), PRE_CHANGE.diff_pc, "ak4-3: different postcodes → unchanged review_required + conflict");
    assertEq(run("missing_pc"), PRE_CHANGE.missing_pc, "ak4-4: a missing postcode → unchanged review_required");
    assertEq(run("tier_c_pair"), PRE_CHANGE.tier_c_pair, "ak4-5: Tier-C pair, same postcode → unchanged");
    assertEq(run("single_source"), PRE_CHANGE.single_source, "ak4-6: single source → unchanged");
    assertEq(run("agreeing_pair"), PRE_CHANGE.agreeing_pair, "ak4-7: agreeing pair → unchanged (no marker)");
    // A Tier-C third value does not block the rule (only Tier-A/B postcodes count).
    assertEq(
      crossSourceAgreement({
        address: [...(FIXTURES.same_pc_diff_street.address as any[]), rec("osm", "Tredjeveien 3, 5003 Bergen")],
      }, "address").verdict,
      "pool_eligible",
      "ak4-8: Tier-C value with another postcode is outside the high-quality set",
    );

    // ── ovr: samePostcodeRule overrides the env ──
    setEnv(undefined);
    assertEq(run("same_pc_diff_street", { samePostcodeRule: true }), on, "ovr-1: env unset + samePostcodeRule:true == flag on");
    setEnv("0");
    assertEq(run("same_pc_diff_street", { samePostcodeRule: true }).same_postcode_rule, true, "ovr-2: env 0 + override on");
    assertEq(run("diff_pc", { samePostcodeRule: true }), PRE_CHANGE.diff_pc, "ovr-3: override on, different postcodes unchanged");
    setEnv("1");
    assertEq(run("same_pc_diff_street", { samePostcodeRule: false }), PRE_CHANGE.same_pc_diff_street, "ovr-4: env 1 + override off");

    // ── iso: other fields untouched ──
    const phone = { phone: [rec("homepage", "+47 91234567"), rec("google_places", "+47 98765432")] };
    const status = { business_status: [rec("homepage", "OPERATIONAL"), rec("brreg", "closed")] };
    setEnv(undefined);
    const phoneOff = crossSourceAgreement(phone, "phone");
    const statusOff = crossSourceAgreement(status, "business_status");
    setEnv("1");
    assertEq(crossSourceAgreement(phone, "phone"), phoneOff, "iso-1: phone unchanged with flag on");
    assertEq(crossSourceAgreement(status, "business_status"), statusOff, "iso-2: business_status unchanged with flag on");
  } catch (err: any) {
    failed++;
    failures.push("cross-source-same-postcode-g2: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    setEnv(prev);
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runCrossSourceSamePostcodeG2Tests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed === 0 ? 0 : 1);
  });
}
