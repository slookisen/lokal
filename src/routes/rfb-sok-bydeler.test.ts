/**
 * rfb-sok-bydeler.test.ts — A2A dev-request
 * 2026-12-25-rfb-sok-bydeler-og-bakeri-med-sted: a part of a town («Grønland»,
 * «Godvik», «City Syd») is a place in the search, and goods next to a town
 * («bakeri Voss») are a search for those goods there, with or without «i». The
 * same on MCP lokal_search, /sok (runSokSearch, also the map and WebMCP),
 * GET /api/marketplace/search and POST /a2a.
 *
 * Measured 2026-12-25 on the catalogue: «Grønland» was the island, 2 141 km
 * away; 111 of 395 searches with a part of a town gave nobody; and 864 of
 * 2 004 searches for «bakeri», «meieri» or «bryggeri» and a town had none of
 * those goods among the first three.
 *
 * In-memory DB with the production schema (restored in finally); the place
 * register is a table here, no network.
 *
 * Exported runRfbSokBydelerTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-bydeler.test.ts
 */

import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { call, type TestSummary } from "./rfb-sok-fylke-landsdel.test";
import { captureTools, enterFixtures, namesIn, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

function seed(n: number, name: string, lat: number, lng: number, city: string, category: string, product: string): Seed {
  return {
    id: `2c000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name, lat, lng, city, categories: [category],
    products: [{ name: product, category }], catalog: [{ name: product, priceNok: 50, category }],
  };
}

/** Three producers of the same goods at a place: with fewer hits /sok and the API fill up from the rest of the country. */
const three = (n: number, names: readonly [string, string, string], lat: number, lng: number, city: string, category: string, product: string): Seed[] =>
  names.map((name, i) => seed(n + i, name, lat + i * 0.001, lng, city, category, product));

const TORGET = ["Torgets Frukt", "Akerselva Bær", "Vaterland Epler"] as const;
const BRAKSTAD = ["H. Brakstad", "Askøybrua Pølser", "Kjøkkelvik Kjøtt"] as const;
const NIDAROS = ["Nidaros Sjømat", "Kroppan Fisk", "Sentervegen Reker"] as const;
const GRORUDDALEN = ["Groruddalen Bakst", "Alfaset Brød", "Haugen Boller"] as const;
const HEGDEHAUGEN = ["Hegdehaugen Brødhus", "Ullevålsveien Bakst", "Bjølsen Boller"] as const;
const EVANGER = ["Evanger Landhandel", "Bulken Brød", "Mjølfjell Lefse"] as const;
const HANGURS = ["Hangurs Mikrobryggeri", "Bordalen Ølbryggeri", "Lønavatnet Øl"] as const;
const HOKKSUND = ["Hokksund Lomper", "Vestfossen Bakst", "Skotselv Brød"] as const;
const VOSS_NAMES = ["Vossasmøret", "Smalahovetunet Voss", "Voss Gardsslakteri"] as const;

const SEEDS: Seed[] = [
  ...three(1, TORGET, 59.912, 10.762, "Oslo", "fruit", "Epler"),
  ...three(4, GRORUDDALEN, 59.948, 10.895, "Oslo", "bakery", "Grovbrød"),
  ...three(7, HEGDEHAUGEN, 59.927, 10.732, "Oslo", "bakery", "Surdeigsbrød"),
  ...three(10, BRAKSTAD, 60.381, 5.203, "Bergen", "meat", "Pinnekjøtt"),
  ...three(13, NIDAROS, 63.36, 10.38, "Trondheim", "fish", "Klippfisk"),
  ...three(16, EVANGER, 60.648, 6.31, "Evanger", "bakery", "Lefse"),
  ...three(19, HANGURS, 60.64, 6.41, "Voss", "beverages", "Pale Ale"),
  ...three(22, HOKKSUND, 59.77, 9.91, "Hokksund", "bakery", "Lomper"),
  // Named after Voss, and none of them bakes or brews
  seed(25, VOSS_NAMES[0], 60.63, 6.42, "Voss", "honey", "Honning"),
  seed(26, VOSS_NAMES[1], 60.65, 6.4, "Voss", "meat", "Smalahove"),
  seed(27, VOSS_NAMES[2], 60.62, 6.45, "Voss", "meat", "Lammekjøtt"),
  // Named after a part of a town: in it, and 45 km away
  seed(28, "Vika Frukt og Grønt", 59.912, 10.722, "Oslo", "fruit", "Pærer"),
  seed(29, "Lille Tøyen Kolonial", 59.916, 10.77, "Oslo", "dairy", "Brunost"),
  seed(30, "Solsiden Andelslandbruk", 60.42, 5.48, "Arna", "vegetables", "Gulrot"),
  seed(31, "Furuset Tunet", 60.12, 11.47, "Nes", "bakery", "Flatbrød"),
  // The only one in Øvre Eiker, a place of two words, and no bakery
  seed(32, "Eiker Hjort", 59.77, 9.9, "Øvre Eiker", "meat", "Hjortestek"),
  // «Sjømat» only ends in a word of names, and this name has the place and that ending
  seed(33, "Bremangermat", 61.85, 4.98, "Bremanger", "fish", "Tørrfisk"),
  // A place with «i» in it, which the lookup leaves out
  seed(34, "Bakeriet Mo i Rana", 66.31, 14.14, "Mo i Rana", "bakery", "Skolebrød"),
  // Named after a part of Oslo: in it, 9 km from it, and in Telemark
  seed(38, "Manglerud Bær", 59.89, 10.846, "Oslo", "fruit", "Bringebær"),
  seed(39, "Rayan Mat — Manglerud", 59.946, 10.725, "Oslo", "meat", "Lammelår"),
  seed(40, "Mangleruddalen Hjort", 59.4, 8.9, "Bø", "meat", "Hjortekjøtt"),
  // «Nordstrand» only inside a longer word of a name
  seed(41, "Nordstrandholmen Reker", 67.28, 14.4, "Bodø", "fish", "Reker"),
  // A brewery that a search for beer misses (its category is wrong), and a name of goods and two places
  seed(42, "Otra Brygg — Evje", 58.587, 7.8, "Evje", "meat", "Pølse"),
  seed(43, "Viken Bakeri — Flateby", 59.83, 11.15, "Flateby", "bakery", "Kneipp"),
  // Far from all of them
  ...three(35, ["Aasen Kjøtt", "Aabakken Epler", "Aaland Bakst"], 58.2, 8.1, "Birkeland", "meat", "Kjøttdeig"),
];

/** What Kartverket answers for the name alone (2026-12-25), shortened to the fields the lookup reads. */
const REGISTER: Record<string, [type: string, name: string, lat: number, lng: number]> = {
  "grønland": ["Øy i sjø", "Grønland", 72.00119, -27.78719],
  "vika": ["Grend", "Vika", 66.36, 12.36],
  "midtbyen": ["Bydel", "Midtbyen", 60.19339, 11.99988],
  "roa": ["Tettsted", "Roa", 60.29093, 10.61591],
  "øvre eiker": ["Kommune", "Øvre Eiker", 59.74417, 9.84121],
};

const SURFACES = ["mcp", "sok", "api", "a2a"] as const;

export async function runRfbSokBydelerTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const { a2aConversationCap } = require("../services/a2a-traffic-classifier") as typeof import("../services/a2a-traffic-classifier");
  const geo = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const asked: string[] = [];
  geo.__setGeocodingFetchForTesting((async (url: any) => {
    const name = (new URL(String(url)).searchParams.get("sok") ?? "").toLowerCase();
    asked.push(name);
    const hit = REGISTER[name];
    const navn = hit ? [{ navneobjekttype: hit[0], stedsnavn: [{ skrivemåte: hit[1] }], representasjonspunkt: { nord: hit[2], øst: hit[3] } }] : [];
    return { ok: true, status: 200, json: async () => ({ navn }) } as Response;
  }) as typeof fetch);
  geo.__clearGeocodeCacheForTesting();
  a2aConversationCap.reset();
  try {
    const { marketplaceRegistry, isPlaceWord, placeWordsIn } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { runSokSearch } = require("../services/rfb-sok-search") as typeof import("../services/rfb-sok-search");
    const { RFB_TOWN_PARTS } = require("../config/rfb-search-districts") as typeof import("../config/rfb-search-districts");
    const { haversineDistanceKm } = require("../services/geo-distance") as typeof import("../services/geo-distance");
    const apiRouter = (require("./marketplace") as any).default;
    const a2aRouter = (require("./a2a") as any).default;
    const tools = captureTools();
    const names = (rows: any[]): string[] => rows.map((r) => (r.agent ?? r).name);
    const on: Record<(typeof SURFACES)[number], (q: string) => Promise<string[]>> = {
      mcp: async (q) => namesIn(textOf(await tools.get("lokal_search")!({ query: q, limit: 10 }))),
      sok: async (q) => names((await runSokSearch({ q, coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false })).results),
      api: async (q) => names((await call(apiRouter, "GET", "/search", { q })).results ?? []),
      a2a: async (q) => {
        const r = await call(a2aRouter, "POST", "/a2a", {}, { jsonrpc: "2.0", method: "message/send", id: "g", params: { message: { role: "user", parts: [{ kind: "text", text: q }] } } });
        return names(r?.result?.artifacts?.[0]?.parts?.[0]?.data?.agents ?? []);
      },
    };
    const parse = (q: string): any => marketplaceRegistry.parseNaturalQuery(q);
    /** On every surface: all of `here`, one of them first, and none of `not`. */
    const everywhere = async (q: string, here: readonly string[], not: readonly string[], label: string) => {
      for (const s of SURFACES) {
        const got = await on[s](q);
        same([here.includes(got[0]) ? "one of them" : got[0], here.filter((n) => !got.includes(n)), not.filter((n) => got.includes(n))], ["one of them", [], []], `${label} «${q}» on ${s}`);
      }
    };

    // 1. The table: every name and alias is that point, near one of the towns it is part of, and a place word
    const TOWNS = ["Oslo", "Bergen", "Trondheim", "Stavanger", "Kristiansand", "Drammen", "Tromsø"].map((t) => geo.townPosition(t)!);
    const spelled = RFB_TOWN_PARTS.flatMap((d) => [d.name, ...(d.aliases ?? [])].map((n) => [n, d] as const));
    same(new Set(spelled.map(([n]) => n.toLowerCase())).size, spelled.length, "1a: no name stands there twice");
    const TOWN_OF: Record<string, readonly string[]> = {
      Oslo: ["Grønland", "Vika", "Ensjø", "Helsfyr", "Sørenga", "Holmenkollen", "Lilleaker", "Årvoll", "Nordstrand", "Alnabru", "Youngstorget", "Birkelunden", "Vulkan"],
      Bergen: ["Godvik", "Danmarks plass", "Lagunen", "Rådal", "Mjølkeråen", "Olsvik", "Sandsli"],
      Trondheim: ["City Syd", "Midtbyen", "Solsiden", "Flatåsen", "Jakobsli"],
      Stavanger: ["Jåttåvågen"], Kristiansand: ["Vågsbygd", "Sørlandsparken"], Drammen: ["Gulskogen"], "Tromsø": ["Kaldfjord"],
    };
    const wrong: string[] = [];
    for (const [town, parts] of Object.entries(TOWN_OF)) for (const n of parts) {
      const d = RFB_TOWN_PARTS.find((p) => p.name === n), t = geo.townPosition(town)!;
      if (!d || haversineDistanceKm(t.lat, t.lng, d.lat, d.lng) >= 17) wrong.push(`${n}: not in ${town}`);
    }
    for (const [n, d] of spelled) {
      const g = await geo.geocodingService.geocode(n);
      if (!g || g.source !== "hardcoded" || g.lat !== d.lat || g.lng !== d.lng || g.radiusKm !== d.radiusKm) wrong.push(`${n}: the lookup`);
      if (!TOWNS.some((t) => haversineDistanceKm(t.lat, t.lng, d.lat, d.lng) < 17)) wrong.push(`${n}: far from every town`);
      if (d.radiusKm < 2 || d.radiusKm > 6) wrong.push(`${n}: the radius`);
      if (placeWordsIn(`honning ${n}`).size === 0) wrong.push(`${n}: no place word`);
    }
    same(wrong, [], "1b: every name in the table");
    same(asked, [], "1c: the place register is not asked for any of them");
    const roa = await geo.geocodingService.geocode("Roa");
    same(["kampen", "hoff", "skjold"].filter((w) => geo.townPosition(w)), [], "1e: an ordinary word, or a name a place elsewhere has too, is no part of a town here");
    same([roa?.lat, isPlaceWord("Røa"), (await geo.geocodingService.geocode("Røa"))?.lat], [60.29093, true, 59.948], "1d: «Roa» is the poststed in Lunner, «Røa» the part of Oslo");

    // 2. A search with a part of a town: the producers there, not those with its name far away
    await everywhere("frukt og grønt Grønland", TORGET, ["Aabakken Epler", "Eiker Hjort"], "2a:");
    await everywhere("slakter Godvik", BRAKSTAD, ["Aasen Kjøtt", "Eiker Hjort"], "2b:");
    await everywhere("fiskebutikk City Syd", NIDAROS, ["Bremangermat"], "2c:");
    await everywhere("bakeri Furuset", GRORUDDALEN, ["Furuset Tunet", ...EVANGER], "2d:");
    await everywhere("lokalmat Furuset", GRORUDDALEN, ["Furuset Tunet", ...EVANGER], "2e:");
    await everywhere("bakeri St. Hanshaugen", HEGDEHAUGEN, ["Furuset Tunet", ...EVANGER], "2f:");

    // The town the text names too, when the part of a town is far from it
    await everywhere("bakeri Furuset Voss", EVANGER, GRORUDDALEN, "2g:");
    await everywhere("frukt Grønland Oslo", TORGET, EVANGER, "2h:");
    same((await geo.geocodingService.extractAndGeocode("frukt Grønland Oslo"))?.lat, 59.912, "2i: and the part of a town in its own town");

    // 3. Goods next to a town: as with «i», in any order, and never the producers named after the town
    for (const [goods, town] of [["bakeri", "Voss"], ["bryggeri", "Voss"], ["meieri", "Grønland"], ["sjømat", "Voss"], ["bakeri", "Øvre Eiker"], ["bakeri", "Danmarks plass"]]) {
      const withI = parse(`${goods} i ${town}`);
      for (const q of [`${goods} ${town}`, `${town} ${goods}`]) {
        const p = parse(q);
        same([p._nameQuery, p.categories], [undefined, withI.categories], `3a: «${q}» is no name search`);
      }
    }
    same(["bakeri – Voss", "sjømat Manglerud"].map((q) => parse(q)._nameQuery ?? null), [null, null], "3a: nor with a dash, nor where a name only has «mat» as a word of its own");
    same(["sjømat butikk Voss", "bakeri og ysteri Voss"].map((q) => parse(q)._nameQuery), ["butikk Voss", "ysteri Voss"], "3a: with a word of names only beside the goods the place stays in the name");
    await everywhere("bakeri Voss", EVANGER, VOSS_NAMES, "3b:");
    await everywhere("Voss bryggeri", HANGURS, VOSS_NAMES, "3c:");
    await everywhere("bakeri Øvre Eiker", HOKKSUND, ["Eiker Hjort"], "3d:");

    // 4. A producer's name still finds the producer
    for (const n of ["Vika Frukt og Grønt", "Lille Tøyen Kolonial", "Solsiden Andelslandbruk", "Furuset Tunet", "Smalahovetunet Voss"]) await everywhere(n, [n], [], "4a:");
    await everywhere("slakteri Voss", ["Voss Gardsslakteri"], ["Vossasmøret"], "4b:");
    await everywhere("Bremanger Sjømat", ["Bremangermat"], NIDAROS, "4c:");
    await everywhere("bryggeri Evje", ["Otra Brygg — Evje"], HANGURS, "4c: missed by the goods,");
    await everywhere("Viken Bakeri Flateby", ["Viken Bakeri — Flateby"], EVANGER, "4c: without the dash,");
    await everywhere("Furuset Nes", ["Furuset Tunet"], EVANGER, "4c: with its town,");
    same(["Viken Bakeri Flateby", "lam gardsslakteri Voss", "bakeri Flateby"].map((q) => parse(q)._nameQuery ?? null), ["Flateby", "gardsslakteri Voss", null],
      "4c: a whole name and a word that is no goods are read as a name, goods and a place where the search finds the producer are not");
    same(parse("Voss Bremanger Sjømat")._nameQuery, "Bremanger", "4c: each place is weighed by itself");
    // One word: the producer with it in the name, as «Slik rangerer vi» says; without such a producer, or next to goods, the place
    for (const [q, name] of [["Furuset", "Furuset Tunet"], ["tøyen", "Lille Tøyen Kolonial"], ["Solsiden", "Solsiden Andelslandbruk"]]) await everywhere(q, [name], EVANGER, "4d:");
    await everywhere("Manglerud", ["Manglerud Bær", "Rayan Mat — Manglerud"], ["Mangleruddalen Hjort"], "4d: within 30 km,");
    same(["Grønland", "Godvik", "Nordstrand", "Heimdal", "Majorstuen", "brød Furuset"].map((q) => parse(q)).filter((p) => p._nameQuery || p._unknownTerms), [], "4e: neither a name nor an unknown word");
    const there = await on.sok("Grønland");
    same([TORGET.filter((n) => !there.includes(n)), there.includes(EVANGER[0])], [[], false], "4f: «Grønland» alone gives the producers there");
    same([parse("gård Voss")._nameQuery, parse("ysteri Voss")._nameQuery, parse("Bremanger Sjømat")._nameQuery, parse("bakeri Mo i Rana")._nameQuery],
      ["gård Voss", "ysteri Voss", "Bremanger", "Mo Rana"], "4g: a word of names only, a name written otherwise and a place with «i» in it are read as before");
  } catch (err) {
    failed++;
    failures.push("unexpected error: " + String((err as Error)?.stack ?? err));
  } finally {
    console.log = print;
    a2aConversationCap.reset();
    fixtures.restore();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSokBydelerTests({ log: true }).then((r) => {
    console.log(`rfb-sok-bydeler: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log("  FAIL " + f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
