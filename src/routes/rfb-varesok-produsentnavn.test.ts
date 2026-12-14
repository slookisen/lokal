/**
 * rfb-varesok-produsentnavn.test.ts — dev-request
 * 2026-12-06-rfb-varesok-egg-treffer-egge-gard (found live 2026-12-05/06):
 * lokal_find_offers for «egg» near Sandvika offered «Egge Gård Liersider»
 * from «Egge Gård — Lier» (beverages) first, ahead of «Egg 30stk». «egg»
 * starts the word «Egge», a word-start match (level 1), and the category
 * check only covered a short term at the end of a word.
 *
 * The rule (catalog-offers.ts offerNameMatch, used by findOffers): a
 * word-start match in a word that repeats the producer's own name is no
 * match. Levels 2 and 3 count as before; productNameMatch is unchanged, so
 * lokal_search is untouched. The slice I-V tests
 * (rfb-offers-priser-ordgrense-avstand.test.ts) pin the rest of the word rule.
 *
 * Data: own fixtures through seedCategoryLabelOfferFixtures
 * (rfb-kategorietiketter-ikke-tilbud.test.ts) in an in-memory DB with the
 * production schema (restored in finally).
 *
 * Exported runRfbVaresokProdusentnavnTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-varesok-produsentnavn.test.ts
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { __setGeocodingFetchForTesting, __clearGeocodeCacheForTesting } from "../services/geocoding-service";
import { seedCategoryLabelOfferFixtures, sqliteTimestamp, type Seed, type CatalogRow } from "./rfb-kategorietiketter-ikke-tilbud.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const SANDVIKA = { lat: 59.8898, lng: 10.5236 };
const id = (n: number) => `1e000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const EGGE = id(801), NITTEDAL = id(802), EGGEN = id(803), ISHAV = id(804);

function seed(n: string, name: string, dLat: number, city: string, categories: string[], catalog: CatalogRow[]): Seed {
  return {
    id: n, name, lat: SANDVIKA.lat + dLat, lng: SANDVIKA.lng, city, categories,
    products: catalog.map((c) => ({ name: c.name, category: c.category ?? categories[0], ...(c.priceNok ? { price: `${c.priceNok} kr` } : {}) })),
    catalog,
  };
}

const SEEDS: Seed[] = [
  // Nearest: a cidery whose product names repeat its own name.
  seed(EGGE, "Egge Gård — Lier", 0.05, "Lier", ["beverages"],
    [{ name: "Egge Gård Liersider", priceNok: 199.9 }, { name: "Egge gård – Ekte sider 7%", priceNok: 89 }, { name: "Egge Gård Iseple", priceNok: 79 }]),
  seed(NITTEDAL, "Nittedal Gårdsbutikk", 0.1, "Nittedal", ["eggs"], [{ name: "Egg 30stk", priceNok: 120 }]),
  // A producer named like the term that sells the thing: a whole word still counts.
  seed(EGGEN, "Eggen Gård", 0.15, "Asker", ["eggs"], [{ name: "Eggen Gård frittgående egg", priceNok: 70 }]),
  seed(ISHAV, "Ishavsrøye — Sigerfjord", 0.2, "Sigerfjord", ["fish"], [{ name: "Ishavsrøye fersk filet", priceNok: 300 }]),
];

export async function runRfbVaresokProdusentnavnTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }

  const prevDb = __peekDbForTesting();
  const conn = new Database(":memory:");
  conn.pragma("journal_mode = DELETE");
  conn.pragma("foreign_keys = ON");
  __setDbForTesting(conn as any);
  __initSchemaForTesting(conn as any);
  seedCategoryLabelOfferFixtures(conn, sqliteTimestamp(new Date(Date.now() - 24 * 3600 * 1000)), SEEDS);
  __setGeocodingFetchForTesting((async () => ({ ok: false, status: 404, json: async () => ({}) } as Response)) as typeof fetch);
  __clearGeocodeCacheForTesting();
  const prevLog = console.log;
  if (!log) console.log = () => { /* silence module chatter */ };

  try {
    const { findOffers, offerNameMatch } = require("../services/catalog-offers") as typeof import("../services/catalog-offers");
    const offersOf = (r: { offers: any[] }) => r.offers.map((o) => `${o.producer.name}: ${o.product_name}`);

    // offerNameMatch: only a word start in a word of the producer's name is dropped.
    const cases: Array<[string, string, string, boolean, number]> = [
      ["Egge Gård Liersider", "egg", "Egge Gård — Lier", false, 0],
      ["Egge gård – Ekte sider 7%", "egg", "Egge Gård — Lier", false, 0],
      ["Egge Gård Iseple", "is", "Egge Gård — Lier", false, 1],
      ["Ishavsrøye fersk filet", "is", "Ishavsrøye — Sigerfjord", false, 0],
      ["Eggekartong", "egg", "Fana Egg Fixture", false, 1],
      ["Eggen Gård frittgående egg", "egg", "Eggen Gård", false, 3],
      ["Eggen Gård Gårdsegg", "egg", "Eggen Gård", true, 2],
      ["Egg 30stk", "egg", "Nittedal Gårdsbutikk", false, 3],
      ["Eggekartong", "egg", "", false, 1],
    ];
    assertEq(cases.map(([n, t, p, c]) => offerNameMatch(n, t, p, c)), cases.map((c) => c[4]),
      "offerNameMatch: a word start in a word of the producer's name is no match; other word starts and levels 2 and 3 are as productNameMatch gives them");

    // AK1: «egg» near Sandvika offers «Egg 30stk», not the cidery's own-name rows.
    const egg = await findOffers({ q: "egg", lat: SANDVIKA.lat, lng: SANDVIKA.lng, radiusKm: 30 });
    assertEq(offersOf(egg), ["Nittedal Gårdsbutikk: Egg 30stk", "Eggen Gård: Eggen Gård frittgående egg"],
      "«egg» near Sandvika: no offer from «Egge Gård — Lier» («Egge Gård Liersider»); «Egg 30stk» and a whole-word egg row at «Eggen Gård» stay");
    assertTrue(!(egg.category_matches ?? []).some((m: any) => m.producer.name === "Egge Gård — Lier"),
      "«egg» near Sandvika: «Egge Gård — Lier» is no category match either");

    // A word start outside the producer's name still counts at the same producer.
    const is = await findOffers({ q: "is", lat: SANDVIKA.lat, lng: SANDVIKA.lng, radiusKm: 30 });
    assertEq(offersOf(is), ["Egge Gård — Lier: Egge Gård Iseple"],
      "«is» near Sandvika: «Iseple» (not a word of the producer's name) stays; «Ishavsrøye fersk filet» from «Ishavsrøye — Sigerfjord» does not");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    console.log = prevLog;
    __setGeocodingFetchForTesting();
    __clearGeocodeCacheForTesting();
    if (prevDb) __setDbForTesting(prevDb as any);
  }

  return { passed, failed, failures };
}

// Standalone runner
if (require.main === module) {
  runRfbVaresokProdusentnavnTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    // Explicit exit: requiring the route modules leaves background timers open.
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
