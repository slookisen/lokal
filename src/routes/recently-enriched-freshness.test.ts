/**
 * recently-enriched-freshness.test.ts — fresh/stock marking and fresh-field
 * eligibility on GET /admin/agents/recently-enriched (src/routes/marketplace.ts).
 *
 * Dev-request 2026-11-30-stikkproeve-leser-kildesiden-og-pause-paa-ferske-
 * skrivinger, part B (slice 2: B1 + B2; AK4's marking part):
 *   B1 — in spot-check mode (with_fields=1) the window sample is drawn only
 *        among agents where at least one checkable field (phone/address/about,
 *        non-blank) has a provenance record for its stored value dated inside
 *        the window. Every returned agent carries `field_freshness`, marking
 *        each checkable field `fresh` (that record is dated in the window) or
 *        `stock` (older, undated or no provenance).
 *   B2 — default sample size 20 (was 10), still clamped to [1, 50].
 *
 * Setup mirrors admin-agents-recently-enriched.test.ts (in-memory SQLite with
 * the full production schema, handler taken off the router stack).
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function fakeRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

export async function runRecentlyEnrichedFreshnessTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  // ── Pure helper ────────────────────────────────────────────────────────
  {
    const { computeFieldFreshness, hasFreshField } = require("./recently-enriched-sample") as
      typeof import("./recently-enriched-sample");
    const since = Date.parse(daysAgoIso(7));
    const atSince = new Date(since).toISOString();
    const f = computeFieldFreshness(
      {
        phone: [{ value: "11223344", source_type: "homepage", fetched_at: atSince }],
        address: [{ value: "Gata 1", source_type: "homepage", source_url: "https://x.no" }],
        about: { sources: [{ value: "Tekst", source_url: "https://x.no/om", fetched_at: daysAgoIso(8) }] },
      },
      { phone: "11223344", address: "Gata 1", about: "Tekst" },
      since,
    );
    assertEq(f.phone.freshness, "fresh", "u1: fetched_at exactly at the window start counts as fresh");
    assertEq(f.phone.source_url, null, "u2: a dated record without source_url still marks fresh (source_url null)");
    assertEq(f.address, { freshness: "stock", source_date: null, source_url: "https://x.no" }, "u3: undated record -> stock, source_date null");
    assertEq(f.about.freshness, "stock", "u4: legacy {sources:[…]} shape read; 8 days old -> stock");
    assertTrue(hasFreshField(f), "u5: hasFreshField true with one fresh field");
    const blank = computeFieldFreshness({ phone: [{ value: "x", fetched_at: daysAgoIso(1) }] }, { phone: "  ", address: null }, since);
    assertEq(blank, {}, "u6: blank/null stored values are not marked (not checkable)");
    assertTrue(!hasFreshField(blank), "u7: hasFreshField false on {}");
  }

  const { __setDbForTesting, __initSchemaForTesting, getDb } = require("../database/init") as
    typeof import("../database/init");
  const prevDb = (() => { try { return getDb(); } catch { return undefined; } })();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevAnalyticsAdminKey = process.env.ANALYTICS_ADMIN_KEY;
  const ADMIN_KEY = process.env.ADMIN_KEY || "recently-enriched-freshness-test-key";

  const testDb = new Database(":memory:");
  testDb.pragma("journal_mode = DELETE");
  testDb.pragma("foreign_keys = OFF");

  const rec = (value: string, fetchedAt: string | null, url: string | null = "https://gard.example.no/kontakt") => {
    const r: Record<string, string> = { value, source_type: "homepage" };
    if (url) r.source_url = url;
    if (fetchedAt) r.fetched_at = fetchedAt;
    return r;
  };

  try {
    __setDbForTesting(testDb as any);
    __initSchemaForTesting(testDb as any);
    process.env.ADMIN_KEY = ADMIN_KEY;
    delete process.env.ANALYTICS_ADMIN_KEY;

    const insertAgent = (id: string) => testDb.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, city, role, api_key, is_active)
       VALUES (?, ?, 'test agent', 'test-provider', 'test@example.no', ?, 'By', 'producer', ?, 1)`,
    ).run(id, `Navn ${id}`, `https://${id}.example.no`, `key-${id}`);
    const insertKnowledge = (
      agentId: string,
      lastEnrichedAt: string,
      f: { phone?: string; address?: string; about?: string },
      provenance: Record<string, unknown>,
    ) => testDb.prepare(
      `INSERT INTO agent_knowledge (agent_id, last_enriched_at, field_provenance, phone, address, about)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(agentId, lastEnrichedAt, JSON.stringify(provenance), f.phone ?? null, f.address ?? null, f.about ?? null);

    const aboutFreshDate = daysAgoIso(2);
    const phoneStockDate = daysAgoIso(60);
    // (a) about fresh (2 days), phone stock (60 days).
    insertAgent("fa-mixed");
    insertKnowledge("fa-mixed", daysAgoIso(1), { about: "Gard med geiter og ost", phone: "11223344" }, {
      about: [rec("Gard med geiter og ost", aboutFreshDate, "https://fa-mixed.example.no/om")],
      phone: [rec("11223344", phoneStockDate)],
    });
    // (b) only provenance 30 days old, last_enriched_at recent.
    insertAgent("fb-old-prov");
    insertKnowledge("fb-old-prov", daysAgoIso(1), { about: "Gammel tekst" }, {
      about: [rec("Gammel tekst", daysAgoIso(30))],
    });
    // (c) phone without any provenance next to a fresh address.
    insertAgent("fc-noprov-field");
    insertKnowledge("fc-noprov-field", daysAgoIso(1), { phone: "99887766", address: "Gata 5, 1234 By" }, {
      address: [rec("Gata 5, 1234 By", daysAgoIso(3))],
    });
    // (c2) no provenance at all, recent last_enriched_at.
    insertAgent("fc-noprov-all");
    insertKnowledge("fc-noprov-all", daysAgoIso(1), { phone: "55443322" }, {});
    // value match: the fresh record is for an OLD value; the stored value's
    // own record is 40 days old -> stock, not sampled.
    const otherValueOwnDate = daysAgoIso(40);
    insertAgent("fv-other-value");
    insertKnowledge("fv-other-value", daysAgoIso(1), { about: "Ny tekst" }, {
      about: [rec("Ny tekst", otherValueOwnDate), rec("En annen tekst", daysAgoIso(1))],
    });
    // fresh provenance on a field whose stored value is blank -> not checkable.
    insertAgent("fw-blank-fresh");
    insertKnowledge("fw-blank-fresh", daysAgoIso(1), { phone: "   ", about: "Gammel" }, {
      phone: [rec("12121212", daysAgoIso(1))],
      about: [rec("Gammel", daysAgoIso(90))],
    });
    // (d) 25 more eligible agents (fresh phone).
    for (let i = 0; i < 25; i++) {
      const id = `fd-bulk-${String(i).padStart(2, "0")}`;
      insertAgent(id);
      insertKnowledge(id, daysAgoIso(1), { phone: `4000${String(i).padStart(4, "0")}` }, {
        phone: [rec(`4000${String(i).padStart(4, "0")}`, daysAgoIso(1))],
      });
    }

    delete require.cache[require.resolve("../routes/marketplace")];
    const router = require("../routes/marketplace").default;
    const layer = router.stack.find(
      (l: any) => l.route && l.route.path === "/admin/agents/recently-enriched" && l.route.methods && l.route.methods.get,
    );
    assertTrue(!!layer, "setup: handler registered");
    const handler = layer.route.stack[0].handle;
    const call = async (query: Record<string, string>) => {
      const res = fakeRes();
      await handler({ headers: { "x-admin-key": ADMIN_KEY }, query } as any, res as any);
      return { status: res.statusCode, body: res.body };
    };

    const spot = await call({ with_fields: "1", limit: "50" });
    assertEq(spot.status, 200, "s1: with_fields=1 -> 200");
    const spotAgents = spot.body.agents as any[];
    const byId = (list: any[], id: string) => list.find((a) => a.id === id);
    const spotIds = spotAgents.map((a) => a.id);

    // (a)
    {
      const a = byId(spotAgents, "fa-mixed");
      assertTrue(!!a, "a1: agent with a fresh about is sampled");
      assertEq(a?.field_freshness?.about?.freshness, "fresh", "a2: about (2 days) -> fresh");
      assertEq(a?.field_freshness?.about?.source_date, aboutFreshDate, "a3: about carries the source date used");
      assertEq(a?.field_freshness?.about?.source_url, "https://fa-mixed.example.no/om", "a4: about carries the source url used");
      assertEq(a?.field_freshness?.phone?.freshness, "stock", "a5: phone (60 days) -> stock");
      assertEq(a?.field_freshness?.phone?.source_date, phoneStockDate, "a6: phone carries its (old) source date");
      assertTrue(!("address" in (a?.field_freshness ?? {})), "a7: field with no stored value is not marked");
      assertTrue(typeof a?.field_provenance === "object" && Array.isArray(a.field_provenance.about), "a8: field_provenance unchanged alongside");
    }
    // (b)
    {
      assertTrue(!spotIds.includes("fb-old-prov"), "b1: only 30-day-old provenance -> not sampled despite recent last_enriched_at");
      assertTrue(!spotIds.includes("fv-other-value"), "b2: fresh record for a different (old) value does not make the stored value fresh");
      assertTrue(!spotIds.includes("fw-blank-fresh"), "b3: fresh provenance on a blank field does not qualify");
      assertTrue(!spotIds.includes("fc-noprov-all"), "b4: no provenance at all -> not sampled");
      assertEq(spotAgents.length, 27, "b5: exactly the 27 agents with a fresh checkable field are eligible");
    }
    // (c)
    {
      const c = byId(spotAgents, "fc-noprov-field");
      assertTrue(!!c, "c1: agent with fresh address sampled");
      assertEq(c?.field_freshness?.phone, { freshness: "stock", source_date: null, source_url: null }, "c2: phone without provenance -> stock, no date");
      assertEq(c?.field_freshness?.address?.freshness, "fresh", "c3: address (3 days) -> fresh");
    }
    // Without with_fields the window contract is unchanged (rows served on
    // last_enriched_at alone) but rows still carry the additive marking.
    {
      const plain = await call({ limit: "50" });
      const ids = (plain.body.agents as any[]).map((a) => a.id);
      assertTrue(ids.includes("fb-old-prov") && ids.includes("fc-noprov-all"), "w1: without with_fields, window rows are not fresh-filtered");
      assertEq(byId(plain.body.agents, "fb-old-prov")?.field_freshness?.about?.freshness, "stock", "w2: and are marked (30 days -> stock)");
      assertEq(byId(plain.body.agents, "fv-other-value")?.field_freshness?.about?.source_date, otherValueOwnDate, "w3: source_date is the stored value's own (40-day) record");
      assertEq(byId(plain.body.agents, "fv-other-value")?.field_freshness?.about?.freshness, "stock", "w4: stored value's own record wins over a fresher record for another value");
    }
    // Explicit since narrows the freshness window too.
    {
      const narrow = await call({ with_fields: "1", limit: "50", since: daysAgoIso(2.5) });
      const ids = (narrow.body.agents as any[]).map((a) => a.id);
      assertTrue(ids.includes("fa-mixed"), "n1: since=2.5d keeps the 2-day-old about fresh");
      assertTrue(!ids.includes("fc-noprov-field"), "n2: since=2.5d -> the 3-day-old address is stock -> not sampled");
      const wide = await call({ with_fields: "1", limit: "50", since: daysAgoIso(35) });
      const w = byId(wide.body.agents, "fb-old-prov");
      assertTrue(!!w, "n3: since=35d -> the 30-day-old about is fresh -> sampled");
    }
    // (d) default sample size 20.
    {
      const def = await call({ with_fields: "1" });
      assertEq((def.body.agents as any[]).length, 20, "d1: default limit is 20 (27 eligible seeded)");
      assertEq(def.body.count, 20, "d2: count matches");
      const plainDef = await call({});
      assertEq((plainDef.body.agents as any[]).length, 20, "d3: default limit 20 without with_fields too");
      const explicit = await call({ with_fields: "1", limit: "5" });
      assertEq((explicit.body.agents as any[]).length, 5, "d4: explicit limit still honoured");
      const big = await call({ limit: "500" });
      assertEq((big.body.agents as any[]).length, 31, "d5: limit=500 clamps to 50 (all 31 window rows here)");
      const bad = await call({ with_fields: "1", limit: "abc" });
      assertEq((bad.body.agents as any[]).length, 20, "d6: unparseable limit falls back to 20");
    }
    // include_stored top-up rows carry the marking too.
    {
      testDb.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, city, role, api_key, is_active)
        VALUES ('fs-stored', 'Lager', 't', 'p', 't@e.no', 'https://fs.example.no', 'By', 'producer', 'key-fs', 1)`).run();
      testDb.prepare(`INSERT INTO agent_knowledge (agent_id, last_enriched_at, field_provenance, about) VALUES ('fs-stored', ?, ?, 'Lagret tekst')`)
        .run(daysAgoIso(100), JSON.stringify({ about: [rec("Lagret tekst", daysAgoIso(100))] }));
      const r = await call({ with_fields: "1", include_stored: "1", limit: "50" });
      const s = (r.body.agents as any[]).find((a) => a.id === "fs-stored");
      assertEq(s?.sample_source, "stored", "t1: old row comes in as stored top-up");
      assertEq(s?.field_freshness?.about?.freshness, "stock", "t2: stored top-up row marked stock");
      assertEq(r.body.sample_source_counts?.recent, 27, "t3: recent part = the fresh-eligible rows only");
    }
  } catch (err) {
    failed++;
    failures.push(`recently-enriched-freshness: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = prevAdminKey;
    if (prevAnalyticsAdminKey === undefined) delete process.env.ANALYTICS_ADMIN_KEY; else process.env.ANALYTICS_ADMIN_KEY = prevAnalyticsAdminKey;
    if (prevDb) __setDbForTesting(prevDb);
    try { delete require.cache[require.resolve("../routes/marketplace")]; } catch { /* ignore */ }
    testDb.close();
  }

  return { passed, failed, failures };
}

// Standalone runner: `npx tsx src/routes/recently-enriched-freshness.test.ts`
if (require.main === module) {
  console.log("── recently-enriched-freshness (fresh/stock marking, B1+B2) unit tests ──");
  runRecentlyEnrichedFreshnessTests({ log: true }).then((r) => {
    console.log(`\nrecently-enriched-freshness: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      console.log(r.failures.join("\n"));
      process.exit(1);
    }
    process.exit(0);
  });
}
