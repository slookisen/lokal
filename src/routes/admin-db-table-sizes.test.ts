/**
 * admin-db-table-sizes.test.ts — tests for the read-only DB table-size
 * diagnostic (GET /admin/db/table-sizes), added 2026-07-03 as Step 1 of
 * dev-requests/2026-06-30-platform-housekeeping-audit.md.
 *
 * Mirrors bm-events-scrape-job.test.ts:
 *   - in-memory better-sqlite3 DB injected via __setDbForTesting +
 *     __initSchemaForTesting (full prod-like schema, so dbstat/sqlite_master
 *     reflect the real table set).
 *   - the previous global db handle is saved/restored so this test never
 *     leaves the module-level singleton swapped for later blocks.
 *   - the router is exercised directly (no HTTP server / supertest — this
 *     repo's convention, see the pr68/pr94 blocks in tests/test.ts): build a
 *     minimal req/res pair and call `router.handle(req, res, next)`.
 *   - exported runAdminDbTableSizesTests({log}) → TestSummary; wired into
 *     tests/test.ts. Standalone: npx tsx src/routes/admin-db-table-sizes.test.ts
 *
 * Covers:
 *   (a) 403 without X-Admin-Key
 *   (b) 200 with valid key → tables[] sorted descending by bytes, includes
 *       the fixture tables with correct row_count
 *   (c) total_bytes / total_mb present and sane
 *   (d) a second call within the cache TTL returns cached:true and does NOT
 *       re-run a fresh DB query (asserted via a counter wrapped around the
 *       injected db's .prepare)
 *   (e) same-tick reentrant calls against a cold cache only trigger ONE
 *       underlying computation (in-flight de-dup). Note: this exercises the
 *       same-tick case, not ordinary separate concurrent HTTP requests —
 *       Node can't dispatch a second request's handler mid-flight of a
 *       fully synchronous one, so real request concurrency is already
 *       serialized by the runtime; the TTL cache (case d/f) is what bounds
 *       real repeated-polling load.
 *   (f) after the TTL expires, a subsequent call recomputes fresh
 *       (cached:false, new db.prepare calls)
 *   (g) a file DB: the scan runs in the worker, never on the main thread; same
 *       answer as the direct computation; 202 while it runs, one scan at a
 *       time, the file marked as being read; 503 with the kill switch or
 *       outside WAL mode; 500 when the worker fails
 */

import Database from "better-sqlite3";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as initMod from "../database/init";
import { isDbBeingRead } from "../services/db-read-lock";
import {
  __resetOffThreadStatsForTesting,
  __setWorkerScriptForTesting,
  getOffThreadStatsState,
} from "../services/offthread-stats";
import { computeTableSizes } from "../services/table-sizes-compute";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface RouteResult {
  status: number;
  body: any;
}

function callRoute(
  router: any,
  opts: { headers?: Record<string, string> } = {},
): Promise<RouteResult> {
  return new Promise((resolve) => {
    const req: any = {
      method: "GET",
      url: "/table-sizes",
      query: {},
      headers: opts.headers || {},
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
    };
    router.handle(req, res, (err?: any) => {
      if (err) resolve({ status: 500, body: { error: String(err) } });
    });
  });
}

