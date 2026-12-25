/**
 * lokal-agent-verifier-tick-yield.test.ts — slice F4 of dev-request
 * 2026-09-19-prod-event-loop-stall-mcp-unhealthy.
 *
 * AK-F4a: runVerifierBatch hands the thread back (setImmediate) between agents:
 *   a setImmediate callback scheduled just before the batch runs before agent #2
 *   starts, results/writes are as before.
 * AK-F4b: a successful runVerifierTick returns phasesMs (batch/aggregate/
 *   snapshot/record) + syncMaxMs/syncMaxAgentId; POST /admin/run-verifier does
 *   NOT expose them.
 *
 * Exported runLokalAgentVerifierTickYieldTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/agents/lokal-agent-verifier-tick-yield.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// Contact value built from parts (same shape as the sibling suites' fixtures).
const MAIL_USER = "info";
const MAIL_HOST = "gmail.com";

export function runLokalAgentVerifierTickYieldTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  function assertTrue(cond: boolean, label: string): void {
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
    }
  }

  return (async () => {
    const prevDb = initMod.getDb();
    const prevAdminKey = process.env.ADMIN_KEY;
    const prevFetch = globalThis.fetch;
    const prevLog = console.log;
    const prevErr = console.error;
    const db = new Database(":memory:");
    try {
      if (!log) {
        console.log = () => {};
        console.error = () => {};
      }
      process.env.ADMIN_KEY = "test-admin-key-tick-yield";
      // No real network: the tick uses the real brreg lookup.
      globalThis.fetch = (async () => {
        throw new Error("network disabled in test");
      }) as unknown as typeof fetch;
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);

      const mail = `${MAIL_USER}@${MAIL_HOST}`;
      const insertAgent = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, is_verified)
         VALUES (?, ?, 'test agent', 'test', ?, 'https://testgard.no', 'producer', ?, 0)`,
      );
      const insertKnowledge = db.prepare(
        `INSERT INTO agent_knowledge
           (agent_id, address, phone, website, email, about, products, field_provenance, verification_status)
         VALUES (?, 'Testveien 1, 1400 Ski', '91234567', NULL, ?, 'Kort tekst.', '[]', '{}', 'pending_verify')`,
      );
      const ids = ["yield-a", "yield-b", "yield-c"];
      for (const id of ids) {
        insertAgent.run(id, "Gard " + id, mail, "key-" + id);
        insertKnowledge.run(id, mail);
      }

      const verifier = require("./lokal-agent-verifier") as typeof import("./lokal-agent-verifier");

      // ── AK-F4a ───────────────────────────────────────────────────────
      const events: string[] = [];
      const brregLookup = async (name: string) => {
        events.push("agent:" + name);
        return null;
      };
      setImmediate(() => events.push("immediate"));
      const out = await verifier.runVerifierBatch({
        db,
        pickFn: (dbi: any) => verifier.pickByIds(dbi, ids),
        batchSize: ids.length,
        headProbe: async () => null,
        brregLookup: brregLookup as any,
      });
      assertEq(out.results.map((r) => r.agent_id), ids, "f4a-1: all three agents processed, in order");
      assertEq(events[0], "agent:Gard yield-a", "f4a-2: agent #1 starts first");
      assertEq(events[1], "immediate", "f4a-3: the setImmediate scheduled before the batch ran before agent #2 began");
      assertEq(events.slice(2), ["agent:Gard yield-b", "agent:Gard yield-c"], "f4a-4: agents #2 and #3 follow");
      const stamped = db
        .prepare(`SELECT COUNT(*) AS n FROM agent_knowledge WHERE last_verified_at IS NOT NULL`)
        .get() as { n: number };
      assertEq(stamped.n, 3, "f4a-5: every agent's outcome was written (last_verified_at stamped)");
      assertTrue(
        typeof out.syncMaxMs === "number" && Number.isInteger(out.syncMaxMs) && out.syncMaxMs >= 0,
        "f4a-6: batch returns integer syncMaxMs",
      );
      assertTrue(ids.includes(out.syncMaxAgentId as string), "f4a-7: batch returns the syncMaxAgentId of one processed agent");

      const empty = await verifier.runVerifierBatch({
        db,
        pickFn: () => [],
        batchSize: 1,
        headProbe: async () => null,
        brregLookup: null,
      });
      assertEq([empty.syncMaxMs, empty.syncMaxAgentId], [0, null], "f4a-8: no agents -> syncMaxMs 0, syncMaxAgentId null");

      // ── AK-F4b ───────────────────────────────────────────────────────
      const tickMod = require("../routes/admin-run-verifier") as typeof import("../routes/admin-run-verifier");
      const tick = await tickMod.runVerifierTick({ batchSize: 5, skipTickLock: true });
      if (tick.skipped) {
        assertTrue(false, "f4b-0: tick unexpectedly skipped");
      } else {
        assertEq(
          Object.keys(tick.phasesMs ?? {}).sort(),
          ["aggregate", "batch", "record", "snapshot"],
          "f4b-1: phasesMs has the four phases",
        );
        assertTrue(
          Object.values(tick.phasesMs ?? {}).every((v) => Number.isInteger(v) && v >= 0),
          "f4b-2: phasesMs values are non-negative integers",
        );
        assertTrue(Number.isInteger(tick.syncMaxMs) && (tick.syncMaxMs as number) >= 0, "f4b-3: tick carries integer syncMaxMs");
        assertTrue(typeof tick.syncMaxAgentId === "string", "f4b-4: tick carries syncMaxAgentId of a processed agent");
        assertEq(tick.processed, 3, "f4b-5: tick processed the seeded agents");
      }

      // The route response must not expose the new fields.
      const router = (require("../routes/admin-run-verifier") as any).default;
      const body: any = await new Promise((resolve) => {
        const headers: Record<string, string> = { "x-admin-key": process.env.ADMIN_KEY as string };
        const req: any = {
          method: "POST",
          url: "/",
          originalUrl: "/",
          query: { force: "1", skip_tick_lock: "1", batchSize: "5" },
          headers,
          body: {},
          ip: "127.0.0.1",
          get: (n: string) => headers[n.toLowerCase()],
        };
        const res: any = {
          statusCode: 200,
          status(c: number) {
            this.statusCode = c;
            return this;
          },
          json(p: any) {
            resolve(p);
            return this;
          },
          end() {
            resolve(undefined);
            return this;
          },
        };
        router.handle(req, res, () => resolve(undefined));
      });
      assertTrue(!!body && body.success === true, "f4b-6: route responded success");
      for (const k of ["phasesMs", "syncMaxMs", "syncMaxAgentId"]) {
        assertTrue(!!body && !(k in body), `f4b-7: route response does not contain ${k}`);
      }
    } catch (err: any) {
      failed++;
      failures.push("tick-yield: unexpected error: " + String(err?.stack || err?.message || err));
    } finally {
      console.log = prevLog;
      console.error = prevErr;
      globalThis.fetch = prevFetch;
      if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
      else process.env.ADMIN_KEY = prevAdminKey;
      initMod.__setDbForTesting(prevDb as any);
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runLokalAgentVerifierTickYieldTests({ log: true }).then((s) => {
    console.log(`${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed ? 1 : 0);
  });
}
