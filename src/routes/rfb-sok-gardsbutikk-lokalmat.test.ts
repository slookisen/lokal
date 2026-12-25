/**
 * rfb-sok-gardsbutikk-lokalmat.test.ts — A2A dev-request
 * 2026-12-25-rfb-sok-gardsbutikk-og-lokalmat-med-sted: «gårdsbutikk Hamar»,
 * «lokalmat Bergen» and «gårdsmat Trondheim» give the producers there.
 *
 * Live 2026-12-24 (lokal_search) the words were read as a producer name:
 * «gårdsbutikk Hamar» gave one farm shop in Drøbak, «lokalmat Bergen» gave
 * «Stana Lokalmat» in Tyssedal, and «lokal mat i Hamar» left out producers
 * because «lokal» was a filter.
 *
 * - A search of several words that asks for a farm shop or local food, and
 *   names no producer, is no name search (parseNaturalQuery).
 * - «gårdsbutikk», «gårdsutsalg» and «farm shop» are a keyword by the rule on
 *   «Slik rangerer vi»: the producers marked with the sales channel when there
 *   are any near the place, otherwise everyone, and the answer says so
 *   (discover() step 4b).
 * - «lokal mat», «lokale produsenter», «local food» filter on no «local» tag.
 * - One word, or a producer's own name, reads as before.
 *
 * In-memory DB with the production schema (restored in finally), geocoder
 * offline, no network.
 *
 * Exported runRfbSokGardsbutikkLokalmatTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-gardsbutikk-lokalmat.test.ts
 */

