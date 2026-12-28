/**
 * opplevagent-sok.test.ts — Opplevagent's free-text search answers the
 * question, on the website and for AI assistants (A2A dev-request
 * 2026-12-28-opplevagent-sok-forstaar-sporsmalet).
 *
 * Runs standalone (npx tsx src/services/opplevagent-sok.test.ts) and from
 * tests/test.ts. In-memory DB, own copy of the store in require.cache.
 */

import express from "express";
import * as http from "http";

export interface TestSummary { passed: number; failed: number; failures: string[] }

type Row = { id: string; title: string; title_no?: string; description?: string; category: string; fylke: string; kommune: string; lat?: number; lng?: number; confidence?: string; indoor?: string; price?: number; band?: string };

const ROWS: Row[] = [
  { id: "husky", title: "Husky Adventure in Tamokdalen", title_no: "Hundekjøring i Tamokdalen", category: "vinter_sno", fylke: "Troms", kommune: "Tromsø", description: "Kjør ditt eget spann." },
  { id: "aurora", title: "Aurora Chase by Minibus", category: "natur_friluft", fylke: "Troms", kommune: "Tromsø", description: "Jakt på lyset med guide." },
  { id: "climb", title: "Guided climbing course, Svolvær", category: "adrenalin_action", fylke: "Nordland", kommune: "Vågan", description: "Kurs for nybegynnere." },
  { id: "kayak", title: "Sea Kayak Tour Reine", category: "natur_friluft", fylke: "Nordland", kommune: "Moskenes" },
  { id: "snow", title: "Snowmobile trip on Finnmarksvidda", category: "vinter_sno", fylke: "Finnmark", kommune: "Alta" },
  { id: "carib", title: "Caribbean dance evening", category: "kultur_historie", fylke: "Oslo", kommune: "Oslo", lat: 59.913, lng: 10.752 },
  { id: "rib", title: "RIB-safari fra Aker Brygge", category: "sightseeing_transport", fylke: "Oslo", kommune: "Oslo", lat: 59.91, lng: 10.73, price: 250 },
  { id: "museum", title: "Bymuseet", category: "kultur_historie", fylke: "Oslo", kommune: "Oslo", lat: 59.92, lng: 10.70, band: "gratis", indoor: "indoor" },
  { id: "padle", title: "Kajakk på Tyrifjorden", category: "natur_friluft", fylke: "Buskerud", kommune: "Hole", lat: 60.08, lng: 10.25, confidence: "medium" },
  { id: "strand", title: "Bad på Bore strand", category: "natur_friluft", fylke: "Rogaland", kommune: "Klepp" },
  { id: "igloo", title: "Arctic igloo night", category: "overnatting_opplevelse", fylke: "Finnmark", kommune: "Alta" },
  { id: "snohotell", title: "Kirkenes snøhotell", category: "overnatting_opplevelse", fylke: "Finnmark", kommune: "Sør-Varanger", confidence: "medium" },
  { id: "bergen", title: "Fjord cruise to Mostraumen", category: "sightseeing_transport", fylke: "Vestland", kommune: "Bergen" },
];

