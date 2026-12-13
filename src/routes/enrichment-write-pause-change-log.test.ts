/**
 * enrichment-write-pause-change-log.test.ts — the change trace on the
 * per-vertical enrichment write-pause.
 *
 * dev-request 2026-12-03-skrivepause-tjenerflagg-faller-uten-spor (variant B,
 * lokal slice): the `dental` pause was found `enabled: false` twice on
 * 2026-12-01 without cleared_at/cleared_by. This suite proves the trace:
 *
 *   (AK1) clearing `rfb` leaves `dental.enabled` true (and dental's
 *         cleared_at/cleared_by untouched).
 *   (AK2) a set and a clear each emit EXACTLY ONE
 *         `[enrichment-write-pause] change` line carrying actor, vertical and
 *         old → new enabled; a rejected clear emits none; a GET for a vertical
 *         with no row emits ONE `[enrichment-write-pause] default-read` line
 *         and the response is byte-identical to the default; a GET for a
 *         vertical WITH a row emits none.
 *
 * Harness: in-memory DB, the route's own DB seam
 * (__setEnrichmentWritePauseDbForTesting), handlers pulled off the router
 * stack, fake req/res, console.log captured per call. No HTTP.
 *
 * Standalone: npx tsx src/routes/enrichment-write-pause-change-log.test.ts
 * Wired into the gate: tests/test.ts calls runEnrichmentWritePauseChangeLogTests().
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function fakeRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => {
    r.statusCode = c;
    return r;
  };
  r.json = (b: any) => {
    r.body = b;
    return r;
  };
  return r;
}

function handlerFor(router: any, method: string, routePath: string): any {
  const layer = router.stack.find(
    (l: any) => l.route && l.route.path === routePath && l.route.methods && l.route.methods[method],
  );
  return layer ? layer.route.stack[0].handle : null;
}

const CHANGE = "[enrichment-write-pause] change ";
const DEFAULT_READ = "[enrichment-write-pause] default-read ";

export async function runEnrichmentWritePauseChangeLogTests(
  opts: { log?: boolean } = {},
): Promise<TestSummary> {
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

  const ADMIN_KEY = "ewp-change-log-test-key";
  const prevAdminKey = process.env.ADMIN_KEY;
  process.env.ADMIN_KEY = ADMIN_KEY;

  const db = new Database(":memory:");
  // Same DDL as database/init.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS enrichment_write_pause (
      vertical TEXT PRIMARY KEY CHECK(vertical IN ('rfb', 'dental', 'experiences')),
      enabled INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      triggered_at TEXT,
      triggered_by TEXT,
      cleared_at TEXT,
      cleared_by TEXT
    )
  `);

  const routeMod = require("./admin-enrichment-write-pause") as typeof import("./admin-enrichment-write-pause");
  routeMod.__setEnrichmentWritePauseDbForTesting(db as any);
  const router: any = routeMod.default;
  const getH = handlerFor(router, "get", "/");
  const postH = handlerFor(router, "post", "/");

  /** Run a handler with console.log captured; returns the response and the captured lines. */
  async function call(
    handler: any,
    req: { query?: any; body?: any },
  ): Promise<{ res: any; lines: string[] }> {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
    const res = fakeRes();
    try {
      await handler(
        { headers: { "x-admin-key": ADMIN_KEY }, query: req.query ?? {}, body: req.body ?? {} },
        res,
      );
    } finally {
      console.log = origLog;
    }
    return { res, lines };
  }
  const changeLines = (lines: string[]) =>
    lines.filter((l) => l.startsWith(CHANGE)).map((l) => JSON.parse(l.slice(CHANGE.length)));
  const defaultReadLines = (lines: string[]) =>
    lines.filter((l) => l.startsWith(DEFAULT_READ)).map((l) => JSON.parse(l.slice(DEFAULT_READ.length)));

  try {
    assertTrue(typeof getH === "function" && typeof postH === "function", "ewpcl-000 GET and POST handlers found");

    // ── AK2: set dental → exactly one change line ─────────────────────────
    {
      const { res, lines } = await call(postH, {
        body: { vertical: "dental", enabled: true, reason: "test pause", triggered_by: "dental-verifier" },
      });
      assertEq(res.statusCode, 200, "ewpcl-010 set dental → 200");
      const ch = changeLines(lines);
      assertEq(ch.length, 1, "ewpcl-011 set dental → exactly one change line");
      const c = ch[0] ?? {};
      assertEq(
        { actor: c.actor, vertical: c.vertical, old_enabled: c.old_enabled, old_is_default: c.old_is_default, new_enabled: c.new_enabled, path: c.path },
        { actor: "dental-verifier", vertical: "dental", old_enabled: false, old_is_default: true, new_enabled: true, path: "POST /admin/enrichment-write-pause" },
        "ewpcl-012 set line carries actor, vertical, old→new, path",
      );
      assertTrue(typeof c.ts === "string" && !Number.isNaN(Date.parse(c.ts)) && c.ts.endsWith("Z"), "ewpcl-013 set line has ISO timestamp");
      assertEq(defaultReadLines(lines).length, 0, "ewpcl-014 POST emits no default-read line");
    }

    // ── set rfb, then clear rfb ───────────────────────────────────────────
    {
      const { lines } = await call(postH, { body: { vertical: "rfb", enabled: true, reason: "rfb pause" } });
      const ch = changeLines(lines);
      assertEq(ch.length, 1, "ewpcl-020 set rfb → exactly one change line");
      assertEq(ch[0]?.actor, "admin", "ewpcl-021 set without triggered_by → actor is the route caller 'admin'");
    }
    {
      // A rejected clear (no cleared_by) writes nothing and logs no change.
      const { res, lines } = await call(postH, { body: { vertical: "rfb", enabled: false } });
      assertEq(res.statusCode, 400, "ewpcl-030 clear without cleared_by → 400");
      assertEq(changeLines(lines).length, 0, "ewpcl-031 rejected clear → no change line");
    }
    {
      const { res, lines } = await call(postH, { body: { vertical: "rfb", enabled: false, cleared_by: "daniel" } });
      assertEq(res.statusCode, 200, "ewpcl-040 clear rfb → 200");
      const ch = changeLines(lines);
      assertEq(ch.length, 1, "ewpcl-041 clear rfb → exactly one change line");
      const c = ch[0] ?? {};
      assertEq(
        { actor: c.actor, vertical: c.vertical, old_enabled: c.old_enabled, new_enabled: c.new_enabled, cleared_by: c.cleared_by },
        { actor: "daniel", vertical: "rfb", old_enabled: true, new_enabled: false, cleared_by: "daniel" },
        "ewpcl-042 clear line carries actor (cleared_by), vertical, old→new",
      );
      assertTrue(typeof c.cleared_at === "string" && c.cleared_at.length > 0, "ewpcl-043 clear line carries cleared_at");
    }

    // ── AK1: lifting rfb leaves dental paused ─────────────────────────────
    {
      const { res, lines } = await call(getH, { query: { vertical: "dental" } });
      assertEq(res.statusCode, 200, "ewpcl-050 GET dental → 200");
      const s = res.body?.status ?? {};
      assertEq(
        { enabled: s.enabled, cleared_at: s.cleared_at, cleared_by: s.cleared_by, is_default: s.is_default, reason: s.reason },
        { enabled: true, cleared_at: null, cleared_by: null, is_default: false, reason: "test pause" },
        "ewpcl-051 AK1: after clearing rfb, dental is still enabled with no cleared_*",
      );
      assertEq(defaultReadLines(lines).length, 0, "ewpcl-052 GET of an existing row → no default-read line");
      const rows = db.prepare(`SELECT vertical, enabled FROM enrichment_write_pause ORDER BY vertical`).all();
      assertEq(rows, [{ vertical: "dental", enabled: 1 }, { vertical: "rfb", enabled: 0 }], "ewpcl-053 AK1: table holds dental=1, rfb=0");
    }

    // ── clear dental → one line, old true → new false ─────────────────────
    {
      const { lines } = await call(postH, { body: { vertical: "dental", enabled: false, cleared_by: "daniel" } });
      const ch = changeLines(lines);
      assertEq(ch.length, 1, "ewpcl-060 clear dental → exactly one change line");
      assertEq(
        { vertical: ch[0]?.vertical, old_enabled: ch[0]?.old_enabled, new_enabled: ch[0]?.new_enabled },
        { vertical: "dental", old_enabled: true, new_enabled: false },
        "ewpcl-061 clear dental line old→new",
      );
    }

    // ── AK2: default read for a vertical with no row ──────────────────────
    {
      const { res, lines } = await call(getH, { query: { vertical: "experiences" } });
      assertEq(res.statusCode, 200, "ewpcl-070 GET experiences (no row) → 200");
      assertEq(
        res.body,
        {
          success: true,
          status: {
            vertical: "experiences",
            enabled: false,
            reason: null,
            triggered_at: null,
            triggered_by: null,
            cleared_at: null,
            cleared_by: null,
            is_default: true,
          },
        },
        "ewpcl-071 default response unchanged",
      );
      const dr = defaultReadLines(lines);
      assertEq(dr.length, 1, "ewpcl-072 GET with no row → exactly one default-read line");
      assertEq(dr[0]?.vertical, "experiences", "ewpcl-073 default-read line names the vertical");
      assertTrue(typeof dr[0]?.ts === "string" && !Number.isNaN(Date.parse(dr[0].ts)), "ewpcl-074 default-read line has ISO timestamp");
      assertEq(changeLines(lines).length, 0, "ewpcl-075 GET emits no change line");
    }
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    routeMod.__setEnrichmentWritePauseDbForTesting(null);
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    db.close();
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runEnrichmentWritePauseChangeLogTests({ log: true }).then((r) => {
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      for (const f of r.failures) console.log(f);
      process.exit(1);
    }
  });
}
