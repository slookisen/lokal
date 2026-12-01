/**
 * admin-verifier-claim-counts-http-unreachable.test.ts — dev-request
 * 2026-10-26-lokal-agent-verifier-snapshot-drift-toleranse, slice 6.
 *
 * The http_unreachable gauge (claim meta kind http_unreachable_known_total,
 * endpoint kind http_unreachable, k.homepage_unreachable_since IS NOT NULL)
 * drifts between the agent's read and a later read. Since dev-request
 * 2026-11-29-verifier-krav-uten-probe-merkes-metrikk the snapshot counters
 * are metric claims and the verifier no longer compares them, so the
 * snapshotClaimDecision tolerance rules are gone; only the endpoint
 * contract is covered here.
 *
 * Coverage:
 *   - Endpoint: http_unreachable snapshot response keys unchanged; a clear and
 *     a new park after the read move the count by 2;
 *     drift_since on http_unreachable is still a 400.
 *
 * Exported runAdminVerifierClaimCountsHttpUnreachableTests({log}) -> TestSummary;
 * wired into tests/test.ts.
 * Standalone: npx tsx src/routes/admin-verifier-claim-counts-http-unreachable.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function callRoute(router: any, url: string, headers: Record<string, string>): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const [path, qs] = url.split("?");
    const req: any = {
      method: "GET",
      url,
      originalUrl: url,
      path,
      query: Object.fromEntries(new URLSearchParams(qs || "")),
      headers,
      ip: "127.0.0.1",
      get(name: string) {
        return headers[name.toLowerCase()];
      },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
      end() {
        resolve({ status: this.statusCode, body: undefined });
        return this;
      },
    };
    router.handle(req, res, (err?: any) => {
      resolve({ status: err ? 500 : 0, body: err ? { error: String(err) } : undefined });
    });
  });
}

export function runAdminVerifierClaimCountsHttpUnreachableTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
    const prevDb = initMod.getDb();
    const testKey = process.env.ADMIN_KEY || "admin-verifier-claim-counts-hu-test-key";
    const prevAdminKey = process.env.ADMIN_KEY;
    process.env.ADMIN_KEY = testKey;

    try {
      delete require.cache[require.resolve("./admin-verifier-claim-counts")];
      const mod = require("./admin-verifier-claim-counts") as typeof import("./admin-verifier-claim-counts");

      // ── Endpoint: gauge moves by 2 after the read.
      const db = new Database(":memory:");
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);
      const insAgent = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, is_active)
         VALUES (?, ?, 'test agent', 'test', 'x@example.com', 'https://example.no', 'producer', ?, 1)`,
      );
      const insKnow = db.prepare(
        `INSERT INTO agent_knowledge (agent_id, verification_status, homepage_unreachable_since, updated_at, about, field_provenance)
         VALUES (?, 'verified', ?, '2026-11-01 00:00:00', 'A test farm shop', '{}')`,
      );
      for (let i = 0; i < 12; i++) {
        insAgent.run(`hu-${i}`, `hu-${i} AS`, `key-hu-${i}`);
        insKnow.run(`hu-${i}`, i < 5 ? "2026-11-10T08:00:00.000Z" : null);
      }
      const router = mod.default;
      const get = (qs: string) => callRoute(router, `/?${qs}`, { "x-admin-key": testKey });

      const r0 = await get("kind=http_unreachable&mode=snapshot");
      assertEq(
        [r0.status, Object.keys(r0.body).sort(), r0.body.count],
        [200, ["count", "kind", "mode", "sample", "since", "success", "until"], 5],
        "hu-16: snapshot response keys unchanged, count = 5",
      );
      // After the read: one cleared by a successful fetch (-1), one re-stamped
      // after backoff (0, but its old timestamp is gone — why no rebuild), three
      // newly parked (+3) -> net +2.
      db.prepare(`UPDATE agent_knowledge SET homepage_unreachable_since = NULL WHERE agent_id = 'hu-0'`).run();
      db.prepare(`UPDATE agent_knowledge SET homepage_unreachable_since = ? WHERE agent_id = 'hu-1'`).run(new Date().toISOString());
      for (const id of ["hu-5", "hu-6", "hu-7"]) {
        db.prepare(`UPDATE agent_knowledge SET homepage_unreachable_since = ? WHERE agent_id = ?`).run(new Date().toISOString(), id);
      }
      const r1 = await get("kind=http_unreachable&mode=snapshot");
      assertEq(r1.body.count, 7, "hu-17: gauge moved 5 -> 7 after the read");

      const r3 = await get(`kind=http_unreachable&mode=snapshot&drift_since=${encodeURIComponent(new Date().toISOString())}`);
      assertEq(r3.status, 400, "hu-20: drift_since on http_unreachable is still a 400 (no reconstruction for this kind)");
    } finally {
      initMod.__setDbForTesting(prevDb);
      if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
      else process.env.ADMIN_KEY = prevAdminKey;
    }

    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runAdminVerifierClaimCountsHttpUnreachableTests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    if (summary.failed > 0) process.exit(1);
  });
}
