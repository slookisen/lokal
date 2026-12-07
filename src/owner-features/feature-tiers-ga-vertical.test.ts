/**
 * feature-tiers-ga-vertical.test.ts — lokal#1540 r2: the single-subject `ga`
 * grant of ownerFeatureAccess must check the agent's OWN agents.vertical_id
 * (rfbAgentSql), not just the `vertical` argument from the call site.
 *
 * Own in-memory DB (real agents table via __initSchemaForTesting). Exported
 * runFeatureTiersGaVerticalTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/owner-features/feature-tiers-ga-vertical.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const PIL = "gv-pilot";
const RFB = "gv-rfb";
const NULLV = "gv-null";
const DENTAL = "gv-dental";
const EXP = "gv-exp";
const ENV = { OWNER_FEATURES_ALLOWED_SUBJECTS: `rfb:${PIL},rfb:${DENTAL}`, OWNER_FEATURE_TIERS: "product_import=ga" } as NodeJS.ProcessEnv;

export async function runFeatureTiersGaVerticalTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const check = (name: string, cond: boolean, detail = "") => {
    if (cond) { passed++; if (log) console.log(`  ✓ ${name}`); }
    else { failed++; failures.push(`${name}${detail ? ` — ${detail}` : ""}`); if (log) console.log(`  ✗ ${name} ${detail}`); }
  };

  const initMod = require("../database/init") as typeof import("../database/init");
  const be = require("./beta-enrollment") as typeof import("./beta-enrollment");
  const ft = require("./feature-tiers") as typeof import("./feature-tiers");

  const origError = console.error;
  console.error = () => { /* fail-closed paths log; keep the run quiet */ };
  ft.__resetFeatureTierLogForTesting();
  ft.__setRfbAgentLookupForTesting(null);
  const db = new Database(":memory:");
  try {
    initMod.__initSchemaForTesting(db as any);
    be.__setBetaEnrollmentTestDb(db);
    const ins = db.prepare(`
      INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories)
      VALUES (?, ?, 'Testprodusent', 'self', ?, 'https://example.no', 'producer', ?, '["vegetables"]')`);
    for (const id of [PIL, RFB, NULLV, DENTAL, EXP]) ins.run(id, `Gård ${id}`, `${id}@farm.example.no`, `k-${id}`);
    db.prepare("UPDATE agents SET vertical_id = 'rfb' WHERE id = ?").run(RFB);
    db.prepare("UPDATE agents SET vertical_id = 'dental' WHERE id = ?").run(DENTAL);
    db.prepare("UPDATE agents SET vertical_id = 'experiences' WHERE id = ?").run(EXP);
    // A NULL vertical_id (legacy row) COALESCEs to rfb; the column may be NOT NULL in the schema.
    let nullOk = true;
    try { db.prepare("UPDATE agents SET vertical_id = NULL WHERE id = ?").run(NULLV); } catch { nullOk = false; }

    const acc = (id: string, vertical = "rfb") => ft.ownerFeatureAccess("product_import", vertical, id, ENV);

    const r = acc(RFB);
    check("ga: agent with vertical_id rfb → allowed, source ga", r.allowed && r.source === "ga");
    const n = acc(NULLV);
    check(nullOk ? "ga: agent with NULL vertical_id (COALESCE rfb) → allowed, source ga" : "ga: agent default vertical_id (column NOT NULL) → allowed, source ga",
      n.allowed && n.source === "ga");
    const e = acc(EXP);
    check("ga: experiences agent called with vertical rfb → denied", !e.allowed && e.source === null);
    db.prepare("UPDATE agents SET vertical_id = 'dental' WHERE id = ?").run(RFB);
    check("ga: agent switched to dental → denied", !acc(RFB).allowed);
    db.prepare("UPDATE agents SET vertical_id = 'rfb' WHERE id = ?").run(RFB);
    check("ga: unknown agent id (no row) → denied", !acc("gv-nonexistent").allowed);
    check("ga: ownerFeatureAllowed boolean agrees", ft.ownerFeatureAllowed("product_import", "rfb", RFB, ENV) && !ft.ownerFeatureAllowed("product_import", "rfb", EXP, ENV));

    const p = acc(PIL);
    check("pilot: pilot-list subject allowed, source pilot", p.allowed && p.source === "pilot");
    const pd = acc(DENTAL);
    check("pilot: pilot-listed subject allowed even when its row is dental (unchanged, checked first)", pd.allowed && pd.source === "pilot");

    // Fail closed: DB error in the lookup.
    be.__setBetaEnrollmentTestDb({ prepare() { throw new Error("db down"); } });
    check("DB error → denied (fail closed)", !acc(RFB).allowed);
    check("DB error, pilot subject still allowed", acc(PIL).allowed);
    be.__setBetaEnrollmentTestDb(db);
    ft.__setRfbAgentLookupForTesting(() => { throw new Error("lookup exploded"); });
    check("lookup throws → denied", !acc(RFB).allowed);
    ft.__setRfbAgentLookupForTesting(() => ("yes" as unknown as boolean));
    check("non-boolean lookup answer → denied", !acc(RFB).allowed);
    ft.__setRfbAgentLookupForTesting(null);

    // Not ga: the lookup is not consulted (pilot tier, no DB access needed).
    be.__setBetaEnrollmentTestDb({ prepare() { throw new Error("must not be touched"); } });
    const pilotEnv = { OWNER_FEATURES_ALLOWED_SUBJECTS: `rfb:${PIL}` } as NodeJS.ProcessEnv;
    check("pilot tier: non-pilot owner denied without touching the DB", !ft.ownerFeatureAccess("product_import", "rfb", RFB, pilotEnv).allowed);
    be.__setBetaEnrollmentTestDb(db);
    check("other vertical argument still denied before any lookup", !ft.ownerFeatureAccess("product_import", "dental", RFB, ENV).allowed);
  } catch (err: any) {
    failed++;
    failures.push(`unexpected error: ${err?.stack || err?.message || err}`);
  } finally {
    be.__setBetaEnrollmentTestDb(null);
    ft.__setRfbAgentLookupForTesting(null);
    ft.__resetFeatureTierLogForTesting();
    console.error = origError;
    try { db.close(); } catch { /* ignore */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runFeatureTiersGaVerticalTests({ log: true }).then((r) => {
    console.log(`\nfeature-tiers-ga-vertical: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(`  FAIL ${f}`);
    process.exit(r.failed === 0 ? 0 : 1);
  });
}