export async function runOpplevagentSokTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0, failed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string): void => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) { passed++; if (log) console.log(`  ✓ ${label}`); return; }
    failed++;
    failures.push(`✗ ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
    if (log) console.log("  " + failures[failures.length - 1]);
  };

  const prevPath = process.env.EXPERIENCES_DB_PATH;
  process.env.EXPERIENCES_DB_PATH = ":memory:";
  const restore = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
    require.resolve("../database/db-factory"), require.resolve("./experience-store"), require.resolve("./experiences-query-intent"),
    require.resolve("../routes/opplevelser"), require.resolve("../routes/experiences-seo"),
  ]);
  let server: http.Server | undefined;
  try {
    const factory = require("../database/db-factory") as typeof import("../database/db-factory");
    factory.__resetDbFactoryForTesting();
    const db = factory.getDb("experiences");
    const store = require("./experience-store") as typeof import("./experience-store");
    const { interpretDiscoverQuery } = require("./experiences-query-intent") as typeof import("./experiences-query-intent");
    const { searchWordVariants } = require("./opplevagent-search-words") as typeof import("./opplevagent-search-words");

    const ins = db.prepare(`INSERT INTO experiences (id, slug, title, title_no, description, category, fylke, kommune, loc_lat, loc_lon, geo_precision, confidence, verification_status, indoor_outdoor, price_from, price_band)
      VALUES (@id, @id, @title, @title_no, @description, @category, @fylke, @kommune, @lat, @lng, @geo, @confidence, 'verified', @indoor, @price, @band)`);
    for (const r of ROWS) ins.run({ title_no: null, description: null, lat: null, lng: null, indoor: null, price: null, band: null, confidence: "high", ...r, geo: r.lat ? "address" : null });
    const prov = db.prepare(`INSERT INTO experience_providers (id, navn, vertical, fylke, kommune, poststed, producer_type, slug, enrichment_state, verification_status, source, confidence)
      VALUES (@id, @navn, 'experiences', @fylke, @kommune, @kommune, @type, @id, 'raw', 'pending_verify', 'test-fixture', 'medium')`);
    prov.run({ id: "ale", navn: "Åsane Ølkompani", fylke: "Vestland", kommune: "Bergen", type: "bryggeri" });
    prov.run({ id: "brygg", navn: "Vågen Mikrohus", fylke: "Vestland", kommune: "Bergen", type: "bryggeri" });
    prov.run({ id: "eple", navn: "Epleblomsten", fylke: "Vestland", kommune: "Ullensvang", type: "cideri" });

    const web = (q: string) => store.runOpplevagentSokTextSearch(q).rows.map((r) => r.id);
    const has = (q: string, id: string) => web(q).includes(id);

    // ── A question is read, not only its letters ──
    eq(web("things to do in Oslo"), ["museum", "carib", "rib"], "w1: a question names a place: everything in Oslo, in the lists' order (sure first, then by title)");
    eq(web("Hva kan jeg gjøre i Tromsø i helgen?"), web("tromso"), "w2: «Tromso» and a whole sentence are Tromsø");
    eq(web("tromsø"), ["aurora", "husky"], "w3: both are there");
    eq(web("vinter i Tromsø").length, 2, "w4: a season narrows nothing that has no season");

    // ── Another word for the same activity, in either language ──
    for (const [q, id] of [["hundesledetur", "husky"], ["hundekjoring tromso", "husky"], ["dog sledding", "husky"], ["nordlys tromsø", "aurora"], ["northern lights in Tromsø", "aurora"],
      ["fjellklatring i lofoten", "climb"], ["kajakktur", "kayak"], ["snøscooter", "snow"], ["snøskuter alta", "snow"], ["snowmobile safari", "snow"], ["fjordcruise bergen", "bergen"], ["ribtur oslo", "rib"]] as const) {
      eq(has(q, id), true, `v1: «${q}» finds ${id}`);
    }
    eq(has("ribtur", "carib"), false, "v2: « rib» is the start of a word, not «Caribbean»");
    eq(searchWordVariants("alpakkatur"), ["alpakka"], "v3: «alpakkatur» is an alpaca");
    eq([searchWordVariants("natur"), searchWordVariants("kultur"), searchWordVariants("skulptur"), searchWordVariants("constructor")], [[], [], [], []], "v4: «natur» and «kultur» are no «-tur», and no word is an Object key");
    eq(store.discoverExperiences({ text_terms: ["hundekjøring"] } as any, 5).map((e) => e.id), ["husky"], "v5: the AI surfaces search the same words");
    eq(store.discoverExperiences({ text_terms: ["kajakk"] } as any, 5).map((e) => e.id), ["kayak", "padle"], "v6: «kayak» counts as the word itself (SEARCH_SYNONYMS), and the row we are surest of comes first, as before");
    eq(store.discoverExperiences({ text_terms: ["snøhotell"] } as any, 5).map((e) => e.id), ["snohotell", "igloo"], "v7: the word itself in the title comes before another word for it, also when we are less sure of the row");

    // ── Nothing is relaxed ──
    eq(web("hesteridning i Lofoten"), [], "r1: no riding in Lofoten is no hit, not everything in Lofoten");
    eq(web("zzqqx"), [], "r2: nonsense finds nothing");
    eq(web("museum Paris"), [], "r3: a place abroad finds nothing here");
    eq(web(""), [], "r4: no text");

    // ── A place no experience mentions ──
    const near = store.runOpplevagentSokTextSearch("Sandvika");
    eq([near.near?.name, near.nearestFirst, near.rows.map((r) => r.id)], ["Sandvika", true, ["museum", "rib", "carib", "padle"]], "n1: «Sandvika» is what is near it, nearest first");
    const kayakNear = store.runOpplevagentSokTextSearch("kajakk sandvika");
    eq([kayakNear.near?.name, kayakNear.nearestFirst ?? false, kayakNear.rows.map((r) => r.id)], ["Sandvika", false, ["padle"]], "n2: with an activity, only that activity near it");
    eq(web("hundekjøring Sandvika"), [], "n3: none near it is no hit");
    eq([interpretDiscoverQuery("bore strand").near, interpretDiscoverQuery("strand").terms], [undefined, ["strand"]], "n4: a word an experience has stays a search word, although it is also a place");
    eq(interpretDiscoverQuery("things to do on Gran Canaria").near, undefined, "n5: «Gran» in «Gran Canaria» is not the kommune Gran");
    const town = store.runOpplevagentSokTextSearch("ting å gjøre i Jessheim");
    eq([interpretDiscoverQuery("Jessheim").fylke, town.near?.name, town.nearestFirst, town.rows.length], ["Akershus", "Jessheim", true, 3], "n8: a town the gazetteer only knows the fylke of is what is near it, not zero hits");
    eq([web("kajakk Jessheim"), web("Elverum")], [[], []], "n9: and nothing near it is no hit");
    eq(web("utdrikningslag Oslo"), web("Oslo"), "n10: who comes along is no search word");
    eq(interpretDiscoverQuery("Sandvika", { kommune: "Oslo" }).near, undefined, "n6: a place given as a parameter wins");
    eq(interpretDiscoverQuery("Sandvika", {}, { publishedKommuner: null }).near, undefined, "n7: without the catalogue nothing is looked up");

    // ── Producers with a drink word ──
    const makers = (q: string) => store.runOpplevagentSokProducerSearch(q).map((r) => r.id);
    eq([makers("ølsmaking i Bergen"), makers("bryggerier bergen"), makers("brewery Bergen")], [["brygg", "ale"], ["brygg", "ale"], ["brygg", "ale"]], "p1: «ølsmaking» and «brewery» are the breweries there, by name");
    eq(makers("sideri i Hardanger"), ["eple"], "p2: a region is its kommuner");
    eq(makers("Epleblomsten"), ["eple"], "p3: a name finds the producer, as before");
    eq(makers("gårdssalg Bergen"), ["brygg", "ale"], "p4: «gårdssalg» is every kind");
    eq([makers("bryggeri Paris"), makers("kajakk Bergen")], [[], []], "p5: no drink word, no place here: no producers");

    // ── Odd input: an answer, and a quick one ──
    const started = Date.now();
    for (const q of ["%", "_", "'", "1' OR '1'='1", "\u0000", "a".repeat(5000), "strand ".repeat(400), "Sandvika ".repeat(300), "oslo') UNION SELECT 1--"]) {
      eq(Array.isArray(web(q)) && Array.isArray(makers(q)), true, `o1: ${JSON.stringify(q.slice(0, 24))} is answered`);
    }
    eq(Date.now() - started < 4000, true, "o2: and in short time");

    // ── The page and REST ──
    const app = express();
    app.use((req: any, _res, next) => { req.lang = "no"; next(); });
    app.use("/api/opplevelser", (require("../routes/opplevelser") as typeof import("../routes/opplevelser")).default);
    app.use("/", (require("../routes/experiences-seo") as typeof import("../routes/experiences-seo")).default);
    server = http.createServer(app);
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const get = async (p: string) => (await fetch(`http://127.0.0.1:${(server!.address() as any).port}${p}`, { headers: { host: "opplevagent.no" } })).text();
    const page = async (q: string) => (await get("/sok?" + q)).replace(/&nbsp;/g, " ");
    const sandvika = await page("q=Sandvika");
    eq([sandvika.includes("Viser opplevelser innenfor 50 km fra Sandvika."), /Sorter etter/.test(sandvika)], [true, false], "s1: the page says what it searched near, and offers no other order than the nearest first");
    eq(/Sorter etter/.test(await page("q=kajakk%20Sandvika")), true, "s2: with words the visitor can choose the order by distance");
    const beer = await page("q=" + encodeURIComponent("ølsmaking i Bergen"));
    eq([/>\s*2 treff/.test(beer), beer.includes("Åsane Ølkompani")], [true, true], "s3: the producers are counted as hits");
    const free = await page("gratis=1");
    eq([free.includes("Bymuseet"), free.includes("Kajakk på Tyrifjorden")], [true, false], "s4: the tag filter shows the free one");
    const chips = await page("q=oslo");
    eq([chips.includes("Gratis"), chips.includes("Under 300 kr"), chips.includes("Tilgjengelig (UU)")], [true, true, false], "s5: a filter no experience has is not offered");
    const rest = JSON.parse(await get("/api/opplevelser/discover?q=Sandvika"));
    eq([rest.count, rest.total, rest.query_interpretation?.near?.name, typeof rest.results[0]?.distance_km], [4, 4, "Sandvika", "number"], "s6: REST answers with what is near it, and how far");
    const none = JSON.parse(await get("/api/opplevelser/discover?q=Elverum"));
    eq([none.count, none.zero_hit_reason], [0, "place_no_match"], "s7: a place with nothing near it is an honest zero");
    const vadso = JSON.parse(await get("/api/opplevelser/discover?q=Vadsø"));
    eq([vadso.query_interpretation?.fylke, vadso.relaxed_filters], ["Finnmark", ["text_terms"]], "s7b: a place the gazetteer knows by its fylke is answered with the fylke, and says so, as before");

    // More than 60 before it in the list: the filter used to read the first 60 only.
    for (let i = 0; i < 70; i++) ins.run({ id: `a${i}`, title: `A ${String(i).padStart(2, "0")}`, title_no: null, description: null, category: "natur_friluft", fylke: "Agder", kommune: "Arendal", lat: null, lng: null, geo: null, indoor: null, price: 900, band: null, confidence: "high" });
    eq((await page("gratis=1")).includes("Bymuseet"), true, "s8: the tag filter reads every experience");
  } finally {
    if (server) await new Promise<void>((r) => { (server as any).closeAllConnections?.(); server!.close(() => r()); });
    restore();
    if (prevPath === undefined) delete process.env.EXPERIENCES_DB_PATH; else process.env.EXPERIENCES_DB_PATH = prevPath;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOpplevagentSokTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  }).catch((e) => { console.error(e); process.exit(1); });
}
