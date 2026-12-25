/**
 * rfb-sok-navn-og-vare.test.ts — A2A dev-request
 * 2026-12-25-rfb-sok-navn-ved-siden-av-vare: «brakstad kjøtt» gives H. Brakstad
 * Eftf. first and the other butchers after, the same on every surface: MCP
 * lokal_search, /sok, GET /api/marketplace/search and POST /a2a.
 *
 * In-memory DB with the production schema (restored in finally), geocoder
 * offline, no network.
 *
 * Exported runRfbSokNavnOgVareTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-navn-og-vare.test.ts
 */

import { EventEmitter } from "node:events";
import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { captureTools, enterFixtures, namesIn, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const BERGEN = [60.393, 5.324, "Bergen"] as const, HAMAR = [60.7945, 11.068, "Hamar"] as const;

let n = 0;
function seed(name: string, [lat, lng, city]: readonly [number, number, string], category: string, ...products: string[]): Seed {
  return {
    id: `2e000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, name, lat, lng, city, categories: [category],
    products: products.map((name) => ({ name, category })), catalog: products.map((name) => ({ name, priceNok: 50, category })),
  };
}

const SEEDS: Seed[] = [
  // It sells a product with the name of the other one in it
  seed("Bergslammet", BERGEN, "meat", "Lammelår", "H. Brakstad Kjøttforedling"),
  seed("Fanaviltet", BERGEN, "meat", "Hjortestek"),
  seed("Askøysvinet", BERGEN, "meat", "Koteletter"),
  seed("Hamarstorfeet", HAMAR, "meat", "Entrecote"),
  seed("H. Brakstad Eftf — Godvik", BERGEN, "meat", "Pinnekjøtt"),
  // Named, but in another category
  seed("Ullgris Setesdal", [58.83, 7.8, "Bygland"], "market", "Henting"),
  // The start of its name is the whole search, and a place far from it
  seed("Hole Kjøtt AS", [62.47, 6.15, "Ålesund"], "meat", "Ribbe"),
  ...["Ringeriksviltet", "Norderhovlammet", "Steinsfjordkua"].map((name) => seed(name, [60.1, 10.25, "Røyse"], "meat", "Elgstek")),
  // Goods the search knows as products
  seed("Munkeby Kloster", [63.75, 11.45, "Levanger"], "dairy", "Klosterost"),
  ...["Fjellosten", "Dalosten", "Setersmaken"].map((name) => seed(name, HAMAR, "dairy", "Brunost")),
  // An ordinary word in a name, and a name of two letters
  seed("Den Glade Høna", HAMAR, "eggs", "Egg"),
  seed("Hønsehuset", HAMAR, "eggs", "Egg fra glade høner"),
  seed("Ek Hage", HAMAR, "fruit", "Eplegele"),
  seed("Ege Hage", HAMAR, "fruit", "Plommer"),
  // A part of a town, in the place of one name and in another name
  seed("Rayan Mat — Tøyen", [59.91, 10.77, "Oslo"], "vegetables", "Tomat"),
  seed("Mevlana Tøyen", [59.91, 10.77, "Oslo"], "vegetables", "Agurk"),
  // In more names than three
  ...["Nord", "Sør", "Øst", "Vest"].map((w) => seed(`Solbakken ${w}`, HAMAR, "eggs", "Egg")),
  // A word that is a product too
  seed("Delikatesse Hansen", HAMAR, "bakery", "Kringle"),
  seed("Sjømathjørnet", BERGEN, "fish", "Delikatesse av sei"),
  seed("Fjordsilda", BERGEN, "fish", "Sild"),
];

const SURFACES = ["mcp", "sok", "api", "a2a"] as const;
type Surface = (typeof SURFACES)[number];

let ipSeq = 0;
/** One request through router.handle(); the JSON body of the answer. */
function call(router: any, method: "GET" | "POST", path: string, query: Record<string, string>, body?: unknown): Promise<any> {
  return new Promise((resolve) => {
    ipSeq++;
    const ip = `10.129.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`;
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

export async function runRfbSokNavnOgVareTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  let geocode: any = null;
  try {
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    (marketplaceRegistry as any)._agentsCache = null;
    const { runSokSearch } = require("../services/rfb-sok-search") as typeof import("../services/rfb-sok-search");
    const apiRouter = (require("./marketplace") as any).default;
    const a2aRouter = (require("./a2a") as any).default;
    const tools = captureTools();
    const on: Record<Surface, (q: string) => Promise<string[]>> = {
      mcp: async (q) => namesIn(textOf(await tools.get("lokal_search")!({ query: q, limit: 20 }))),
      sok: async (q) => (await runSokSearch({ q, coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false })).results.map((x: any) => x.agent.name),
      api: async (q) => ((await call(apiRouter, "GET", "/search", { q, limit: "20" })).results ?? []).map((x: any) => x.agent.name),
      a2a: async (q) => {
        const r = await call(a2aRouter, "POST", "/a2a", {}, { jsonrpc: "2.0", method: "message/send", id: "g", params: { message: { role: "user", parts: [{ kind: "text", text: q }] } } });
        return (r?.result?.artifacts?.[0]?.parts?.[0]?.data?.agents ?? []).map((x: any) => x.agent.name);
      },
    };
    // Kartverket's answer for the words that are also a place: a farm in Namsos, a kommune, and a fylke
    const { geocodingService } = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
    const PLACES: [RegExp, any][] = [
      [/brakstad/i, { lat: 64.67, lng: 11.2, radiusKm: 15, name: "Brakstad", source: "kartverket" }],
      [/hole/i, { lat: 60.08, lng: 10.27, radiusKm: 20, name: "Hole", source: "kartverket" }],
      [/bergen/i, { lat: 60.393, lng: 5.324, radiusKm: 25, name: "Bergen", source: "kartverket" }],
      [/hamar/i, { lat: 60.7945, lng: 11.068, radiusKm: 25, name: "Hamar", source: "kartverket" }],
      [/vestland/i, { lat: 60.9, lng: 6.0, radiusKm: 120, name: "Vestland", source: "kartverket", fylker: ["Vestland"] }],
    ];
    geocode = geocodingService;
    (geocodingService as any).extractAndGeocode = async (text: string) => PLACES.find(([re]) => re.test(text))?.[1] ?? null;

    const BRAKSTAD = "H. Brakstad Eftf — Godvik";
    const BERGEN_MEAT = ["Askøysvinet", "Bergslammet", "Fanaviltet", BRAKSTAD];
    // 1. The producer the other word names comes first, and the other butchers stay
    for (const s of SURFACES) {
      const got = await on[s]("brakstad kjøtt");
      same([got[0], [...got].sort()], [BRAKSTAD, [...BERGEN_MEAT, "Hamarstorfeet", "Hole Kjøtt AS", "Ringeriksviltet", "Norderhovlammet", "Steinsfjordkua"].sort()], `1: «brakstad kjøtt», with no place Brakstad [${s}]`);
      for (const q of ["brakstad kjøtt Bergen", "kjøtt fra Brakstad i Vestland"]) {
        const there = await on[s](q);
        same([there[0], [...there].sort()], [BRAKSTAD, [...BERGEN_MEAT].sort()], `1b: with its place, «${q}» [${s}]`);
      }
      same((await on[s]("kjøtt brakstad åpningstider"))[0], BRAKSTAD, `1c: the words the other way round [${s}]`);
      same([(await on[s]("brakstad pinnekjøtt"))[0], (await on[s]("munkeby ost"))[0]], [BRAKSTAD, "Munkeby Kloster"], `1d: beside a product the search knows [${s}]`);
      // 2. A name that starts with the whole search, also when its first word is a place elsewhere
      same((await on[s]("hole kjøtt")).sort(), ["Hole Kjøtt AS", "Norderhovlammet", "Ringeriksviltet", "Steinsfjordkua"], `2: «hole kjøtt»: the producer, and those in Hole [${s}]`);
      same((await on[s]("hole kjøtt"))[0], "Hole Kjøtt AS", `2b: … the producer first [${s}]`);
    }
    // 3. A place still counts, and so does the category
    same((await on.mcp("brakstad kjøtt Hamar")).includes(BRAKSTAD), false, "3: not in a town it is not in");
    same((await on.mcp("ullgris kjøtt")).includes("Ullgris Setesdal"), false, "3b: not among butchers when it is none");
    // 4. No name
    const named = (q: string) => ((marketplaceRegistry.parseNaturalQuery(q) as any)._named?.words ?? null);
    same([named("brakstad kjøtt"), named("ege frukt"), named("ek frukt")], [["brakstad"], ["ege"], null], "4: a name has three letters");
    same(["solbakken egg", "egg fra glade høner", "fisk og delikatesse", "xyzzy kjøtt", "fersk kjøtt", "kjøtt Bergen", "kjøtt og egg", "kjøtt", "grønnsaker Tøyen"].filter((q) => named(q)), [], "4b: in four names, an ordinary word, a product, nothing, a tag, a place, goods, a place in the names");
    same((await on.mcp("fisk og delikatesse"))[0], "Sjømathjørnet", "4c: a word that is a product");
    // 5. The place is looked up without the name, and only without it
    const { placeTextOf } = require("../services/rfb-search-reading") as typeof import("../services/rfb-search-reading");
    same(["Brakstad kjøtt, Bergen", "hole kjøtt", "kjøtt Bergen"].map((q) => placeTextOf(marketplaceRegistry.parseNaturalQuery(q), q)), ["kjøtt, Bergen", "hole kjøtt", "kjøtt Bergen"], "5: the text the geocoder reads");
    // 6. Nobody the site does not show
    fixtures.db.prepare("UPDATE agents SET is_vetted = 0 WHERE name IN (?, 'Hole Kjøtt AS')").run(BRAKSTAD);
    (marketplaceRegistry as any)._agentsCache = null;
    for (const s of SURFACES) same([(await on[s]("brakstad kjøtt")).includes(BRAKSTAD), await on[s]("hole kjøtt")].flat().includes("Hole Kjøtt AS"), false, `6: not vetted, not shown [${s}]`);
  } catch (err) {
    failed++;
    failures.push("unexpected error: " + String((err as Error)?.stack ?? err));
  } finally {
    console.log = print;
    if (geocode) delete geocode.extractAndGeocode; // the class's own again
    a2aConversationCap.reset();
    fixtures.restore();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSokNavnOgVareTests({ log: true }).then((r) => {
    console.log(`rfb-sok-navn-og-vare: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log("  FAIL " + f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
