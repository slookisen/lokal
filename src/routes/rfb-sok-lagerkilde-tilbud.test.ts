/**
 * rfb-sok-lagerkilde-tilbud.test.ts — A2A dev-request
 * 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, slice D (additive): stock source on
 * every offer. (The location_not_found part of slice D is held back: it
 * changes the dyre-oppslag-tak B1 golden, see the PR text.)
 *
 *   S   producer_confirmed is on every offer (AC9): a producer who takes
 *       orders and one who does not, a producer-stated row (true) and a
 *       scraped row (false), with and without food information.
 *
 * Own in-memory DB (restored in finally); coordinates only, and a geocoder
 * stub, so nothing leaves the process.
 */
import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runRfbSokLagerkildeTilbudTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) { passed++; if (log) console.log(`  ok ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${e}\n    actual:   ${a}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }

  const initMod = require("../database/init") as typeof import("../database/init");
  const offersMod = require("../services/catalog-offers") as typeof import("../services/catalog-offers");
  const { findOffers } = offersMod;

  const prevDb = (() => { try { return initMod.getDb(); } catch { return undefined; } })();
  const db = new Database(":memory:");
  const LAT = 59.9, LNG = 10.75;
  const geocode = async () => null;

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);

    const fresh = new Date(Date.now() - 3600_000).toISOString().replace("T", " ").slice(0, 19);
    const addAgent = (id: string, name: string, takesOrders: boolean) => {
      db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories, lat, lng, city, is_active, is_verified, order_notifications_opt_in)
                  VALUES (?, ?, 'Testprodusent', 'self', ?, 'https://example.no', 'producer', ?, '["vegetables"]', ?, ?, 'Oslo', 1, ?, ?)`)
        .run(id, name, `${id}@example.no`, `k-${id}`, LAT, LNG, takesOrders ? 1 : 0, takesOrders ? 1 : 0);
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, email, phone) VALUES (?, 'verified', ?, '+47 400 11 111')").run(id, `${id}@example.no`);
    };
    const addProd = (id: string, agent: string, name: string, source: string, netWeight: string | null = null) =>
      db.prepare(`INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, category, availability_source, availability_updated_at, net_weight)
                  VALUES (?, ?, ?, ?, 40, 'stk', 'in_stock', 'vegetables', ?, ?, ?)`)
        .run(id, agent, name, name.toLowerCase(), source, source === "enrichment" ? null : fresh, netWeight);

    addAgent("ag-d-ord-stated", "D Ordre Stated Gård", true);
    addProd("p-d-ord-stated", "ag-d-ord-stated", "Gulrøtter", "admin_producer_confirmed");
    addAgent("ag-d-ord-scr", "D Ordre Skrap Gård", true);
    addProd("p-d-ord-scr", "ag-d-ord-scr", "Gulrøtter", "enrichment");
    addAgent("ag-d-con-stated", "D Kontakt Eier Gård", false);
    addProd("p-d-con-stated", "ag-d-con-stated", "Gulrøtter", "producer_dashboard");
    addAgent("ag-d-con-scr", "D Kontakt Skrap Gård", false);
    addProd("p-d-con-scr", "ag-d-con-scr", "Gulrøtter", "enrichment");
    addAgent("ag-d-con-food", "D Kontakt Mat Gård", false);
    addProd("p-d-con-food", "ag-d-con-food", "Gulrøtter", "enrichment", "500 g");

    // ══ S — producer_confirmed on every offer ═══════════════════════════
    {
      const res = await findOffers({ q: "gulrøtter", lat: LAT, lng: LNG, radiusKm: 50, limit: 5 }, { db, geocode });
      const by = (agent: string) => res.offers.find((o) => o.producer.agent_id === agent);
      assertEq(res.offers.length, 5, "S-00: setup: one offer from each of the five producers");
      assertTrue(res.offers.every((o) => typeof o.producer_confirmed === "boolean"), "S-01: every offer carries producer_confirmed (AC9)");
      assertEq([by("ag-d-ord-stated")?.producer.can_order, by("ag-d-ord-stated")?.producer_confirmed], [true, true], "S-02: producer takes orders, stated row -> true (as on 4c)");
      assertEq([by("ag-d-ord-scr")?.producer.can_order, by("ag-d-ord-scr")?.producer_confirmed], [true, false], "S-03: producer takes orders, scraped row -> false (as on 4c)");
      assertEq([by("ag-d-con-stated")?.producer.can_order, by("ag-d-con-stated")?.producer_confirmed], [false, true], "S-04: producer without order access, owner-stated row -> true");
      assertEq([by("ag-d-con-scr")?.producer.can_order, by("ag-d-con-scr")?.producer_confirmed], [false, false], "S-05: producer without order access, scraped row -> false");
      assertEq([by("ag-d-con-food")?.producer_confirmed, by("ag-d-con-food")?.food_info?.net_weight], [false, "500 g"], "S-06: a scraped row with food information -> false, food_info unchanged");
      assertTrue(res.offers.every((o) => !("stock_note" in o)), "S-07: findOffers adds no stock_note (unchanged)");
    }
  } finally {
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { db.close(); } catch { /* best-effort */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  console.log("── rfb-sok-lagerkilde-tilbud tests ──");
  runRfbSokLagerkildeTilbudTests({ log: true }).then((r) => {
    console.log(`\nrfb-sok-lagerkilde-tilbud: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) { console.log(r.failures.join("\n")); process.exit(1); }
    process.exit(0);
  });
}