export function runAdminDbTableSizesTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  function assertTrue(cond: boolean, label: string): void {
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
      if (log) console.log(`  ✗ ${label}`);
    }
  }

  // ── (g) file DB: the scan runs off the main thread ─────────────────
  async function runFileDbTests(): Promise<void> {
    const ENV = ["ADMIN_KEY", "OFFTHREAD_STATS_DISABLED", "TABLE_SIZES_MAX_WAIT_MS", "TABLE_SIZES_CACHE_TTL_MS"];
    const prevEnv = ENV.map((k) => [k, process.env[k]] as const);
    const prevDb = initMod.getDb();
    const headers = { "x-admin-key": "table-sizes-file-key" };
    process.env.ADMIN_KEY = headers["x-admin-key"];
    delete process.env.OFFTHREAD_STATS_DISABLED;
    delete process.env.TABLE_SIZES_MAX_WAIT_MS;
    delete process.env.TABLE_SIZES_CACHE_TTL_MS;

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "table-sizes-"));
    const db = new Database(path.join(tmp, "sizes.db"));
    const rollbackDb = new Database(path.join(tmp, "rollback.db"));
    try {
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE big (id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX big_v ON big (v); CREATE TABLE small (id INTEGER)");
      const ins = db.prepare("INSERT INTO big (v) VALUES (?)");
      db.transaction(() => { for (let i = 0; i < 5000; i++) ins.run(`row ${i} ${"x".repeat(80)}`); })();
      const expected = computeTableSizes(db);

      __resetOffThreadStatsForTesting();
      delete require.cache[require.resolve("./admin-db-table-sizes")];
      const mod = require("./admin-db-table-sizes");
      const get = () => callRoute(mod.default, { headers });

      // Every statement the main thread's handle prepares from here on.
      const mainSql: string[] = [];
      const spyOn = (handle: any) => {
        const real = handle.prepare.bind(handle);
        handle.prepare = (sql: string) => { mainSql.push(sql); return real(sql); };
      };
      spyOn(db);
      spyOn(rollbackDb);
      initMod.__setDbForTesting(db as any);

      const first = get();
      assertTrue(isDbBeingRead(db.name), "file-db: the file is marked as being read during the scan");
      const [a, b] = await Promise.all([first, get()]);
      const { generated_at: _g1, cached: cachedA, ...bodyA } = a.body;
      const { generated_at: _g2, ...want } = expected;
      assertEq([a.status, cachedA], [200, false], "file-db: 200, fresh");
      assertEq(bodyA, want, "file-db: the worker's answer equals the direct computation");
      assertEq(b.body?.generated_at, a.body?.generated_at, "file-db: a call during the scan shares it");
      assertEq(mainSql, [], "file-db: the main thread prepared no statement at all (no dbstat, no COUNT)");
      assertTrue(!isDbBeingRead(db.name), "file-db: the read mark is released after the scan");
      const lanes = getOffThreadStatsState().lanes;
      assertEq(
        [lanes.diagnostics.workerRunning, lanes.admin.workerRunning, lanes.background.workerRunning, lanes.public.workerRunning],
        [true, false, false, false], "file-db: the scan has its own lane");
      assertEq((await get()).body?.cached, true, "file-db: the next call is served from the cache");

      // A scan slower than the wait: 202 now, one scan only, 200 from the cache later.
      const slow = path.join(tmp, "slow-worker.js");
      fs.writeFileSync(slow, `
        const { parentPort } = require("worker_threads");
        let n = 0;
        parentPort.on("message", (req) => {
          n++;
          setTimeout(() => parentPort.postMessage({ id: req.id, ok: true, result: { success: true, scan: n } }), 400);
        });
      `);
      __setWorkerScriptForTesting(slow, "diagnostics");
      mod.__resetTableSizesCacheForTesting();
      process.env.TABLE_SIZES_MAX_WAIT_MS = "20";
      const early = await get();
      assertEq([early.status, early.body?.status], [202, "computing"], "slow scan: 202 when it outlasts the wait");
      assertEq((await get()).status, 202, "slow scan: a second call during the scan also gets 202");
      delete process.env.TABLE_SIZES_MAX_WAIT_MS;
      const joined = await get();
      assertEq([joined.status, joined.body?.scan], [200, 1], "slow scan: a waiting call gets the first scan's result; no second scan ran");
      assertEq((await get()).body?.cached, true, "slow scan: the result is cached");

      // A failing worker: an error, every time, and never a main-thread scan.
      const failing = path.join(tmp, "failing-worker.js");
      fs.writeFileSync(failing, `
        const { parentPort } = require("worker_threads");
        parentPort.on("message", (req) => parentPort.postMessage({ id: req.id, ok: false, error: "boom" }));
      `);
      __setWorkerScriptForTesting(failing, "diagnostics");
      mod.__resetTableSizesCacheForTesting();
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) statuses.push((await get()).status);
      assertEq(statuses, [500, 500, 500, 500], "failing worker: 500 on every call");
      assertEq(getOffThreadStatsState().broken, false, "failing worker: the task is never marked broken");
      assertTrue(!isDbBeingRead(db.name), "failing worker: the read mark is released");

      // A scan that settles after the 202: the caller is never answered twice.
      for (const ok of [true, false]) {
        const late = path.join(tmp, `late-${ok}-worker.js`);
        fs.writeFileSync(late, `
          const { parentPort } = require("worker_threads");
          parentPort.on("message", (req) => setTimeout(() =>
            parentPort.postMessage({ id: req.id, ok: ${ok}, result: { success: true }, error: "late boom" }), 300));
        `);
        __setWorkerScriptForTesting(late, "diagnostics");
        mod.__resetTableSizesCacheForTesting();
        process.env.TABLE_SIZES_MAX_WAIT_MS = "20";
        const answers: number[] = [];
        const res: any = {
          statusCode: 200,
          status(code: number) { this.statusCode = code; return this; },
          json() { answers.push(this.statusCode); return this; },
        };
        mod.default.handle({ method: "GET", url: "/table-sizes", originalUrl: "/table-sizes", query: {}, headers, ip: "127.0.0.1", get: (n: string) => (headers as any)[n.toLowerCase()] }, res, () => answers.push(404));
        const deadline = Date.now() + 30_000;
        while (isDbBeingRead(db.name) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setTimeout(r, 50));
        assertTrue(!isDbBeingRead(db.name), `late scan (ok: ${ok}): the scan settled`);
        assertEq(answers, [202], `late scan (ok: ${ok}): one answer, the 202`);
      }
      delete process.env.TABLE_SIZES_MAX_WAIT_MS;
      mod.__resetTableSizesCacheForTesting();

      process.env.OFFTHREAD_STATS_DISABLED = "1";
      assertEq((await get()).status, 503, "kill switch: 503");
      delete process.env.OFFTHREAD_STATS_DISABLED;
      initMod.__setDbForTesting(rollbackDb as any);
      assertEq((await get()).status, 503, "outside WAL mode: 503");
      assertEq(mainSql, [], "no path scanned a file DB on the main thread");
    } finally {
      __resetOffThreadStatsForTesting();
      initMod.__setDbForTesting(prevDb);
      for (const [k, v] of prevEnv) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      db.close();
      rollbackDb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  return (async () => {
    const prevDb = initMod.getDb();
    const testKey = process.env.ADMIN_KEY || "admin-db-table-sizes-test-key";
    const prevAdminKey = process.env.ADMIN_KEY;
    process.env.ADMIN_KEY = testKey;

    const db = new Database(":memory:");
    // Declared outside the try so the finally block can restore it.
    const originalPrepare = db.prepare.bind(db);
    let prepareCalls = 0;
    try {
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);

      // Fixture rows in two real, prod-schema tables so we have known,
      // non-zero row counts to assert against.
      const insertAgent = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key)
         VALUES (?, ?, 'test agent', 'test', 'x@example.com', 'https://example.com', 'producer', ?)`,
      );
      insertAgent.run("agent-1", "Test Gård 1", "key-1");
      insertAgent.run("agent-2", "Test Gård 2", "key-2");
      insertAgent.run("agent-3", "Test Gård 3", "key-3");

      const insertRun = db.prepare(
        `INSERT INTO runs (run_id, vertical, agent, trigger_source, started_at, finished_at, status)
         VALUES (?, 'rfb', 'marketing', 'cron', '2026-07-01T00:00:00Z', '2026-07-01T00:05:00Z', 'completed')`,
      );
      insertRun.run("run-fixture-1");

      // Fresh require of the router module for a clean handler binding.
      // The module now DOES carry per-request state (the result cache +
      // in-flight promise, both module-level `let`s) — a fresh require
      // gives this test run its own, clean copy of that state.
      delete require.cache[require.resolve("./admin-db-table-sizes")];
      const dbTableSizesMod = require("./admin-db-table-sizes");
      const router = dbTableSizesMod.default;

      // Spy on db.prepare so cache/de-dup tests below can assert whether a
      // fresh scan actually ran, without depending on internal module
      // state. Wraps the real better-sqlite3 handle transparently.
      (db as any).prepare = (...args: any[]) => {
        prepareCalls++;
        return originalPrepare(...args);
      };

      // ── (a) 403 without X-Admin-Key ─────────────────────────────
      const noKey = await callRoute(router, {});
      assertEq(noKey.status, 403, "no-key: GET /table-sizes without X-Admin-Key -> 403");
      assertTrue(!noKey.body?.success, "no-key: response is not a success payload");

      // ── (b)/(c) 200 with valid key ──────────────────────────────
      const ok = await callRoute(router, { headers: { "x-admin-key": testKey } });
      assertEq(ok.status, 200, "with-key: GET /table-sizes -> 200");
      assertEq(ok.body?.success, true, "with-key: success=true");

      assertTrue(typeof ok.body?.total_bytes === "number" && ok.body.total_bytes > 0,
        "with-key: total_bytes is a positive number");
      assertTrue(typeof ok.body?.total_mb === "number" && ok.body.total_mb > 0,
        "with-key: total_mb is a positive number");
      assertTrue(typeof ok.body?.generated_at === "string" && !isNaN(Date.parse(ok.body.generated_at)),
        "with-key: generated_at is a parseable ISO timestamp");

      assertTrue(Array.isArray(ok.body?.tables), "with-key: tables is an array");
      const tables: any[] = ok.body.tables;
      assertTrue(tables.length > 0, "with-key: tables is non-empty");

      // Sorted descending by bytes.
      let sortedDesc = true;
      for (let i = 1; i < tables.length; i++) {
        if (tables[i].bytes > tables[i - 1].bytes) { sortedDesc = false; break; }
      }
      assertTrue(sortedDesc, "with-key: tables sorted descending by bytes");

      // Every row has the documented shape.
      const shapeOk = tables.every(
        (t) =>
          typeof t.name === "string" &&
          (t.type === "table" || t.type === "index") &&
          typeof t.bytes === "number" &&
          typeof t.mb === "number" &&
          typeof t.pages === "number" &&
          (t.type === "table" ? typeof t.row_count === "number" : t.row_count === null),
      );
      assertTrue(shapeOk, "with-key: every table entry matches { name, type, bytes, mb, pages, row_count }");

      // Fixture tables present with the right label + row counts.
      const agentsRow = tables.find((t) => t.name === "agents");
      assertTrue(!!agentsRow, "with-key: 'agents' table present in output");
      assertEq(agentsRow?.type, "table", "with-key: 'agents' labeled as type=table");
      assertEq(agentsRow?.row_count, 3, "with-key: 'agents' row_count reflects the 3 fixture rows");

      const runsRow = tables.find((t) => t.name === "runs");
      assertTrue(!!runsRow, "with-key: 'runs' table present in output");
      assertEq(runsRow?.row_count, 1, "with-key: 'runs' row_count reflects the 1 fixture row");

      // At least one index is present and correctly labeled (dbstat includes
      // btrees for indexes too — this is what distinguishes 'table' vs 'index').
      const anyIndex = tables.find((t) => t.type === "index");
      assertTrue(!!anyIndex, "with-key: at least one index row present, labeled type=index");
      assertTrue(anyIndex?.row_count === null, "with-key: index rows have row_count=null");

      // The `ok` call above was the first call against a cold cache, so it
      // must have been a genuine fresh compute — capture its db.prepare
      // call count as the baseline "one computation's worth of queries"
      // for the cache/de-dup assertions below.
      assertEq(ok.body?.cached, false, "with-key: fresh compute has cached:false");
      const prepareCallsPerComputation = prepareCalls;
      assertTrue(prepareCallsPerComputation > 0, "baseline: fresh compute issued at least one db.prepare call");

      // ── (d) cache: second call within TTL -> cached:true, no new scan ──
      prepareCalls = 0;
      const cacheHit = await callRoute(router, { headers: { "x-admin-key": testKey } });
      assertEq(cacheHit.status, 200, "cache-hit: second call within TTL -> 200");
      assertEq(cacheHit.body?.cached, true, "cache-hit: second call within TTL -> cached:true");
      assertEq(cacheHit.body?.generated_at, ok.body?.generated_at,
        "cache-hit: generated_at reflects when the cached data was actually computed, not now");
      assertEq(prepareCalls, 0, "cache-hit: no new db.prepare calls on a cache hit");

      // ── (e) concurrent cold-cache calls only trigger ONE computation ──
      dbTableSizesMod.__resetTableSizesCacheForTesting();
      prepareCalls = 0;
      const [concurrentA, concurrentB] = await Promise.all([
        callRoute(router, { headers: { "x-admin-key": testKey } }),
        callRoute(router, { headers: { "x-admin-key": testKey } }),
      ]);
      assertEq(concurrentA.status, 200, "concurrent: call A -> 200");
      assertEq(concurrentB.status, 200, "concurrent: call B -> 200");
      assertEq(concurrentA.body?.cached, false, "concurrent: call A cached:false (the fresh compute)");
      assertEq(concurrentB.body?.cached, false, "concurrent: call B cached:false (shares the same fresh compute)");
      assertEq(concurrentA.body?.generated_at, concurrentB.body?.generated_at,
        "concurrent: both calls return the exact same computed result (identical generated_at)");
      assertEq(prepareCalls, prepareCallsPerComputation,
        "concurrent: exactly ONE underlying computation ran (db.prepare count matches a single compute, not two)");

      // ── (f) TTL expiry -> subsequent call recomputes fresh ──────────
      // Fast-forward Date.now() (rather than a real sleep) so this
      // assertion is instant and doesn't hold a real-time window open in a
      // test suite where ~74 other blocks swap the same global getDb()
      // singleton — a real setTimeout here risked interleaving with those.
      dbTableSizesMod.__resetTableSizesCacheForTesting();
      const prevTtlEnv = process.env.TABLE_SIZES_CACHE_TTL_MS;
      process.env.TABLE_SIZES_CACHE_TTL_MS = "50";
      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = 0;
      Date.now = () => realDateNow() + clockOffsetMs;
      try {
        prepareCalls = 0;
        const beforeExpiry = await callRoute(router, { headers: { "x-admin-key": testKey } });
        assertEq(beforeExpiry.body?.cached, false, "ttl: first call after reset is a fresh compute (cached:false)");
        assertTrue(prepareCalls > 0, "ttl: first call after reset issued db.prepare calls");

        clockOffsetMs = 100; // > the 50ms TTL configured above, no real wait needed

        prepareCalls = 0;
        const afterExpiry = await callRoute(router, { headers: { "x-admin-key": testKey } });
        assertEq(afterExpiry.body?.cached, false, "ttl: call after TTL expiry recomputes fresh (cached:false)");
        assertTrue(prepareCalls > 0, "ttl: call after TTL expiry issued new db.prepare calls");
      } finally {
        Date.now = realDateNow;
        if (prevTtlEnv === undefined) delete process.env.TABLE_SIZES_CACHE_TTL_MS;
        else process.env.TABLE_SIZES_CACHE_TTL_MS = prevTtlEnv;
      }
    } finally {
      (db as any).prepare = originalPrepare;
      initMod.__setDbForTesting(prevDb);
      if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
      else process.env.ADMIN_KEY = prevAdminKey;
      db.close();
    }

    await runFileDbTests();
    return { passed, failed, failures };
  })();
}

// Standalone runner: `npx tsx src/routes/admin-db-table-sizes.test.ts`
if (require.main === module) {
  runAdminDbTableSizesTests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