import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { captureTools, enterFixtures, namesIn, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const id = (n: number) => `2a000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function seed(n: number, name: string, lat: number, lng: number, city: string, categories: string[], products: string[]): Seed {
  return {
    id: id(n), name, lat, lng, city, categories,
    products: products.map((p) => ({ name: p, category: categories[0] })),
    catalog: products.map((p) => ({ name: p, priceNok: 50, category: categories[0] })),
  };
}

const SEEDS: Seed[] = [
  // Hamar: two farm shops by the sales-channel marking, two producers that are none
  seed(1, "Hedmark Svin", 60.7945, 11.068, "Hamar", ["meat"], ["Svinekoteletter"]),
  seed(2, "Mjøsepler", 60.82, 11.05, "Hamar", ["fruit"], ["Epler"]),
  seed(3, "Domkirkebakeren", 60.795, 11.07, "Hamar", ["bakery"], ["Rundstykker"]),
  seed(4, "Hedmark Honningkrukke", 60.79, 11.06, "Hamar", ["honey"], ["Lynghonning"]),
  // Bergen: no farm shop by the marking
  seed(5, "Fløyen Fisk", 60.3913, 5.3221, "Bergen", ["fish"], ["Torskefilet"]),
  seed(6, "Vestkant Ost", 60.39, 5.33, "Bergen", ["dairy"], ["Brunost"]),
  // The names that took over the searches, far from both
  seed(7, "Tomtermais — Gårdsbutikk", 59.66, 10.63, "Drøbak", ["vegetables"], ["Mais"]),
  seed(8, "Stana Lokalmat — Ullensvang", 60.12, 6.56, "Tyssedal", ["meat"], ["Fenalår"]),
  seed(9, "Løkken Gårdsmat", 63.12, 9.7, "Løkken Verk", ["meat"], ["Spekeskinke"]),
  seed(10, "Viker Gårdsutsalg — Vikersund", 59.97, 9.99, "Vikersund", ["eggs"], ["Egg"]),
  seed(11, "Gårdsutsalget", 58.15, 8.0, "Kristiansand", ["vegetables"], ["Poteter"]),
  seed(12, "Bærum Gårdsmat", 59.89, 10.52, "Bærum", ["vegetables"], ["Gulrot"]),
];
/** Marked with the sales channel «gårdsbutikk» (agent_salgskanal). */
const FARM_SHOPS = [1, 2, 7];

export async function runRfbSokGardsbutikkLokalmatTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const print = console.log;
  const same = (actual: unknown, expected: unknown, label: string): void => {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a === e) { passed++; if (log) print(`  ✓ ${label}`); return; }
    failed++;
    failures.push(`${label} (expected ${e}, got ${a})`);
    if (log) print(`  ✗ ${label} (expected ${e}, got ${a})`);
  };

  const fixtures = enterFixtures(SEEDS);
  console.log = () => { /* silence module chatter */ };
  try {
    const mark = fixtures.db.prepare("INSERT INTO agent_salgskanal (agent_id, category_slug, source) VALUES (?, 'gardsbutikk', 'auto')");
    for (const n of FARM_SHOPS) mark.run(id(n));
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { FARM_SHOP_WORDS, LOCAL_FOOD_WORDS } = require("../services/search-intent/rfb-filler-words") as typeof import("../services/search-intent/rfb-filler-words");
    const parse = (q: string) => marketplaceRegistry.parseNaturalQuery(q);
    const tools = captureTools();
    const search = async (query: string) => textOf(await tools.get("lokal_search")!({ query, limit: 10 }));
    const found = async (query: string) => namesIn(await search(query)).sort();
    const ALL_HAMAR = ["Domkirkebakeren", "Hedmark Honningkrukke", "Hedmark Svin", "Mjøsepler"];
    const HAMAR_SHOPS = ["Hedmark Svin", "Mjøsepler"];
    const BERGEN = ["Fløyen Fisk", "Vestkant Ost"];

    // 1. A farm shop near a place: the marked producers there
    for (const q of ["gårdsbutikk Hamar", "gårdsbutikker i Hamar", "gardsbutikk i Hamar", "gårdsutsalg nær Hamar",
      "hvor finner jeg en gårdsbutikk i Hamar", "farm shops near Hamar"]) {
      same(await found(q), HAMAR_SHOPS, `1: «${q}» gives the farm shops there`);
    }
    // … and everyone, said out loud, where none is marked
    const bergen = await search("gårdsbutikk i Bergen");
    same(namesIn(bergen).sort(), BERGEN, "1b: «gårdsbutikk i Bergen»: nobody there is marked, so everyone there");
    same(bergen.includes(await relaxedLine(search)), true, "1c: … and the answer says that the keyword was dropped");
    same((await search("gårdsbutikk Hamar")).includes(await relaxedLine(search)), false, "1d: «gårdsbutikk Hamar» drops nothing");

    // 2. Local food near a place: everyone there
    for (const q of ["lokalmat Hamar", "gårdsmat i Hamar", "lokal mat i Hamar", "lokale produsenter i Hamar", "local food in Hamar"]) {
      same(await found(q), ALL_HAMAR, `2: «${q}» gives everyone there`);
    }
    same(await found("lokalmat Bergen"), BERGEN, "2b: «lokalmat Bergen» gives the producers in Bergen");

    // 3. With a category the category decides
    same(await found("gårdsbutikk med epler i Hamar"), ["Mjøsepler"], "3: «gårdsbutikk med epler i Hamar»");
    same(parse("lokal ost i Bergen").tags, ["local"], "3b: «lokal ost» keeps its keyword, only the phrases for the whole catalogue lose it");

    // 4. A word nobody has is said to be unknown
    const unknown = await search("gårdsbutikk xyzzy");
    same([namesIn(unknown), unknown.includes("xyzzy")], [[], true], "4: «gårdsbutikk xyzzy» finds nobody and names the word");

    // 5. Names are found as before
    for (const [q, name] of [["Viker Gårdsutsalg", "Viker Gårdsutsalg — Vikersund"], ["Stana Lokalmat", "Stana Lokalmat — Ullensvang"],
      ["Tomtermais gårdsbutikk", "Tomtermais — Gårdsbutikk"], ["Bærum Gårdsmat", "Bærum Gårdsmat"], ["Gårdsutsalget", "Gårdsutsalget"],
      ["Løkken Gårdsmat", "Løkken Gårdsmat"]]) {
      same(await found(q), [name], `5: «${q}» finds the producer`);
    }

    // 6. The words themselves
    same([...FARM_SHOP_WORDS].every((w) => LOCAL_FOOD_WORDS.has(w)), true, "6: every farm-shop word is a local-food word");
    same([...LOCAL_FOOD_WORDS].filter((w) => w !== w.toLowerCase() || /\s/.test(w)), [], "6b: lower case, one word each");
    same(LOCAL_FOOD_WORDS.has("gårdssalg"), false, "6c: «gårdssalg» stays a drink word");
    for (const w of LOCAL_FOOD_WORDS) {
      const p = parse(`${w} i Hamar`);
      same([p._nameQuery, p._unknownTerms, p._farmShop], [undefined, undefined, FARM_SHOP_WORDS.has(w) ? true : undefined], `6d: «${w} i Hamar» is no name and no product`);
    }
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    console.log = print;
    fixtures.restore();
  }
  return { passed, failed, failures };
}

/** The line lokal_search puts first when a keyword was dropped, read from a search whose keyword nobody has. */
async function relaxedLine(search: (q: string) => Promise<string>): Promise<string> {
  return (await search("fersk fisk i Bergen")).split("\n")[0];
}

if (require.main === module) {
  runRfbSokGardsbutikkLokalmatTests({ log: true }).then((r) => {
    for (const f of r.failures) console.error("✗ " + f);
    console.log(`rfb-sok-gardsbutikk-lokalmat: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
