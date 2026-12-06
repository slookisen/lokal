/**
 * lokal-agent-verifier-address-wide-rule.test.ts — dev-request
 * 2026-11-29-rfb-adresseregel-vid-adressen-stopper-ikke-profilen (spec 1–7).
 *
 * The wide address rule in runVerifierBatch, behind
 * RFB_ADDRESS_WIDE_RULE_ENABLED (on only when exactly "1"):
 *
 *   AK1  address conflict inside one kommune, otherwise passing → verified
 *        with the flag on (address marked uncertain, judge not called);
 *        review_required and no marker with the flag off.
 *   AK1b one address source (address_uncorroborated) → verified, flag on.
 *   AK2  addresses in two kommuner → the second-line judge is called with both
 *        addresses as evidence; no → review_required; yes → verified;
 *        no verdict (infra failure) → review_required.
 *   AK3  Herøy (1515) vs Herøy (1818): same name, different kommunenummer →
 *        different → judge.
 *   Non-change: another guard still holds (judge not called); data_insufficient
 *   untouched; other vertical untouched; profile address never changed; with
 *   the second line also on, a judge "no" is not overridden by a second call.
 *
 * Same harness as lokal-agent-verifier-second-line-after-enrichment.test.ts
 * (in-memory DB, injected judge, no network). Names and addresses are
 * fictitious; postnumre are real Kartverket numbers.
 * Standalone: npx tsx src/agents/lokal-agent-verifier-address-wide-rule.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const WIDE = "RFB_ADDRESS_WIDE_RULE_ENABLED";
const SECOND = "RFB_SECOND_LINE_VERIFICATION_ENABLED";
const G2 = "RFB_ADDRESS_SAME_POSTCODE_RULE_ENABLED";

export function runLokalAgentVerifierAddressWideRuleTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }

  return (async () => {
    const { runVerifierBatch } = require("./lokal-agent-verifier") as typeof import("./lokal-agent-verifier");
    const wideMod = require("../services/address-wide-rule") as typeof import("../services/address-wide-rule");

    const prevDb = initMod.getDb();
    const prev = { wide: process.env[WIDE], second: process.env[SECOND], g2: process.env[G2] };
    const db = new Database(":memory:");
    try {
      db.pragma("journal_mode = DELETE");
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);
      delete process.env[G2];

      const insertAgent = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, is_verified, vertical_id)
         VALUES (?, ?, 'test agent', 'test', 'x@example.com', ?, 'producer', ?, 0, ?)`,
      );
      const insertKnowledge = db.prepare(
        `INSERT INTO agent_knowledge
           (agent_id, address, phone, email, website, about, products, field_provenance,
            verification_status, enrichment_status, verified_second_line, verified_second_line_sources)
         VALUES (?, 'Profilveien 1, 0150 Oslo', '91234567', ?, ?, ?, ?, ?, ?, 'rich', ?, ?)`,
      );

      const rec = (source_type: string, value: string) => ({ value, source_type, fetched_at: "2026-11-01T00:00:00Z" });
      const SAME_KOMMUNE = { address: [rec("homepage", "Gardsvegen 3, 0151 Oslo"), rec("google_places", "Kontorveien 2, 0150 Oslo")] };
      const ONE_SOURCE = { address: [rec("google_places", "Testveien 1, 0150 Oslo")] };
      const TWO_KOMMUNER = { address: [rec("homepage", "Gardsgata 4, 0150 Oslo"), rec("google_places", "Kontorgata 4, 5003 Bergen")] };
      const HEROY = { address: [rec("homepage", "Strandvegen 1, 6070 Tjørvåg"), rec("google_places", "Strandvegen 1, 8842 Brasøy")] };

      function seed(id: string, o: {
        field_provenance?: Record<string, unknown>;
        email?: string;
        agentUrl?: string;
        vertical?: string;
        status?: string;
        verifiedSecondLine?: 0 | 1;
      } = {}): void {
        insertAgent.run(id, "Testgård " + id, o.agentUrl ?? "https://testgard.no", "key-" + id, o.vertical ?? "rfb");
        const vsl = o.verifiedSecondLine ?? 0;
        insertKnowledge.run(
          id,
          o.email ?? "kari@testgard.no",
          "https://testgard.no",
          "En liten gård som selger egg og grønnsaker direkte fra tunet. Familiedrevet i tre generasjoner, med gårdsbutikk.",
          JSON.stringify([{ name: "Egg" }, { name: "Poteter" }, { name: "Honning" }]),
          JSON.stringify(o.field_provenance ?? SAME_KOMMUNE),
          o.status ?? "review_required",
          vsl,
          vsl ? '["own_website"]' : null,
        );
      }

      function row(id: string): any {
        return db.prepare(
          `SELECT verification_status, verified_second_line, address, verification_review_reason
             FROM agent_knowledge WHERE agent_id = ?`,
        ).get(id);
      }

      function pickOnly(id: string) {
        return (dbi: any) => dbi.prepare(
          `SELECT a.id, a.name, a.url AS agent_url, a.city AS location_city, a.is_verified,
                  k.email, k.phone, k.address, k.website, k.about, k.products, k.field_provenance,
                  k.verification_status, k.enrichment_status,
                  k.last_verified_at, k.last_http_check_at, k.last_http_status
             FROM agents a INNER JOIN agent_knowledge k ON k.agent_id = a.id
            WHERE a.id = ?`,
        ).all(id);
      }

      let judgeCalls = 0;
      let lastJudgeParams: any = null;
      const approve = async (p: any) => { judgeCalls++; lastJudgeParams = p; return { approved: true, reason: "samme virksomhet" }; };
      const reject = async (p: any) => { judgeCalls++; lastJudgeParams = p; return { approved: false, reason: "ulike virksomheter" }; };
      const outage = async (p: any) => {
        judgeCalls++; lastJudgeParams = p;
        return { approved: false, reason: "network error", infraFailure: true as const };
      };

      async function runOne(id: string, env: { wide?: string; second?: string }, judgeFn: any) {
        judgeCalls = 0;
        lastJudgeParams = null;
        if (env.wide === undefined) delete process.env[WIDE]; else process.env[WIDE] = env.wide;
        if (env.second === undefined) delete process.env[SECOND]; else process.env[SECOND] = env.second;
        const result = await runVerifierBatch({
          db,
          pickFn: pickOnly(id),
          headProbe: async () => 200,
          brregLookup: null,
          urlProbeFetch: (async () => ({ status: 200 })) as any,
          secondLineJudgeFn: judgeFn,
        });
        return result.results[0];
      }

      // ── pure helpers ──────────────────────────────────────────────────
      assertEq(wideMod.compareKommuner([{ kommunenummer: "0301" }, { kommunenummer: "0301" }]), "same", "p1: same kommunenummer → same");
      assertEq(wideMod.compareKommuner([{ kommunenummer: "1515" }, { kommunenummer: "1818" }]), "different", "p2: AK3 1515 vs 1818 → different");
      assertEq(wideMod.compareKommuner([{ kommunenummer: null }, { kommunenummer: "0301" }]), "unknown", "p3: unresolvable → unknown, not same");
      assertEq(wideMod.compareKommuner([{ kommunenummer: "0301" }]), "single_source", "p4: one value → single_source");
      const heroyVals = HEROY.address.map((r) => wideMod.describeWideRuleAddress(r.source_type, r.value));
      assertEq(heroyVals.map((v) => v.kommunenummer), ["1515", "1818"], "p5: AK3 Herøy postnumre resolve to two kommunenumre");
      assertEq(
        wideMod.evaluateWideAddressRule({ verdict: "pool_eligible" }, {}),
        null,
        "p6: pool_eligible address → rule does not apply",
      );
      assertEq(
        wideMod.evaluateWideAddressRule({ verdict: "data_insufficient" }, {}),
        null,
        "p7: data_insufficient address → rule does not apply",
      );
      assertEq(
        wideMod.evaluateWideAddressRule(
          { verdict: "review_required", conflict: { values: [{ source: "homepage", value: "Storgata 1000" }, { source: "brreg", value: "Storgata 1, 0150 Oslo" }], severity: "major" } },
          {},
        )?.decision,
        "judge",
        "p8: a house number is not read as a postcode → kommune unknown → judge",
      );
      const prevWideEnv = process.env[WIDE];
      process.env[WIDE] = "true";
      assertEq(wideMod.isWideAddressRuleEnabled(), false, "p9: flag is on only for exactly \"1\"");
      process.env[WIDE] = "1";
      assertEq(wideMod.isWideAddressRuleEnabled(), true, "p10: \"1\" → on");
      if (prevWideEnv === undefined) delete process.env[WIDE]; else process.env[WIDE] = prevWideEnv;

      // ── spec 4: the marker in GET /admin/pool-blocker-explain ─────────
      {
        const pbe = require("../routes/admin-pool-blocker-explain") as typeof import("../routes/admin-pool-blocker-explain");
        const stored = {
          address: { verdict: "review_required" as const, conflict: { values: [], severity: "major" as const } },
          address_uncertain: {
            rule: "wide", reason: "address_conflict", kommune_check: "different", decision: "judge",
            values: [{ source: "homepage", postcode: "0150", kommunenummer: "0301", kommune: "Oslo" }],
            judge: { approved: false, reason: "ulike virksomheter" },
          },
        };
        const view = pbe.addressUncertainView(stored);
        assertEq(
          [view?.reason, view?.kommune_check, view?.decision, view?.judge?.approved, view?.judge?.reason],
          ["address_conflict", "different", "judge", false, "ulike virksomheter"],
          "pbe-1: addressUncertainView shows reason, kommune check and the judge's verdict",
        );
        assertEq(pbe.addressUncertainView({ address: { verdict: "review_required" } }), null, "pbe-2: no marker -> null");
        assertEq(
          pbe.quarantineReasons(null, stored),
          ["quarantine:address_conflict(major)", "quarantine:address_wide_rule_judge_rejected"],
          "pbe-3: judge no -> its own quarantine reason",
        );
        assertEq(
          pbe.quarantineReasons(null, { ...stored, address_uncertain: { ...stored.address_uncertain, judge: { approved: false, infra_failure: true } } }),
          ["quarantine:address_conflict(major)"],
          "pbe-4: judge outage is not reported as a rejection",
        );
        assertEq(
          pbe.quarantineReasons(null, { address: stored.address }),
          ["quarantine:address_conflict(major)"],
          "pbe-5: without a marker the reasons are as before",
        );
      }

      // ── AK1: same kommune, otherwise passing ─────────────────────────
      seed("ak1-off");
      {
        const r = await runOne("ak1-off", {}, approve);
        assertEq(r.passed, true, "ak1-0: fixture sanity — first-line gate passes");
        assertEq(r.new_verification_status, "review_required", "ak1-1: flag off → review_required as today");
        assertEq((r.cross_source_reason as any).address_uncertain, undefined, "ak1-2: flag off → no marker");
        assertEq(judgeCalls, 0, "ak1-3: flag off → judge not called");
      }
      seed("ak1-zero");
      {
        const r = await runOne("ak1-zero", { wide: "0" }, approve);
        assertEq(r.new_verification_status, "review_required", "ak1-4: flag \"0\" → review_required");
        assertEq((r.cross_source_reason as any).address_uncertain, undefined, "ak1-5: flag \"0\" → no marker");
      }
      seed("ak1-on");
      {
        const r = await runOne("ak1-on", { wide: "1" }, approve);
        assertEq(r.new_verification_status, "verified", "ak1-6: flag on → verified");
        assertEq(judgeCalls, 0, "ak1-7: same kommune → judge not called");
        const csr = r.cross_source_reason as any;
        assertEq(csr.address?.verdict, "review_required", "ak1-8: stored address verdict unchanged (review_required)");
        assertEq(
          [csr.address_uncertain?.rule, csr.address_uncertain?.reason, csr.address_uncertain?.kommune_check, csr.address_uncertain?.decision],
          ["wide", "address_conflict", "same", "pass"],
          "ak1-9: address marked uncertain with its reason",
        );
        const k = row("ak1-on");
        assertEq(k.verification_status, "verified", "ak1-10: DB verified");
        assertEq(k.address, "Profilveien 1, 0150 Oslo", "ak1-11: profile address unchanged");
        assertEq(JSON.parse(k.verification_review_reason).address_uncertain?.reason, "address_conflict", "ak1-12: marker persisted");
        assertEq(k.verified_second_line, 0, "ak1-13: verified_second_line not set by the wide rule");
      }
      seed("ak1b", { field_provenance: ONE_SOURCE });
      {
        const r = await runOne("ak1b", { wide: "1" }, approve);
        assertEq(r.new_verification_status, "verified", "ak1b-1: one source, flag on → verified");
        assertEq(
          [(r.cross_source_reason as any).address_uncertain?.reason, (r.cross_source_reason as any).address_uncertain?.kommune_check],
          ["address_uncorroborated", "single_source"],
          "ak1b-2: marker reason address_uncorroborated",
        );
        assertEq(judgeCalls, 0, "ak1b-3: judge not called");
      }

      // ── AK2: two kommuner → judge ────────────────────────────────────
      seed("ak2-off", { field_provenance: TWO_KOMMUNER });
      {
        const r = await runOne("ak2-off", {}, approve);
        assertEq(r.new_verification_status, "review_required", "ak2-0: flag off → review_required, judge not called");
        assertEq(judgeCalls, 0, "ak2-0b: flag off → judge not called");
      }
      seed("ak2-no", { field_provenance: TWO_KOMMUNER });
      {
        const r = await runOne("ak2-no", { wide: "1" }, reject);
        assertEq(judgeCalls, 1, "ak2-1: judge called once");
        assertEq(r.new_verification_status, "review_required", "ak2-2: judge no → review_required");
        const m = (r.cross_source_reason as any).address_uncertain;
        assertEq([m?.kommune_check, m?.decision, m?.judge?.approved], ["different", "judge", false], "ak2-3: marker records the judge's no");
        const ev = JSON.stringify(lastJudgeParams?.evidence ?? []);
        assertEq(
          [ev.includes("Gardsgata 4, 0150 Oslo"), ev.includes("Kontorgata 4, 5003 Bergen"), lastJudgeParams?.fenceEvidence],
          [true, true, true],
          "ak2-4: both addresses given to the judge as (fenced) evidence",
        );
        assertEq(row("ak2-no").verification_status, "review_required", "ak2-5: DB review_required");
      }
      seed("ak2-yes", { field_provenance: TWO_KOMMUNER });
      {
        const r = await runOne("ak2-yes", { wide: "1" }, approve);
        assertEq(r.new_verification_status, "verified", "ak2-6: judge yes → verified");
        assertEq((r.cross_source_reason as any).address_uncertain?.judge?.approved, true, "ak2-7: marker records the judge's yes");
        assertEq(r.verified_second_line, false, "ak2-8: not stamped as second-line verified");
      }
      seed("ak2-outage", { field_provenance: TWO_KOMMUNER });
      {
        const r = await runOne("ak2-outage", { wide: "1" }, outage);
        assertEq(r.new_verification_status, "review_required", "ak2-9: judge outage → never approved");
        assertEq((r.cross_source_reason as any).address_uncertain?.judge?.infra_failure, true, "ak2-10: outage recorded");
      }
      // Second line also on, row already second-line verified: the judge's no
      // is not overridden by a second judge call (demotedOnlyByCrossSource).
      seed("ak2-sl", { field_provenance: TWO_KOMMUNER, status: "verified", verifiedSecondLine: 1 });
      {
        const r = await runOne("ak2-sl", { wide: "1", second: "true" }, reject);
        assertEq(judgeCalls, 1, "ak2-11: second line on → still exactly one judge call");
        assertEq(r.new_verification_status, "review_required", "ak2-12: judge no stands with the second line on");
      }

      // ── AK3: Herøy / Herøy ───────────────────────────────────────────
      seed("ak3", { field_provenance: HEROY });
      {
        const r = await runOne("ak3", { wide: "1" }, reject);
        assertEq(judgeCalls, 1, "ak3-1: same kommune name, different number → judge called");
        assertEq((r.cross_source_reason as any).address_uncertain?.kommune_check, "different", "ak3-2: kommune_check different");
        assertEq(r.new_verification_status, "review_required", "ak3-3: judge no → review_required");
      }

      // ── Non-change ───────────────────────────────────────────────────
      // Another guard holds (domain incoherent: e-mail on another domain).
      seed("nc-guard", { field_provenance: TWO_KOMMUNER, email: "post@annenbedrift.no" });
      {
        const r = await runOne("nc-guard", { wide: "1" }, approve);
        assertEq(r.new_verification_status, "review_required", "nc-1: another guard still holds → review_required");
        assertEq(judgeCalls, 0, "nc-2: judge not called when another guard holds");
      }
      seed("nc-guard-same", { email: "post@annenbedrift.no" });
      {
        const r = await runOne("nc-guard-same", { wide: "1" }, approve);
        assertEq(r.new_verification_status, "review_required", "nc-3: same-kommune row with another guard → review_required");
      }
      seed("nc-insufficient", { field_provenance: {} });
      {
        const r = await runOne("nc-insufficient", { wide: "1" }, approve);
        assertEq(r.new_verification_status, "data_insufficient", "nc-4: no address at all → data_insufficient unchanged");
        assertEq((r.cross_source_reason as any).address_uncertain, undefined, "nc-5: no marker");
      }
      seed("nc-vertical", { vertical: "dental" });
      {
        const r = await runOne("nc-vertical", { wide: "1" }, approve);
        assertEq(r.new_verification_status, "review_required", "nc-6: other vertical → unchanged");
        assertEq((r.cross_source_reason as any).address_uncertain, undefined, "nc-7: other vertical → no marker");
      }
    } catch (err: any) {
      failed++;
      failures.push("address-wide-rule: unexpected error: " + String(err?.stack || err?.message || err));
    } finally {
      for (const [k, v] of [[WIDE, prev.wide], [SECOND, prev.second], [G2, prev.g2]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try {
        initMod.__setDbForTesting(prevDb);
      } catch {
        /* best-effort restore */
      }
      db.close();
    }
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runLokalAgentVerifierAddressWideRuleTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed === 0 ? 0 : 1);
  });
}
