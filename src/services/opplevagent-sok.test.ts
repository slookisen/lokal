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
  { id: "husky", title: "Husky Adventure in Tamokdalen", title_no: "Hundekjøring i Tamokdalen", category: "vinter_sno", fylke: "Troms", kommune: "Tromsø", lat: 69.26, lng: 19.7, description: "Kjør ditt eget spann." },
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
    require.resolve("../routes/opplevelser"), require.resolve("../routes/experiences-a2a"), require.resolve("../routes/experiences-seo"),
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
    app.use(express.json());
    app.use((req: any, _res, next) => { req.lang = "no"; next(); });
    app.use("/api/opplevelser", (require("../routes/opplevelser") as typeof import("../routes/opplevelser")).default);
    app.use("/", (require("../routes/experiences-a2a") as typeof import("../routes/experiences-a2a")).default);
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

    // ── An activity with nothing near the place: the nearest one, for AI assistants ──
    const ask = async (q: string) => JSON.parse(await get("/api/opplevelser/discover?q=" + encodeURIComponent(q)));
    const far = await ask("hundekjøring Sandvika");
    eq([far.results.map((r: any) => r.id), far.total, far.relaxed_filters, far.note.startsWith(`Ingen treff innen 50 km fra Sandvika. Her er de nærmeste, den første ${Math.round(far.results[0].distance_km)} km unna.`)],
      [["husky"], 1, ["radius_km"], true], "t1: an activity with none near the place is the nearest one and how far it is, not what else is near");
    eq((await ask("hundekjøring på Jessheim")).query_interpretation?.fylke, "Akershus", "t1b: a place the gazetteer knows is never left for the rest of the country");
    const byTown = await ask("ribtur Jessheim");
    eq([byTown.results.map((r: any) => r.id), byTown.query_interpretation.near?.name, byTown.relaxed_filters], [["rib"], "Jessheim", undefined], "t2: an activity in a town the gazetteer knows by its fylke, and none in the fylke, is the one near the town");
    eq((await ask("Jessheim")).query_interpretation?.fylke, "Akershus", "t3: the town alone is its fylke, as before");
    const agent = async (text: string) => {
      const r = await fetch(`http://127.0.0.1:${(server!.address() as any).port}/a2a`, { method: "POST", headers: { host: "opplevagent.no", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", parts: [{ kind: "text", text }] } } }) });
      return ((await r.json()) as any).result;
    };
    const idsOf = (r: any) => r.artifacts[1].parts[0].data.experiences.map((e: any) => e.id);
    const [byPlace, byKind, farOff, none2] = [await agent("Sandvika"), await agent("kajakk Sandvika"), await agent("hundekjøring Sandvika"), await agent("zzqqx Sandvika")];
    eq([idsOf(byPlace), idsOf(byKind), idsOf(farOff), idsOf(none2)], [["museum", "rib", "carib", "padle"], ["padle"], ["husky"], []], "t4: an agent gets the same: near the place, that activity near it, the nearest one, and an honest zero");
    eq(/Fant 4 .*innen 50 km fra Sandvika/.test(byPlace.artifacts[0].parts[0].text), true, "t5: and is told so");

    // ── One word more, and it is still the activity ──
    const cheap = await ask("billig hundekjøring Sandvika"), cheapNear = await ask("billig kajakk Sandvika"), cheapTown = await ask("billig ribtur Jessheim");
    eq([cheap.results.map((r: any) => r.id), cheap.total, cheap.relaxed_filters, /den første \d+ km unna.*inneholder alle 2 søkeordene; disse inneholder 1 av dem/.test(cheap.note)],
      [["husky"], 1, ["radius_km", "text_terms"], true], "t6: a word nothing has does not turn dog sledding into something else");
    eq([cheapNear.results.map((r: any) => r.id), cheapNear.total, cheapNear.relaxed_filters], [["padle"], 1, ["text_terms"]], "t7: and the activity near the place comes first");
    eq([cheapTown.results.map((r: any) => r.id), cheapTown.query_interpretation.near?.name], [["rib"], "Jessheim"], "t8: also in a town the gazetteer knows by its fylke");
    ins.run({ id: "crab", title: "King crab safari", title_no: null, description: null, category: "natur_friluft", fylke: "Finnmark", kommune: "Sør-Varanger", lat: null, lng: null, geo: null, indoor: null, price: 1500, band: null, confidence: "high" });
    ins.run({ id: "angling", title: "A fishing trip by boat", title_no: null, description: null, category: "natur_friluft", fylke: "Finnmark", kommune: "Alta", lat: null, lng: null, geo: null, indoor: null, price: 1500, band: null, confidence: "high" });
    const named = await ask("king crab fishing");
    eq([named.results.map((r: any) => r.id), named.total], [["crab"], 1], "t9: a named thing beside an activity is not lost: «king crab fishing» is the king crab, with two of the words, not every fishing trip");
    eq(idsOf(await agent("billig hundekjøring Sandvika")), ["husky"], "t10: an agent gets the same");
    const [agentTown, agentKommune] = [await agent("ribtur Jessheim"), await agent("Hammerfest")];
    eq([idsOf(agentTown), idsOf(agentKommune), agentKommune.metadata.relaxed_filters], [["rib"], ["angling", "crab", "igloo", "snow", "snohotell"], ["kommune→fylke"]], "t11: an agent gets what is near a town, and the rest of the fylke of a kommune with nothing, as REST does");

    for (const place of ["Sandvika", "Jessheim"]) {
      const [rain, dry] = [await agent(`ting å gjøre i ${place} i regnvær`), await agent(`ting å gjøre i ${place}`)];
      eq([rain.metadata.filter.near?.name, idsOf(rain).includes("museum"), idsOf(rain).length < idsOf(dry).length, rain.metadata.filter.weather], [place, true, true, "rain"], `t12: an agent that asks for rainy weather near ${place} gets what is near and suits it, not everything near and not the whole country`);
    }

    const small = store.discoverExperiencesFylkeFirst({ kommune: "Røst" } as any);
    eq([small.relaxedKeys[0], small.results.length > 0 && small.results.every((r) => r.fylke === "Nordland")], [store.KOMMUNE_TO_FYLKE_STEP, true], "t13: every kommune is known by its fylke, also one with 500 inhabitants");
    const withPoint = { kommune: "Asker", lat: 59.83, lng: 10.43, radius_km: 50 } as any;
    eq(store.discoverExperiencesFylkeFirst(withPoint).results.map((r) => r.id), store.discoverExperiencesRelaxed(withPoint).results.map((r) => r.id), "t14: with a position, what is nearest is the answer, also outside the fylke");

    // ── An agent that names a place and an activity gets the activity there (it got everything in the place, and nothing said so) ──
    ins.run({ id: "sled", title: "Dog sledding by Alta", title_no: "Hundekjøring ved Alta", description: null, category: "natur_friluft", fylke: "Finnmark", kommune: "Alta", lat: null, lng: null, geo: null, indoor: null, price: 1500, band: null, confidence: "high" });
    ins.run({ id: "scooter", title: "Snøscootertur på vidda", title_no: null, description: null, category: "natur_friluft", fylke: "Finnmark", kommune: "Kautokeino", lat: null, lng: null, geo: null, indoor: null, price: 1500, band: null, confidence: "high" });
    const [sledding, inLand, scooter, sameAsRest] = [await agent("hundesledetur i Alta"), await agent("hundekjøring i Finnmark"), await agent("snøscooter"), await ask("hundesledetur i Alta")];
    eq([idsOf(sledding), sameAsRest.results.map((r: any) => r.id), sledding.metadata.filter, sledding.metadata.relaxed_filters], [["sled"], ["sled"], { kommune: "Alta", text_terms: ["hundesledetur"] }, undefined], "t15: «hundesledetur i Alta» is the dog sledding in Alta, for an agent as for REST");
    eq([idsOf(inLand), idsOf(scooter)], [["sled"], ["scooter", "snow"]], "t16: also in a fylke; and «snøscooter» is the snowmobile, not everything that suits snow");
    const notThere = await agent("rafting i Alta");
    eq([idsOf(notThere), notThere.metadata.relaxed_filters, /løsnet: fritekst/.test(notThere.artifacts[0].parts[0].text)], [["angling", "sled", "igloo", "snow"], ["text_terms"], true], "t17: an activity the place does not have: what the place has, and the answer says that the word is let go of");
    eq(idsOf(await agent("king crab fishing")), ["crab"], "t18: a word that no experience has beside an activity: the ones with most of the words, as REST does");
    eq([idsOf(await agent("zzqqx yyxxq")), idsOf(await agent("rafting i Paris"))], [[], []], "t19: nonsense and a place abroad are still nothing");
    // What only the older reader knows, from a part of a word, is kept beside the new reading.
    const asked = async (q: string) => { const r = await agent(q); return { ...r.metadata.filter, text: r.artifacts[0].parts[0].text as string, ids: idsOf(r) }; };
    for (const [q, want] of [
      ["hva kan vi gjøre i Altaområdet om vinteren", { season: "winter", kommune: "Alta" }], ["hundekjøring i Altaområdet", { kommune: "Alta", text_terms: ["hundekjøring"] }],
      ["what can we do in Alta when it rains", { kommune: "Alta", weather: "rain" }], ["vinteraktiviteter i Alta", { kommune: "Alta", season: "winter" }],
      ["inneaktiviteter i Alta", { kommune: "Alta", indoor_outdoor: "indoor" }], ["hva kan vi gjøre inne i Alta med barna", { kommune: "Alta", indoor_outdoor: "indoor" }],
      ["ute i naturen i Alta", { kommune: "Alta", indoor_outdoor: "outdoor" }], ["friluftsliv i Alta", { kommune: "Alta", indoor_outdoor: "outdoor" }],
      ["hundekjøring i Alta i fint vær", { kommune: "Alta", weather: "clear", text_terms: ["hundekjøring"] }],
      ["Alta uten bil, innen 50 km", { kommune: "Alta" }], ["snøscooter i Alta", { kommune: "Alta", text_terms: ["snøscooter"] }], ["aktiviteter i Alta sentrum", { kommune: "Alta" }],
    ] as const) {
      const { text: _text, ids, ...filter } = await asked(q);
      eq([filter, ids.length > 0], [want, true], `t20: «${q}»`);
    }
    for (const q of ["vinteropplevelser", "sommertur", "høstaktiviteter"]) {
      const r = await asked(q);
      eq([r.season !== undefined, r.text_terms, /nevner verken/.test(r.text)], [true, undefined, false], `t21: «${q}» is a season, and the answer does not say that none is named`);
    }
    eq([(await asked("hva kan vi gjøre når sola skinner")).kommune, (await asked("hol")).kommune, (await asked("aktiviteter hol")).kommune, (await asked("sola")).kommune], [undefined, "Hol", "Hol", "Sola"], "t21b: an everyday word is a place only when it is all that is asked");
    eq([(await asked("hundekjøring i Nydalen")).ids, (await asked("hundekjøring på Helgelandskysten")).ids], [[], []], "t22: a place nobody knows is not answered with the activity in the whole country");
    const [toAlta, toFjord, fromAbroad] = [await asked("vi reiser fra Oslo til Alta og vil på hundekjøring"), await asked("båttur fra Bergen til fjorden"), await asked("vi kommer fra Tyskland til Alta")];
    eq([toAlta.ids, toFjord.kommune, fromAbroad.kommune], [["sled"], "Bergen", "Alta"], "t23: «from X to Y» is about Y, when Y is a place");
    const [cosy, hut] = [await asked("hundekjøring og zzqqx i Alta"), await asked("zzqqx i Alta")];
    eq([cosy.ids, /Ingen av dem nevner «zzqqx»/.test(cosy.text), hut.ids.length > 1, /Ingen av dem nevner «zzqqx»/.test(hut.text)], [["sled"], true, true, true], "t24: a word that none of them has is named in the answer");
    const both = await agent("king crab i Varanger med mat"); // «mat» is a category, and no place
    eq([idsOf(both).includes("crab") || both.metadata.filter.category === undefined, idsOf(await agent("museum i Nydalen")), (await asked("hundekjøring i nærheten av Nydalen")).ids], [true, [], []], "t25: with a category word too, a place nobody knows is not answered with the category in the whole country");
    eq([(await asked("Hol museum")).kommune, (await asked("Hol hundekjøring")).kommune, (await asked("hol hundekjøring")).kommune, (await asked("vi hol på med hundekjøring")).kommune], ["Hol", "Hol", "Hol", undefined], "t26: an everyday place name before an activity is the place");
    const stay = await agent("hundekjøring med overnatting i Alta");
    eq([idsOf(stay), stay.metadata.relaxed_filters, /løsnet: kategori/.test(stay.artifacts[0].parts[0].text)], [["sled"], ["category"], true], "t27: the activity goes before the category, and the answer says so");
    eq((await asked("alt unntatt hundekjøring i Alta")).text_terms, undefined, "t28: what is declined is not what is looked for");
    eq((await agent("hundekjøring (C++) [a] i-b $1 ^.*? i Alta")).artifacts[0].parts[0].text.includes("Fant 1 "), true, "t29: signs in a message are only signs");
    eq([(await asked("hundekjøring i januar")).ids, (await asked("hundekjøring i helga")).ids], [["sled", "husky"], ["sled", "husky"]], "t30: a month and the weekend are no places nobody knows");
    const summerMuseum = await asked("museum i Nydalen om sommeren");
    eq([summerMuseum.category, summerMuseum.season, summerMuseum.ids.length === 0 || /Ingen av dem nevner «nydalen»/.test(summerMuseum.text)], ["kultur_historie", "summer", true], "t31: with a season too, the answer keeps the category and names the place nobody knows");
    // «tog i Rauma»: the search looks in the subcategory too, and Raumabanen has «tog» only there.
    db.prepare("UPDATE experiences SET subcategory = 'tog' WHERE id = 'snow'").run();
    const train = await asked("med tog i Alta"), bus = await asked("med buss i Alta");
    eq([train.ids, /Den første har flest av ordene/.test(train.text), /Ingen av dem nevner/.test(train.text)], [["snow", "angling", "sled", "igloo"], true, false], "t32: a word that stands only in the subcategory puts the row first, and is not said to be missing");
    eq([bus.ids, /Ingen av dem nevner «buss»/.test(bus.text)], [["angling", "sled", "igloo", "snow"], true], "t33: a word that none of them has is still named");
    db.prepare("UPDATE experiences SET subcategory = 'veterantog' WHERE id = 'snow'").run();
    eq(/Ingen av dem nevner/.test((await asked("med tog i Alta")).text), false, "t34: nor is the last part of a longer word there");
    const stayTrain = await asked("overnatting med veterantog");
    eq([stayTrain.category, stayTrain.ids.sort(), /Ingen av dem nevner «veterantog»/.test(stayTrain.text)], ["overnatting_opplevelse", ["igloo", "snohotell"], true], "t35: a subcategory elsewhere does not turn places to stay into something else");
    db.prepare("UPDATE experiences SET subcategory = NULL WHERE id = 'snow'").run();
    // The only one that says «science» is a museum, which the message says no to (D9-4).
    ins.run({ id: "science", title: "Science Centre", title_no: null, description: null, category: "kultur_historie", fylke: "Rogaland", kommune: "Klepp", lat: null, lng: null, geo: null, indoor: null, price: null, band: null, confidence: "high" });
    const stayScience = await asked("overnatting med science uten museum");
    eq([stayScience.category, stayScience.ids.sort()], ["overnatting_opplevelse", ["igloo", "snohotell"]], "t36: a word that only what is left out has does not turn places to stay into nothing");
    const withScience = await asked("overnatting med science");
    eq([withScience.category, withScience.ids], [undefined, ["science"]], "t37: … and without that no, the one that says it is the answer");
    db.prepare("DELETE FROM experiences WHERE id = 'science'").run();

    // ── A stored point that is another place with the same name ──
    ins.run({ id: "nusfjord", title: "Snorkling i Nusfjord", title_no: null, description: null, category: "natur_friluft", fylke: "Nordland", kommune: "Flakstad", lat: 60.4, lng: 12.4, geo: "kommune", indoor: null, price: null, band: null, confidence: "high" });
    const snorkel = await ask("snorkling Flisa"), atHome = await ask("snorkling Stokmarknes");
    eq([snorkel.results.map((r: any) => r.id), snorkel.results[0].distance_km > 800, snorkel.relaxed_filters], [["nusfjord"], true, ["radius_km"]], "f1: is not «54 km from Flisa»: the distance is from its own kommune");
    eq([atHome.results[0].distance_km < 150, Math.round(store.discoverExperiences({ lat: 68.1, lng: 13.35, text_terms: ["snorkling"] } as any)[0].loc_lat as number)], [true, 68], "f2: and it is found from there, at that point");
    eq(store.runOpplevagentSokTextSearch("snorkling Flisa").rows.length, 0, "f3: nor is it «within 50 km» on the page");
    eq(store.discoverExperiences({ lat: 68.1, lng: 13.35, radius_km: 60, text_terms: ["snorkling"] } as any).map((e) => e.id), ["nusfjord"], "f4: a radius around its kommune has it");
    eq(store.countDiscoverExperiences({ lat: 60.4, lng: 12.4, radius_km: 60, text_terms: ["snorkling"] } as any), 0, "f5: and the count agrees");

    for (const [id, title, kommune, fylke, lat, lng] of [["bo1", "Badeland i Bø", "Midt-Telemark", "Telemark", 59.41, 9.07], ["bo2", "Badeland for barn", "Bø", "Nordland", 59.41, 9.07]] as const) {
      ins.run({ id, title, title_no: null, description: null, category: "natur_friluft", fylke, kommune, lat, lng, geo: "kommune", indoor: null, price: null, band: null, confidence: "high" });
    }
    const pools = () => store.discoverExperiences({ lat: 59.41, lng: 9.07, radius_km: 50, text_terms: ["badeland"] } as any).map((e) => e.id).sort();
    const before = pools();
    prov.run({ id: "p-bo", navn: "Badelandet", fylke: "Telemark", kommune: "Midt-Telemark", type: null });
    db.prepare("UPDATE experience_providers SET brreg_active = 1 WHERE id = 'p-bo'").run();
    db.prepare("UPDATE experiences SET provider_id = 'p-bo' WHERE id IN ('bo1', 'bo2')").run();
    eq([before, pools()], [["bo1"], ["bo1", "bo2"]], "f6: a point where another experience of the same provider is at home is right: then the kommune is what is wrong");

    // ── Precise words give precise hits, also with æ, ø and å, and also when there are many others ──
    const add = (id: string, title: string, description: string | null = null, more: Record<string, unknown> = {}) =>
      ins.run({ id, title, title_no: null, description, category: "natur_friluft", fylke: "Agder", kommune: "Lillesand", lat: null, lng: null, geo: null, indoor: null, price: 900, band: null, confidence: "high", ...more });
    for (let i = 0; i < 70; i++) add(`b${i}`, `B ${String(i).padStart(2, "0")}`, "Tur med gass for barn, start fra en bar i Bergen");
    add("goose", "Z gård", "Lam og gås fra gården"); add("berry", "Z åker", "Selvplukk av bær"); add("eagle", "Ørnetur", "Se dem på nært hold");
    eq([web("gås"), web("bær"), web("ørn")], [["goose"], ["berry"], ["eagle"]], "b1: «gås» is no «gass», «bær» no «bar» and «ørn» no «barn»");
    const ai = (term: string) => store.discoverExperiences({ text_terms: [term] } as any, 100).map((e) => e.id);
    eq([ai("gås"), ai("bær")], [["goose"], ["berry"]], "b2: nor for AI assistants");
    eq(store.countDiscoverExperiences({ text_terms: ["gås"] } as any), 1, "b3: and the count agrees");
    add("last", "Zoologi", "Noe å gjøre i Agder");
    const many = web("noe å gjøre i Agder");
    eq([many.length, many.includes("last")], [60, true], "b4: a hit with the visitor's own words is never cut away for the sake of the others");

    for (let i = 0; i < 5; i++) add(`salmon${i}`, `Laksefiske ${i}`);
    add("fishing", "A fishing trip"); add("summit", "Topptur"); add("walk", "Vandring i byen"); add("wire", "A zip line"); add("gondola", "Cable car to the top");
    add("dagfinn", "Norsk Folkemuseum"); add("dagfinn2", "Norsk Folkemuseum om vinteren"); add("dagfinn3", "Norsk Folkemuseum for barn"); add("bygde", "Hardanger museum", null, { title_no: "Hardanger, et norsk folkemuseum" });
    eq(web("laksefiske"), ["salmon0", "salmon1", "salmon2", "salmon3", "salmon4"], "b5: with enough hits for the word itself, no other words are looked for");
    eq([has("laksefisking", "fishing"), has("topptur", "walk"), has("isklatring", "climb")], [false, false, false], "b6: a precise word is never made wider: salmon, summits, ice climbing");
    eq([web("taubane"), web("zipline")], [["gondola"], ["wire"]], "b7: a cable car is no zipline");
    eq(web("Norsk Folkemuseum"), ["dagfinn", "dagfinn3", "dagfinn2"], "b8: a name is searched as it is written");
    add("trib", "Zz kveld på tribunen", "Galleributikken er åpen"); add("natur", "Zz natur"); add("natursafari", "Zz natursafari"); add("fjordsafari", "Zz fjordsafari"); add("gard", "Zz gardsbesøk");
    eq([ai("rib").includes("trib"), has("RIB-tur", "trib"), has("RIB-tur", "rib")], [false, false, true], "b10: «rib» is the start of a word, not «tribunen» or «galleributikken»");
    eq([web("natursafari"), web("fjordsafari")], [["natursafari"], ["bergen", "fjordsafari"]], "b11: the first part of a word is not looked for when an experience has the word");
    eq([web("gårdsbesøk"), ai("gårdsbesøk")], [["gard"], ["gard"]], "b12: «gårds-» and «gards-» are the same");
    eq(web("vintertur"), [], "b9: «vintertur» is not everything in winter");

    // ── A word or a surname is no place ──
    eq([interpretDiscoverQuery("Kari Moen").near, interpretDiscoverQuery("knapper til kofte").near, interpretDiscoverQuery("bones").near], [undefined, undefined, undefined], "k1: a surname, a word in a sentence, a word spelled like a place without its ø");
    eq([interpretDiscoverQuery("kajakk sandvika").near?.name, interpretDiscoverQuery("zzqqx i Høvik").near?.name], ["Sandvika", "Høvik"], "k2: a town in small letters, and a name after a preposition, are places");
    eq(store.runOpplevagentSokTextSearch("Sandvika", { near: false }).near, undefined, "k3: the place given on the page wins");

    // ── What the page counts ──
    const paid = await page("q=oslo&gratis=1");
    eq([/>\s*1 treff/.test(paid), paid.includes("Bymuseet")], [true, true], "c1: with a tag filter, only experiences with the tag are counted");
    eq(/Ingen treff/.test(beer), false, "c2: producers alone are an answer, not «Ingen treff»");
    add("free", "Zz gratis tur", null, { kommune: "Arendal", price: null, band: "gratis" });
    eq((await page("q=Arendal&gratis=1")).includes("Zz gratis tur"), true, "c3: a tag filter reads every hit of the text");

    // ── A text of place names only ──
    const names = "Sandvika Høvik Jessheim Moss Hamar Gol Voss Lom Stryn Molde Narvik Alta ".repeat(27);
    const from = Date.now();
    for (let i = 0; i < 5; i++) web(names);
    eq(Date.now() - from < 1500, true, "o3: is answered as quickly as any other");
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
