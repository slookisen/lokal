/**
 * admin-cross-platform-overlap.test.ts — GET /admin/cross-platform-overlap
 * (READ-ONLY), dev-request 2026-12-04-kryssplattform-lik-epost-sperrer-begge-
 * veier, slice S2 (AK3).
 *
 * Setup: two better-sqlite3 ":memory:" DBs — main (__initSchemaForTesting) and
 * experiences (initExperiencesSchema) — handed to the route through
 * __setCrossPlatformOverlapDbsForTesting (never pins getDb()). Handler driven
 * through router.handle() with a fake req/res.
 *
 * Covers: auth (403 / 503), one pair per match kind (email, domain, website,
 * org_nr), a non-match, an RFB row with vertical 'experiences' mirroring an
 * Opplevagent send (no pair), an is_test Opplevagent send (ignored), the days
 * window, second-send lane + ordering, `since` counting, 400 on bad days /
 * since, days clamping, 503 without the experiences DB, no e-mail / domain /
 * website / org.nr in the body, and no writes.
 *
 * Exported runAdminCrossPlatformOverlapTests({log}) -> TestSummary. Standalone:
 *   npx tsx src/routes/admin-cross-platform-overlap.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";
import { initExperiencesSchema } from "../database/init-experiences";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface RouteResult {
  status: number;
  body: any;
}

function callRoute(router: any, headers: Record<string, string>, query: Record<string, string> = {}): Promise<RouteResult> {
  return new Promise((resolve) => {
    const req: any = {
      method: "GET",
      url: "/",
      originalUrl: "/admin/cross-platform-overlap",
      query,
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
    };
    router.handle(req, res, (err?: any) => {
      resolve({ status: err ? 500 : 0, body: err ? { error: String(err) } : undefined });
    });
  });
}

export async function runAdminCrossPlatformOverlapTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
    assertEq(cond, true, label);
  }

  // Never overwrite an ambient admin key (tests/test.ts shared-global rule).
  const ambientKey = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  const setKeyOurselves = ambientKey === "";
  if (setKeyOurselves) process.env.ADMIN_KEY = "cross-platform-overlap-standalone-key";
  const testKey = (process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY) as string;

  const routeMod = require("./admin-cross-platform-overlap") as typeof import("./admin-cross-platform-overlap");
  const router = routeMod.default as any;
  const db = new Database(":memory:");
  const expDb = new Database(":memory:");
  try {
    initMod.__initSchemaForTesting(db as any);
    initExperiencesSchema(expDb as any);
    routeMod.__setCrossPlatformOverlapDbsForTesting({ rfbDb: db, expDb });

    const now = Date.now();
    const iso = (daysAgo: number) => new Date(now - daysAgo * 86400 * 1000).toISOString();
    // SQLite datetime('now') shape, UTC without a zone.
    const sqlTs = (daysAgo: number) => iso(daysAgo).slice(0, 19).replace("T", " ");

    const insertAgent = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id, org_nr)
       VALUES (?, ?, 'test agent', 'test', ?, ?, 'producer', ?, 'rfb', ?)`,
    );
    const insertRfbSend = db.prepare(
      `INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, vertical_id) VALUES (?, ?, ?, ?)`,
    );
    const insertProvider = expDb.prepare(
      `INSERT INTO experience_providers (id, navn, epost, hjemmeside, org_nr) VALUES (?, ?, ?, ?, ?)`,
    );
    const insertOppSend = expDb.prepare(
      `INSERT INTO experience_outreach_sent_log (provider_id, recipient_email, sent_at, is_test) VALUES (?, ?, ?, ?)`,
    );
    const secrets: string[] = [];
    function rfb(agentId: string, email: string, url: string, orgNr: string | null, sentAt: string, vertical = "rfb"): number {
      if (!db.prepare(`SELECT 1 FROM agents WHERE id = ?`).get(agentId)) {
        insertAgent.run(agentId, `Gard ${agentId}`, email, url, `key-${agentId}`, orgNr);
      }
      secrets.push(email, email.split("@")[1]);
      return Number(insertRfbSend.run(agentId, email, sentAt, vertical).lastInsertRowid);
    }
    function opp(providerId: string, email: string, website: string | null, orgNr: string | null, sentAt: string, isTest = 0): number {
      if (!expDb.prepare(`SELECT 1 FROM experience_providers WHERE id = ?`).get(providerId)) {
        insertProvider.run(providerId, `Gardssalg ${providerId}`, email, website, orgNr);
      }
      secrets.push(email, email.split("@")[1]);
      return Number(insertOppSend.run(providerId, email, sentAt, isTest).lastInsertRowid);
    }

    // email: same address; Opplevagent second.
    const rA = rfb("agent-a", "post@gard-alfa.no", "https://gard-alfa.no", null, iso(20));
    const oA = opp("prov-a", "post@gard-alfa.no", null, null, iso(10));
    opp("prov-a", "post@gard-alfa.no", null, null, iso(9), 1); // is_test → ignored
    // domain: two addresses on one own domain; RFB second (SQLite timestamp shape).
    const rB = rfb("agent-b", "salg@gard-bravo.no", "https://gard-bravo.no", null, sqlTs(5));
    const oB = opp("prov-b", "post@gard-bravo.no", null, null, iso(15));
    // website: free-mail addresses, same website host (www. stripped).
    const rC = rfb("agent-c", "gardcharlie@gmail.com", "https://www.gard-charlie.no", null, iso(30));
    const oC = opp("prov-c", "charlie.gard@gmail.com", "gard-charlie.no/om-oss", null, iso(3));
    secrets.push("gard-charlie.no");
    // org_nr: free-mail, shared website host, same org number.
    const rD = rfb("agent-d", "delta1@hotmail.com", "https://facebook.com/gard-delta", "912345678", iso(40));
    const oD = opp("prov-d", "delta2@hotmail.com", null, "912345678", iso(1));
    secrets.push("912345678", "gard-delta");
    // non-match.
    rfb("agent-e", "post@gard-echo.no", "https://gard-echo.no", "923456789", iso(8));
    opp("prov-e", "post@gard-xray.no", "https://gard-xray.no", "934567890", iso(8));
    // Opplevagent send mirrored into outreach_sent_log as vertical 'experiences' → no pair.
    rfb("agent-f", "post@gard-foxtrot.no", "https://gard-foxtrot.no", null, iso(2), "experiences");
    opp("prov-f", "post@gard-foxtrot.no", "https://gard-foxtrot.no", null, iso(2));
    // Outside a 60-day window, inside 120.
    const rG = rfb("agent-g", "post@gard-golf.no", "https://gard-golf.no", null, iso(90));
    const oG = opp("prov-g", "post@gard-golf.no", null, null, iso(80));

    // ── auth ───────────────────────────────────────────────────────────
    {
      const r = await callRoute(router, {});
      assertEq(r.status, 403, "auth: missing key → 403");
      const r2 = await callRoute(router, { "x-admin-key": "wrong" });
      assertEq(r2.status, 403, "auth: wrong key → 403");
    }
    {
      const saveA = process.env.ADMIN_KEY;
      const saveB = process.env.ANALYTICS_ADMIN_KEY;
      delete process.env.ADMIN_KEY;
      delete process.env.ANALYTICS_ADMIN_KEY;
      try {
        const r = await callRoute(router, { "x-admin-key": testKey });
        assertEq(r.status, 503, "auth: no ADMIN_KEY configured → 503");
      } finally {
        if (saveA !== undefined) process.env.ADMIN_KEY = saveA;
        if (saveB !== undefined) process.env.ANALYTICS_ADMIN_KEY = saveB;
      }
    }

    const tables = () => JSON.stringify([
      db.prepare(`SELECT * FROM outreach_sent_log ORDER BY id`).all(),
      db.prepare(`SELECT * FROM agents ORDER BY id`).all(),
      expDb.prepare(`SELECT * FROM experience_outreach_sent_log ORDER BY id`).all(),
      expDb.prepare(`SELECT * FROM experience_providers ORDER BY id`).all(),
    ]);
    const before = tables();
    const changes = () => [
      (db.prepare(`SELECT total_changes() AS c`).get() as any).c,
      (expDb.prepare(`SELECT total_changes() AS c`).get() as any).c,
    ];
    const changesBefore = changes();

    // ── default window (60 days) ───────────────────────────────────────
    const r = await callRoute(router, { "x-admin-key": testKey });
    assertEq(r.status, 200, "200 with admin key");
    const b = r.body || {};
    assertEq(b.days, 60, "default days = 60");
    assertEq(b.excluded_rfb_verticals, ["experiences"], "experiences vertical excluded");
    assertEq(b.pairs_total, 4, "pairs_total = 4 (email, domain, website, org_nr)");
    assertEq(b.pairs_by_match, { email: 1, domain: 1, website: 1, org_nr: 1 }, "one pair per match kind");
    assertEq(b.pairs_by_second_lane, { rfb: 1, opplevagent: 3, same_time: 0 }, "second lane counts");
    assertEq(b.pairs_second_at_or_after_since, null, "no since → null");
    assertEq(b.rfb_sends_scanned, 5, "RFB sends scanned (A,B,C,D,E; mirror and out-of-window excluded)");
    assertEq(b.opplevagent_sends_scanned, 6, "Opplevagent sends scanned (A..F; is_test and out-of-window excluded)");
    assertEq(b.pairs_truncated, false, "not truncated");
    const pairs: any[] = b.pairs || [];
    assertEq(
      pairs.map((p) => [p.match, p.rfb_send_id, p.opplevagent_send_id, p.second_lane]),
      [
        ["org_nr", rD, oD, "opplevagent"],
        ["website", rC, oC, "opplevagent"],
        ["domain", rB, oB, "rfb"],
        ["email", rA, oA, "opplevagent"],
      ],
      "pairs ordered by second send desc, with ids, match and second lane",
    );
    const pB = pairs.find((p) => p.match === "domain") || {};
    assertEq(pB.second_send_at, new Date(Date.parse(sqlTs(5).replace(" ", "T") + "Z")).toISOString(), "SQLite timestamp read as UTC");
    assertEq(pB.rfb_agent_id, "agent-b", "rfb_agent_id present");
    assertEq(pB.opplevagent_provider_id, "prov-b", "opplevagent_provider_id present");
    assertEq(pB.gap_days, 10, "gap_days");
    const pA = pairs.find((p) => p.match === "email") || {};
    assertEq(pA.second_send_at, pA.opplevagent_sent_at, "second_send_at = later of the two");
    assertTrue(!pairs.some((p) => p.rfb_agent_id === "agent-f" || p.opplevagent_provider_id === "prov-f"), "mirror row produces no pair");
    assertTrue(!pairs.some((p) => p.opplevagent_provider_id === "prov-e"), "non-match produces no pair");

    // ── privacy ────────────────────────────────────────────────────────
    const json = JSON.stringify(b);
    assertTrue(!json.includes("@"), "no '@' in body");
    const leaked = [...new Set(secrets)].filter((s) => json.includes(s));
    assertEq(leaked, [], "no e-mail, domain, website or org.nr in body");

    // ── since ──────────────────────────────────────────────────────────
    {
      const r2 = await callRoute(router, { "x-admin-key": testKey }, { since: iso(7) });
      assertEq(r2.status, 200, "since: 200");
      assertEq(r2.body?.pairs_second_at_or_after_since, 3, "since 7 days ago → 3 pairs (B, C, D)");
      assertEq(r2.body?.pairs_total, 4, "since does not filter the rows");
      const r3 = await callRoute(router, { "x-admin-key": testKey }, { since: new Date(now + 86400000).toISOString().slice(0, 10) });
      assertEq(r3.body?.pairs_second_at_or_after_since, 0, "since tomorrow (date only) → 0");
      const r4 = await callRoute(router, { "x-admin-key": testKey }, { since: "not-a-date" });
      assertEq(r4.status, 400, "since: garbage → 400");
      assertEq(r4.body?.error, "invalid_since", "since: error code");
    }

    // ── days window ────────────────────────────────────────────────────
    {
      const r2 = await callRoute(router, { "x-admin-key": testKey }, { days: "120" });
      assertEq(r2.body?.pairs_total, 5, "days=120 includes the 80/90-day pair");
      assertTrue((r2.body?.pairs || []).some((p: any) => p.rfb_send_id === rG && p.opplevagent_send_id === oG), "days=120: golf pair present");
      const r3 = await callRoute(router, { "x-admin-key": testKey }, { days: "12" });
      // rA (20d) out of window: oA finds nothing. rB (5d) ↔ oB (15d) out. C, D: RFB side out.
      assertEq(r3.body?.pairs_total, 0, "days=12: no pair with both sends inside");
      const r4 = await callRoute(router, { "x-admin-key": testKey }, { days: "abc" });
      assertEq(r4.status, 400, "days=abc → 400");
      assertEq(r4.body?.error, "invalid_days", "days: error code");
      const r5 = await callRoute(router, { "x-admin-key": testKey }, { days: "-5" });
      assertEq(r5.status, 400, "days=-5 → 400");
      const r6 = await callRoute(router, { "x-admin-key": testKey }, { days: "9999" });
      assertEq(r6.body?.days, 365, "days clamped to 365");
      const r7 = await callRoute(router, { "x-admin-key": testKey }, { days: "0" });
      assertEq(r7.body?.days, 1, "days clamped to 1");
    }

    // ── no writes ──────────────────────────────────────────────────────
    assertEq(tables(), before, "no writes: table contents unchanged");
    assertEq(changes(), changesBefore, "no writes: total_changes unchanged");

    // ── experiences DB unavailable ─────────────────────────────────────
    routeMod.__setCrossPlatformOverlapDbsForTesting({ rfbDb: db, expDb: null });
    {
      const r2 = await callRoute(router, { "x-admin-key": testKey });
      assertEq(r2.status, 503, "no experiences DB → 503");
    }
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    routeMod.__setCrossPlatformOverlapDbsForTesting(null);
    if (setKeyOurselves) delete process.env.ADMIN_KEY;
    db.close();
    expDb.close();
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminCrossPlatformOverlapTests({ log: true }).then((r) => {
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      for (const f of r.failures) console.log(f);
      process.exit(1);
    }
  });
}
