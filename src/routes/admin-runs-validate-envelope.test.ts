/**
 * admin-runs-validate-envelope.test.ts — POST /admin/runs envelope shape.
 *
 * validateEnvelope() (src/routes/admin-runs.ts) answered ok for a run-envelope
 * with run_id "experiences-harvest-" (a prefix with nothing after the last
 * hyphen) and started_at "" — the POST got HTTP 200. These cases now give
 * ok:false (the handler turns that into 400). A MISSING started_at must stay
 * accepted (normalizeEnvelopeTimes() clamps it to ingest-time).
 *
 * Pure, synchronous: no DB, no router, no globals.
 * Exported runAdminRunsValidateEnvelopeTests({log}) -> TestSummary; wired
 * into tests/test.ts.
 * Standalone: npx tsx src/routes/admin-runs-validate-envelope.test.ts
 */

import { validateEnvelope } from "./admin-runs";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runAdminRunsValidateEnvelopeTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const summary: TestSummary = { passed: 0, failed: 0, failures: [] };
  const check = (cond: boolean, name: string) => {
    if (cond) {
      summary.passed++;
      if (opts.log) console.log(`  ✓ ${name}`);
    } else {
      summary.failed++;
      summary.failures.push(name);
      if (opts.log) console.log(`  ✗ ${name}`);
    }
  };
  const base = { agent: "experiences-harvest", status: "completed", claims: [] as unknown[] };
  const reasonOf = (r: ReturnType<typeof validateEnvelope>) => (r.ok ? "" : r.reason);

  // The reported envelope: prefix-only run_id + empty started_at.
  const r1 = validateEnvelope({ ...base, run_id: "experiences-harvest-", started_at: "" });
  check(r1.ok === false, "ve-1: prefix-only run_id + empty started_at is rejected");
  check(reasonOf(r1).includes("run_id has no value after its prefix"), "ve-1: reason names the prefix-only run_id");

  // Valid run_id, empty / whitespace started_at.
  const good = "experiences-harvest-2026-12-13T1200Z";
  const r2 = validateEnvelope({ ...base, run_id: good, started_at: "" });
  check(r2.ok === false && reasonOf(r2) === "started_at must not be empty", "ve-2: started_at \"\" is rejected");
  const r3 = validateEnvelope({ ...base, run_id: good, started_at: "   " });
  check(r3.ok === false && reasonOf(r3) === "started_at must not be empty", "ve-3: whitespace started_at is rejected");

  // Bad run_ids.
  const badRunIds: Array<[string, unknown]> = [
    ["empty", ""],
    ["whitespace", "   "],
    ["lone hyphen", "-"],
    ["number", 123],
  ];
  for (const [label, run_id] of badRunIds) {
    const r = validateEnvelope({ ...base, run_id, started_at: "2026-12-13T12:00:00Z" });
    check(r.ok === false, `ve-4: run_id ${label} is rejected`);
  }
  const rEmpty = validateEnvelope({ ...base, run_id: "", started_at: "2026-12-13T12:00:00Z" });
  check(reasonOf(rEmpty) === "run_id must be a non-empty string", "ve-4: empty run_id reason");
  const rLong = validateEnvelope({ ...base, run_id: "x".repeat(100) + "-" });
  check(rLong.ok === false && reasonOf(rLong).length < 120, "ve-4: prefix-only reason truncates the value");

  // Valid envelope.
  const r5 = validateEnvelope({ ...base, run_id: good, started_at: "2026-12-13T12:00:00.000Z" });
  check(r5.ok === true, "ve-5: valid envelope is ok");

  // Missing started_at stays accepted (no regression).
  const r6 = validateEnvelope({ ...base, run_id: good });
  check(r6.ok === true, "ve-6: missing started_at is still ok");

  // Hyphens inside the run_id are fine.
  const r7 = validateEnvelope({
    ...base,
    run_id: "run-2026-12-13T135727-5a7a7d-platform-orchestrator-rfb",
    started_at: "2026-12-13T13:57:27Z",
  });
  check(r7.ok === true, "ve-7: run_id with inner hyphens is ok");

  return summary;
}

if (require.main === module) {
  runAdminRunsValidateEnvelopeTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed ? 1 : 0);
  });
}
