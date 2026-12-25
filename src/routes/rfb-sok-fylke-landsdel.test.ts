/**
 * rfb-sok-fylke-landsdel.test.ts — A2A dev-request
 * 2026-12-25-rfb-fylke-fra-postregisteret-og-fylkessok, parts 2 and 3: a search
 * that names a fylke, a part of the country or a district gives the producers
 * there, the same ones on MCP lokal_search, /sok (runSokSearch, also the map
 * and WebMCP), GET /api/marketplace/search and POST /a2a.
 *
 * Measured 2026-12-25 on the catalogue: a fylke was a point and a radius, so
 * «Vestfold» gave 282 producers from other fylker, «Buskerud» was no place and
 * «Oppland» a village in Trøndelag; «gårdsbutikk Østlandet» gave nobody.
 *
 * In-memory DB with the production schema (restored in finally), geocoder
 * offline, no network.
 *
 * Exported runRfbSokFylkeLandsdelTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-fylke-landsdel.test.ts
 */

import { EventEmitter } from "node:events";
import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { captureTools, enterFixtures, namesIn, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function seed(n: number, name: string, lat: number | null, lng: number | null, city: string, category: string, product: string): Seed {
  return {
    id: `2b000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name, lat, lng, city, categories: [category],
    products: [{ name: product, category }], catalog: [{ name: product, priceNok: 50, category }],
  };
}

const SEEDS: Seed[] = [
  // Buskerud: 130 km apart, so no circle around one of them holds the other
  seed(1, "Fjellbikuben", 60.63, 8.56, "Gol", "honey", "Fjellhonning"),
  seed(2, "Elvebikuben", 59.74, 10.2, "Drammen", "honey", "Sommerhonning"),
  // … and Vestfold, 25 km from Drammen
  seed(3, "Kystbikuben", 59.49, 10.31, "Holmestrand", "honey", "Kysthonning"),
  seed(4, "Holmestrand Røykeri", 59.49, 10.3, "Holmestrand", "fish", "Røkt laks"),
  // Innlandet, once Oppland and Hedmark
  seed(5, "Totenbikuben", 60.66, 10.82, "Lena", "honey", "Åkerhonning"),
  seed(6, "Furubikuben", 60.88, 11.56, "Elverum", "honey", "Lynghonning"),
  seed(12, "Kapp Rotgrønnsaker", 60.71, 10.87, "Kapp", "vegetables", "Kålrot"),
  seed(13, "Balke Egg", 60.62, 10.78, "Lena", "eggs", "Egg"),
  // Nord-Norge
  seed(7, "Lyngenbikuben", 69.58, 20.22, "Lyngseidet", "honey", "Nordhonning"),
  seed(8, "Polar Røkt", 70.07, 29.75, "Vadsø", "fish", "Tørrfisk"),
  // A town no table knows: in no fylke
  seed(9, "Skjulte Bikuben", 59.6, 10.2, "Ukjentvik", "honey", "Hemmelig honning"),
  // Named after places
  seed(10, "Buskerud Bikompani", 58.97, 5.73, "Stavanger", "honey", "Jærhonning"),
  seed(11, "Hadeland Viltslakteri", 60.24, 10.38, "Jevnaker", "meat", "Hjortestek"),
  seed(14, "Honning i Nord", 69.65, 18.96, "Tromsø", "honey", "Ishonning"),
  // A word of names: one in Vestfold, one there without a position, one far away in a town no table knows
  seed(15, "Sandefjord Ysteri", 59.13, 10.22, "Sandefjord", "dairy", "Kvitost"),
  seed(16, "Tønsberg Ysteri", null, null, "Tønsberg", "dairy", "Blåmuggost"),
  seed(17, "Fjordblikk Ysteri", 61.67, 6.38, "Ukjentvik", "dairy", "Geitost"),
  // … and one with neither a position nor a town, and one in Agder with nearly its name
  seed(18, "Tjamsland Ysteri — Agder", null, null, "", "dairy", "Brunost"),
  seed(19, "Tjamsland Gård Ysteri", 58.15, 8.0, "Kristiansand", "dairy", "Gulost"),
  // … and one in Agder with the name of the one in Ukjentvik
  seed(20, "Skjulte Bikuben Agder", 58.15, 8.0, "Kristiansand", "vegetables", "Nepe"),
];

const SURFACES = ["mcp", "sok", "api", "a2a"] as const;
type Surface = (typeof SURFACES)[number];

let ipSeq = 0;
/** One request through router.handle(); the JSON body of the answer. */
export function call(router: any, method: "GET" | "POST", path: string, query: Record<string, string>, body?: unknown): Promise<any> {
  return new Promise((resolve) => {
    ipSeq++;
    const ip = `10.126.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`;
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "curl/8.5.0" };
    const req: any = {
      method, url: path, originalUrl: path, path, query, headers, body, ip, socket: { remoteAddress: ip },
      get: (name: string) => headers[name.toLowerCase()], header: (name: string) => headers[name.toLowerCase()],
    };
    const res: any = Object.assign(new EventEmitter(), { statusCode: 200, locals: {} });
    for (const m of ["setHeader", "header", "set", "vary", "type", "append"]) res[m] = () => res;
    res.getHeader = () => undefined;
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = res.send = (payload: unknown) => { resolve(payload); return res; };
    router.handle(req, res, (err?: unknown) => resolve({ error: String(err ?? "no route") }));
  });
}

export async function runRfbSokFylkeLandsdelTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  a2aConversationCap.reset();
  try {
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    (marketplaceRegistry as any)._agentsCache = null;
    const { runSokSearch } = require("../services/rfb-sok-search") as typeof import("../services/rfb-sok-search");
    const { searchAreaIn } = require("../services/rfb-search-area") as typeof import("../services/rfb-search-area");
    const { RFB_SEARCH_DISTRICTS } = require("../config/rfb-search-districts") as typeof import("../config/rfb-search-districts");
    const { FYLKE_BOUNDS, inBounds } = require("../services/fylke-bounds") as typeof import("../services/fylke-bounds");
    const { haversineDistanceKm } = require("../services/geo-distance") as typeof import("../services/geo-distance");
    const apiRouter = (require("./marketplace") as any).default;
    const a2aRouter = (require("./a2a") as any).default;
    const tools = captureTools();
    const api = (query: Record<string, string>) => call(apiRouter, "GET", "/search", query);
    const sok = (q: string) => runSokSearch({ q, coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false });
    const a2a = async (q: string): Promise<any> => {
      const r = await call(a2aRouter, "POST", "/a2a", {}, { jsonrpc: "2.0", method: "message/send", id: "g", params: { message: { role: "user", parts: [{ kind: "text", text: q }] } } });
      return r?.result?.artifacts?.[0]?.parts?.[0]?.data ?? {};
    };
    const on: Record<Surface, (q: string) => Promise<string[]>> = {
      mcp: async (q) => namesIn(textOf(await tools.get("lokal_search")!({ query: q, limit: 20 }))),
      sok: async (q) => (await sok(q)).results.map((x: any) => x.agent.name),
      api: async (q) => ((await api({ q, limit: "20" })).results ?? []).map((x: any) => x.agent.name),
      a2a: async (q) => ((await a2a(q)).agents ?? []).map((x: any) => x.agent.name),
    };
    const everywhere = async (q: string, names: string[], label: string) => {
      for (const s of SURFACES) same((await on[s](q)).sort(), [...names].sort(), `${label} [${s}]`);
    };

    // 1. A fylke: the producers in it, near or far from each other, and nobody else
    const BUSKERUD = ["Elvebikuben", "Fjellbikuben"];
    const YSTERI = ["Sandefjord Ysteri", "Tønsberg Ysteri"];
    const TOTEN = ["Balke Egg", "Kapp Rotgrønnsaker", "Totenbikuben"];
    for (const q of ["honning i Buskerud", "honey in Buskerud"]) await everywhere(q, BUSKERUD, `1: «${q}»`);
    await everywhere("honning Vestfold", ["Kystbikuben"], "1b: one hit is enough: the search is not widened past the fylke");
    await everywhere("lokalmat Vestfold", ["Holmestrand Røykeri", "Kystbikuben", ...YSTERI], "1c: local food in a fylke, also from a producer without a position");
    await everywhere("honning i Oppland", ["Furubikuben", "Totenbikuben"], "1d: an old fylke is today's, not the village Oppland");
    await everywhere("honning i Viken", BUSKERUD, "1e: Viken is Akershus, Buskerud and Østfold");
    await everywhere("honning i Buskerud og Vestfold", [...BUSKERUD, "Kystbikuben"], "1f: two fylker are read together");
    // 2. A part of the country
    await everywhere("honning i Nord-Norge", ["Honning i Nord", "Lyngenbikuben"], "2: Nord-Norge, not only the producer «Honning i Nord»");
    await everywhere("lokalmat Østlandet", [...BUSKERUD, ...TOTEN, "Furubikuben", "Hadeland Viltslakteri", "Holmestrand Røykeri", "Kystbikuben", ...YSTERI], "2b: Østlandet");
    await everywhere("fish in Northern Norway", ["Polar Røkt"], "2c: the English name");
    // 3. A district is a circle
    await everywhere("lokalmat Toten", TOTEN, "3: Toten");
    // 4. A town in the text is the closer answer
    same(["Drammen, Buskerud", "Bergen", "lokalmat", "honning i Oslo", ""].map((t) => searchAreaIn(t)), [null, null, null, null, null], "4: a town, Oslo and no place are no area");
    // 5. No producer there: all of Norway, said out loud
    const none = await api({ q: "tørrfisk i Agder", limit: "20" });
    same([(none.results ?? []).map((x: any) => x.agent.name)[0], none.relaxed_filters, none.geoFiltered], ["Polar Røkt", ["geo"], false], "5: a fylke without the goods is widened to all of Norway, and says so");
    // 6. No radius and no distance is told: the middle of a fylke is nobody's position
    const own = await api({ q: "honning i Buskerud", limit: "20" });
    same([own.geoFiltered, own.geoRadiusKm, own.parsed.maxDistanceKm, own.relaxed_filters, own.results.map((r: any) => r.agent.location?.distanceKm)],
      [true, undefined, undefined, undefined, [undefined, undefined]], "6: the API gives no radius and no distance");
    same((await sok("honning i Buskerud")).appliedRadiusKm, undefined, "6b: nor does /sok");
    const text = textOf(await tools.get("lokal_search")!({ query: "honning i Buskerud", limit: 20 }));
    same(/\d\s*km/.test(text), false, "6c: nor lokal_search");
    // 7. A producer's name is found also when the fylke in it is another
    same((await on.mcp("Buskerud Bikompani"))[0], "Buskerud Bikompani", "7: a name with a fylke in it");
    same((await on.sok("Hadeland Viltslakteri"))[0], "Hadeland Viltslakteri", "7b: a name with a district in it");
    // 7c. A word of names in a fylke: those there; none there is said as in 5
    await everywhere("ysteri Vestfold", YSTERI, "7c: a word of names in a fylke");
    const noDairy = await api({ q: "ysteri Finnmark", limit: "20" });
    same([(noDairy.results ?? []).map((x: any) => x.agent.name).sort(), noDairy.relaxed_filters, noDairy.geoFiltered], [["Fjordblikk Ysteri", "Sandefjord Ysteri", "Tjamsland Gård Ysteri", "Tjamsland Ysteri — Agder", "Tønsberg Ysteri"], ["geo"], false], "7d: none in the fylke: all of Norway, and says so");
    const elsewhere = await api({ q: "Fjordblikk Ysteri Finnmark", limit: "20" });
    same([elsewhere.results?.[0]?.agent.name, elsewhere.relaxed_filters], ["Fjordblikk Ysteri", ["geo"]], "7e: a name whose position is elsewhere is found, and said to be elsewhere");
    for (const q of ["Tjamsland Ysteri — Agder", "Tjamsland Ysteri Agder"]) await everywhere(q, ["Tjamsland Gård Ysteri", "Tjamsland Ysteri — Agder"], `7f: «${q}»: a producer we cannot place is found by its whole name`);
    await everywhere("ysteri Agder", ["Tjamsland Gård Ysteri"], "7g: … and not by one word of it");
    // 7h. lokal_search and A2A say it too, for a fylke and for a town
    for (const [q, word, place] of [["ysteri Finnmark", "ysteri", "Finnmark"], ["bikompani i Bergen", "bikompani Bergen", "Bergen"]]) {
      const says = `Ingen treff på «${word}» nær ${place} — viser navnetreff fra hele Norge.`;
      const mcp = textOf(await tools.get("lokal_search")!({ query: q, limit: 20 })), data = await a2a(q);
      same([mcp.includes(says), data.note?.startsWith(says), data.relaxed_filters], [true, true, ["geo"]], `7h: «${q}»`);
    }
    // 7h2. Not when the place is a word of the name asked for
    const byName = await a2a("Buskerud Bikompani");
    same([textOf(await tools.get("lokal_search")!({ query: "Buskerud Bikompani", limit: 20 })).includes("hele Norge"), byName.count, byName.note, byName.relaxed_filters], [false, 1, undefined, undefined], "7h2: «Buskerud Bikompani» is a name");
    const there = await a2a("ysteri Vestfold");
    same([textOf(await tools.get("lokal_search")!({ query: "ysteri Vestfold", limit: 20 })).includes("hele Norge"), there.note, there.relaxed_filters], [false, undefined, undefined], "7i: producers there: nothing is said");
    const far = textOf(await tools.get("lokal_search")!({ query: "bikompani", lat: 70.07, lng: 29.75, radius_km: 20, limit: 20 }));
    same([far.includes("nær din posisjon — viser navnetreff fra hele Norge"), far.includes("innenfor 20 km")], [true, false], "7j: with a position, the radius is not claimed");
    for (const s of SURFACES) same(await on[s]("honning i Nord-Trøndelag"), await on[s]("honning i Trøndelag"), `7k: Nord-Trøndelag does not name «Honning i Nord» [${s}]`);
    same((await on.api("honning i Nord-Jæren")).includes("Honning i Nord") && (await on.api("honning i Nord-Jæren")).length === 1, false, "7k2: nor does Nord-Jæren");
    await everywhere("Honning i Nord", ["Honning i Nord"], "7l: … which is still found by its name");
    await everywhere("Skjulte Bikuben Buskerud", ["Skjulte Bikuben"], "7l2: a producer on the map there, in a town no table knows, is there");
    const common = await api({ q: "ysteri Vestland", limit: "20" });
    same([common.results.length, common.relaxed_filters], [5, ["geo"]], "7l3: … and not by a common word alone: «Fjordblikk Ysteri» stands on the map there");
    const { placeGivenUp } = require("../services/rfb-search-reading") as typeof import("../services/rfb-search-reading");
    const found = (...names: string[]) => names.map((name) => ({ agent: { name } }));
    same([placeGivenUp({ geoRelaxed: true }, found("Finnes Gård"), "Finnes"), placeGivenUp({ geoRelaxed: true }, found("Finnes Gård", "Sørli Gård"), "Finnes"), placeGivenUp({}, found("Sørli Gård"), "Finnes")], [false, true, false], "7l4: the place is a word of every name, or it was a place");
    // 7m. The towns are read a few times per search, not once per producer
    const { getDb } = require("../database/init") as typeof import("../database/init");
    const db = getDb() as any, prepare = db.prepare;
    let reads = 0;
    db.prepare = function (sql: string) { if (sql.includes("SELECT id, city FROM agents")) reads++; return prepare.call(db, sql); };
    try { await on.sok("lokalmat Østlandet"); } finally { delete db.prepare; }
    same(reads <= 2, true, `7m: ${reads} reads of the towns`);
    // 8. limit=1 is no reason to widen
    const one = await api({ q: "honning i Drammen", limit: "1" });
    same([one.results.length, one.relaxed_filters, one.note], [1, undefined, undefined], "8: one hit asked for, one given, nothing widened");
    // 9. The tables: each district is found by its names, inside Norway, and no wider than it says
    const wrong = RFB_SEARCH_DISTRICTS.filter((d) => [d.name, ...(d.aliases ?? [])].some((n) => searchAreaIn(`honning i ${n}`)?.name !== d.name)
      || !Object.values(FYLKE_BOUNDS).some((b) => inBounds(b, d.lat, d.lng)) || d.radiusKm < 10 || d.radiusKm > 110);
    same(wrong.map((d) => d.name), [], "9: every district is read by its names");
    const nord = searchAreaIn("Nord-Norge")!;
    same([haversineDistanceKm(nord.lat, nord.lng, 70.07, 29.75) < nord.radiusKm, haversineDistanceKm(nord.lat, nord.lng, 65.47, 12.2) < nord.radiusKm], [true, true], "9b: the circle for a map holds all of it");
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
  runRfbSokFylkeLandsdelTests({ log: true }).then((r) => {
    console.log(`rfb-sok-fylke-landsdel: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log("  FAIL " + f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
