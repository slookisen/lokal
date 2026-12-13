/**
 * admin-agents-location-coherence.test.ts — dev-request
 * 2026-12-04-rfb-gamle-feil-i-sted-og-avstand, S1 (AK1). Pure classifier +
 * the real GET route against an in-memory DB: auth, classes, counts, limit,
 * no contact data, and no writes.
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runAdminAgentsLocationCoherenceTests(
  opts: { log?: boolean } = {},
): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const eq = (a: unknown, b: unknown, label: string) => {
    const ok = JSON.stringify(a) === JSON.stringify(b);
    if (ok) passed++;
    else {
      failed++;
      failures.push(`✗ ${label}\n    expected: ${JSON.stringify(b)}\n    actual:   ${JSON.stringify(a)}`);
    }
    if (opts.log) console.log(`  ${ok ? "ok" : "✗"} ${label}`);
  };

  const prevDb = (() => {
    try { return require("../database/init").getDb(); } catch { return undefined; }
  })();
  const prevAdminKey = process.env.ADMIN_KEY;
  process.env.ADMIN_KEY = "location-coherence-test-key";
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");

  try {
    const { classifyLocationCoherence } = require("./admin-agents-location-coherence") as
      typeof import("./admin-agents-location-coherence");

    // AK1 (pure): the Myrvang shape — address says 9360 Bardu, stored 9107, city Tromsø.
    const myrvang = classifyLocationCoherence({
      address: "Sundliveien 416, 9360 Bardu", postal_code: "9107", city: "Tromsø",
    });
    eq(myrvang.classes, ["postnummer_mismatch", "city_mismatch"], "pure AK1: Myrvang shape -> both classes");
    eq(myrvang.stored_postnummer, "9107", "pure: stored postnummer reported");
    eq(myrvang.address_postnummer, "9360", "pure: address postnummer reported");
    eq(classifyLocationCoherence({ address: "Sundliveien 416, 9360 Bardu", postal_code: "9360", city: "Bardu" }).classes,
      [], "pure AK1: clean row -> no class");
    eq(classifyLocationCoherence({ address: "Storgata 1", postal_code: "9107", city: "kvaløya" }).classes,
      [], "pure: city equal to poststed (case-insensitive) -> clean");
    eq(classifyLocationCoherence({ address: "Storgata 1", postal_code: "9107", city: "TROMSØ" }).classes,
      [], "pure: city equal to kommune -> clean");
    eq(classifyLocationCoherence({ address: "Storgata 1", postal_code: "9360", city: "Tromsø" }).classes,
      ["city_mismatch"], "pure: city neither poststed nor kommune of stored postnummer -> city_mismatch");
    eq(classifyLocationCoherence({ address: "Storgata 1", postal_code: null, city: "Tromsø" }),
      { classes: [], stored_postnummer: null, address_postnummer: null, expected_city: [], stored_postnummer_status: "none" },
      "pure: no stored postnummer -> never flagged, status none");
    eq(classifyLocationCoherence({ address: "Storgata 1", postal_code: "0000", city: "Tromsø" }).stored_postnummer_status,
      "none", "pure: placeholder 0000 counts as no postnummer");
    eq(classifyLocationCoherence({ address: "Storgata 1", postal_code: "9999", city: "Tromsø" }),
      { classes: [], stored_postnummer: "9999", address_postnummer: null, expected_city: [], stored_postnummer_status: "unknown" },
      "pure: unknown stored postnummer -> no city_mismatch, status unknown");

    __setDbForTesting(db as any);
    __initSchemaForTesting(db as any);
    const ins = (
      id: string, city: string | null, opt: { active?: number; lat?: number | null; prec?: string | null; vertical?: string } = {},
    ) => {
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, is_active, lat, lng, geo_precision, vertical_id)
         VALUES (?, ?, '', 't', 'secret-owner@example.com', 'https://example.com', 'producer', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, `Gard ${id}`, `key-${id}`, city, opt.active ?? 1, opt.lat ?? null, opt.lat == null ? null : 18.9,
        opt.prec ?? null, opt.vertical ?? "rfb");
    };
    const know = (id: string, address: string | null, postal: string | null) =>
      db.prepare(`INSERT INTO agent_knowledge (agent_id, address, postal_code, phone, email) VALUES (?, ?, ?, '99999999', 'kontakt@example.com')`)
        .run(id, address, postal);

    ins("myrvang", "Tromsø", { lat: 69.65, prec: null });          // both classes + missing precision
    know("myrvang", "Sundliveien 416, 9360 Bardu", "9107");
    ins("clean", "Bardu", { lat: 68.86, prec: "address" });        // clean
    know("clean", "Sundliveien 416, 9360 Bardu", "9360");
    ins("nopnr", "Tromsø", { lat: 69.6, prec: "city" });            // no stored postnummer
    know("nopnr", "Storgata 1", null);
    ins("unknown", "Tromsø");                                       // unknown postnummer, no coords
    know("unknown", "Storgata 1", "9999");
    ins("cityonly", "Tromsø", { lat: 68.8, prec: "" });             // city_mismatch only, missing precision
    know("cityonly", "Storgata 1", "9360");
    ins("inactive", "Tromsø", { active: 0, lat: 69.6 });            // not scanned
    know("inactive", "Sundliveien 416, 9360 Bardu", "9107");
    ins("dental", "Tromsø", { vertical: "dental", lat: 69.6 });     // other vertical, not scanned
    know("dental", "Sundliveien 416, 9360 Bardu", "9107");

    const router = require("./admin-agents-location-coherence").default;
    const call = (headers: Record<string, string>, query: Record<string, string> = {}) => {
      let out: { status: number; body: any } = { status: 200, body: undefined };
      const res: any = {
        statusCode: 200,
        status(c: number) { this.statusCode = c; return this; },
        json(p: any) { out = { status: this.statusCode, body: p }; return this; },
      };
      router.handle({ method: "GET", url: "/", query, headers, body: undefined }, res, () => {});
      return out;
    };

    eq(call({}).status, 403, "auth: no admin key -> 403");
    eq(call({ "x-admin-key": "wrong" }).status, 403, "auth: wrong admin key -> 403");

    const changesBefore = (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const r = call({ "x-admin-key": "location-coherence-test-key" });
    const changesAfter = (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    eq(changesAfter, changesBefore, "read-only: the route writes nothing");

    eq(r.status, 200, "route: 200 with admin key");
    eq(r.body.scanned_count, 5, "route: only active RFB producers are scanned");
    eq(r.body.counts, {
      postnummer_mismatch: 1, city_mismatch: 2, missing_precision: 2, no_postnummer: 1, unknown_postnummer: 1,
    }, "route: counts per class");
    eq(r.body.flagged_total, 2, "route: two flagged rows");
    const byId: Record<string, any> = {};
    for (const row of r.body.rows) byId[row.id] = row;
    eq(byId.myrvang?.classes, ["postnummer_mismatch", "city_mismatch"], "route AK1: Myrvang row has both classes");
    eq(byId.cityonly?.classes, ["city_mismatch"], "route: city-only row");
    eq(byId.clean, undefined, "route AK1: clean row is not listed");
    const blob = JSON.stringify(r.body);
    eq(/example\.com|99999999|Gard /.test(blob), false, "route: no contact data or names in the response");

    const capped = call({ "x-admin-key": "location-coherence-test-key" }, { limit: "1" });
    eq([capped.body.returned, capped.body.flagged_total, capped.body.truncated, capped.body.counts.city_mismatch],
      [1, 2, true, 2], "route: limit caps the list, totals are independent of the cap");
  } catch (err) {
    failed++;
    failures.push(`location-coherence: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    if (prevDb) __setDbForTesting(prevDb);
    try { delete require.cache[require.resolve("./admin-agents-location-coherence")]; } catch { /* ignore */ }
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminAgentsLocationCoherenceTests({ log: true }).then((r) => {
    console.log(`\nlocation-coherence: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) { console.log(r.failures.join("\n")); process.exit(1); }
    process.exit(0);
  });
}
