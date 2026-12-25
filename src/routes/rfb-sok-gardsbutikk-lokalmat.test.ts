/**
 * rfb-sok-gardsbutikk-lokalmat.test.ts — A2A dev-request
 * 2026-12-25-rfb-sok-gardsbutikk-og-lokalmat-med-sted: «gårdsbutikk Hamar»,
 * «lokalmat Bergen», «gårdsmat Trondheim» and «ost i Norge» give the producers
 * there, the same ones on every surface: MCP lokal_search, /sok (runSokSearch,
 * also the map and WebMCP), GET /api/marketplace/search and POST /a2a.
 *
 * Live 2026-12-24 (lokal_search) the words were read as a producer name:
 * «gårdsbutikk Hamar» gave one farm shop in Drøbak, «lokalmat Bergen» gave
 * «Stana Lokalmat» in Tyssedal, and «lokal mat i Hamar» gave only the few
 * producers with the tag «local».
 *
 * - A search of several words that asks for a farm shop or local food, and
 *   names no producer, is no name search (parseNaturalQuery).
 * - «gårdsbutikk», «gårdsutsalg» and «farm shop» are the keyword «farm-shop» by
 *   the rule on «Slik rangerer vi»: the producers with it, or marked with the
 *   sales channel, when there are any near the place, otherwise everyone, and
 *   the answer says so (discover() step 4b).
 * - «lokal mat», «lokalmat», «local food» filter on no «local» tag, and A2A
 *   reads them as a search (hasDiscoveryIntent).
 * - One word, or a producer's own name, reads as before, and so does a search
 *   with «gård», «ysteri» and the like, which «Slik rangerer vi» calls a
 *   search for a name.
 * - «i Norge», «in Norway» mean the whole country: no place to search around
 *   and no producer name (COUNTRY_WORDS). Live «ost i Norge» searched around a
 *   producer with «Norge» stored as its town, and «farm shops in Norway» gave
 *   the producers with «Norway» in their name.
 *
 * In-memory DB with the production schema (restored in finally), geocoder
 * offline, no network.
 *
 * Exported runRfbSokGardsbutikkLokalmatTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-gardsbutikk-lokalmat.test.ts
 */

import { EventEmitter } from "node:events";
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

// Three in every group that is searched near a place: with fewer, /sok and the API widen the radius.
const SEEDS: Seed[] = [
  // Hamar: three farm shops, three producers that are none
  seed(1, "Hedmark Svin", 60.7945, 11.068, "Hamar", ["meat"], ["Svinekoteletter"]),
  seed(2, "Mjøsepler", 60.82, 11.05, "Hamar", ["fruit"], ["Epler"]),
  seed(3, "Domkirkebakeren", 60.795, 11.07, "Hamar", ["bakery"], ["Rundstykker"]),
  seed(4, "Hedmark Honningkrukke", 60.79, 11.06, "Hamar", ["honey"], ["Lynghonning"]),
  seed(15, "Furuberget Grønt", 60.81, 11.04, "Hamar", ["vegetables"], ["Kålrot"]),
  seed(16, "Tjuvholmen Røykeri", 60.79, 11.07, "Hamar", ["fish"], ["Røkt ørret"]),
  // Bergen: no farm shop
  seed(5, "Fløyen Fisk", 60.3913, 5.3221, "Bergen", ["fish"], ["Torskefilet"]),
  seed(6, "Vestkant Ost", 60.39, 5.33, "Bergen", ["dairy"], ["Brunost"]),
  seed(17, "Sandviken Surdeig", 60.4, 5.32, "Bergen", ["bakery"], ["Surdeigsbrød"]),
  // The names that took over the searches, far from both
  seed(7, "Tomtermais — Gårdsbutikk", 59.66, 10.63, "Drøbak", ["vegetables"], ["Mais"]),
  seed(8, "Stana Lokalmat — Ullensvang", 60.12, 6.56, "Tyssedal", ["meat"], ["Fenalår"]),
  seed(9, "Løkken Gårdsmat", 63.12, 9.7, "Løkken Verk", ["meat"], ["Spekeskinke"]),
  seed(10, "Viker Gårdsutsalg — Vikersund", 59.97, 9.99, "Vikersund", ["eggs"], ["Egg"]),
  seed(11, "Gårdsutsalget", 58.15, 8.0, "Kristiansand", ["vegetables"], ["Poteter"]),
  seed(12, "Bærum Gårdsmat", 59.89, 10.52, "Bærum", ["vegetables"], ["Gulrot"]),
  // The country: one producer has it as its town, one in its name
  seed(13, "Bikuben Finse", 60.6, 7.5, "Norge", ["honey"], ["Fjellhonning"]),
  seed(14, "Seaweed from Norway — Værlandet", 61.3, 4.73, "Værlandet", ["fish"], ["Tare"]),
];
/** Marked with the sales channel «gårdsbutikk» (agent_salgskanal). */
const FARM_SHOPS = [1, 2, 7];
/** Tags on the producer. 15 is a farm shop by its tag only; in Hamar only 1 and 3 are tagged «local», and only 2 and 3 «fresh». */
const TAGS: Record<number, string[]> = { 1: ["local"], 3: ["local", "fresh"], 2: ["fresh"], 15: ["farm-shop"] };

const SURFACES = ["mcp", "sok", "api", "a2a"] as const;
type Surface = (typeof SURFACES)[number];
/** The names a surface gives (sorted), and whether it says that a keyword was dropped. */
interface Found { names: string[]; relaxed: boolean }

let ipSeq = 0;
/** One request through router.handle(); the JSON body of the answer. */
function call(router: any, method: "GET" | "POST", path: string, query: Record<string, string>, body?: unknown): Promise<any> {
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
  const { a2aConversationCap } = require("../services/a2a-traffic-classifier") as typeof import("../services/a2a-traffic-classifier");
  a2aConversationCap.reset();
  try {
    const mark = fixtures.db.prepare("INSERT INTO agent_salgskanal (agent_id, category_slug, source) VALUES (?, ?, 'auto')");
    for (const n of FARM_SHOPS) mark.run(id(n), "gardsbutikk");
    mark.run(id(3), "reko-ring"); // another sales channel is no farm shop
    const setTags = fixtures.db.prepare("UPDATE agents SET tags = ? WHERE id = ?");
    for (const [n, tags] of Object.entries(TAGS)) setTags.run(JSON.stringify(tags), id(Number(n)));
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    (marketplaceRegistry as any)._agentsCache = null;
    const { runSokSearch } = require("../services/rfb-sok-search") as typeof import("../services/rfb-sok-search");
    const { COUNTRY_WORDS, FARM_SHOP_TAG, FARM_SHOP_WORDS, LOCAL_FOOD_WORDS, localFoodIntent } = require("../services/search-intent/rfb-filler-words") as typeof import("../services/search-intent/rfb-filler-words");
    const { geocodingService } = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
    const apiRouter = (require("./marketplace") as any).default;
    const a2aRouter = (require("./a2a") as any).default;
    const parse = (q: string) => marketplaceRegistry.parseNaturalQuery(q);
    const tools = captureTools();
    const mcp = async (query: string) => textOf(await tools.get("lokal_search")!({ query, limit: 20 }));
    // lokal_search says that a keyword was dropped in its first line; read from a search whose keyword nobody has.
    const relaxedLine = (await mcp("billig fisk i Bergen")).split("\n")[0];
    const on: Record<Surface, (q: string) => Promise<Found>> = {
      mcp: async (q) => { const text = await mcp(q); return { names: namesIn(text).sort(), relaxed: text.includes(relaxedLine) }; },
      sok: async (q) => {
        const r = await runSokSearch({ q, coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false });
        return { names: r.results.map((x: any) => x.agent.name).sort(), relaxed: r.tagsDropped };
      },
      api: async (q) => {
        const r = await call(apiRouter, "GET", "/search", { q, limit: "20" });
        return { names: (r.results ?? []).map((x: any) => x.agent.name).sort(), relaxed: (r.relaxed_filters ?? []).includes("tags") };
      },
      a2a: async (q) => {
        const r = await call(a2aRouter, "POST", "/a2a", {}, { jsonrpc: "2.0", method: "message/send", id: "g", params: { message: { role: "user", parts: [{ kind: "text", text: q }] } } });
        const data = r?.result?.artifacts?.[0]?.parts?.[0]?.data;
        return { names: (data?.agents ?? []).map((x: any) => x.agent.name).sort(), relaxed: (data?.relaxed_filters ?? []).includes("tags") };
      },
    };
    const everywhere = async (q: string, names: string[], label: string, relaxed = false, surfaces: readonly Surface[] = SURFACES) => {
      for (const s of surfaces) same(await on[s](q), { names: [...names].sort(), relaxed }, `${label} [${s}]`);
    };
    same(relaxedLine.length > 20 && !/^\d/.test(relaxedLine), true, "0: lokal_search has a line for a dropped keyword");

    const ALL_HAMAR = ["Domkirkebakeren", "Furuberget Grønt", "Hedmark Honningkrukke", "Hedmark Svin", "Mjøsepler", "Tjuvholmen Røykeri"];
    const HAMAR_SHOPS = ["Furuberget Grønt", "Hedmark Svin", "Mjøsepler"];
    const ALL_SHOPS = [...HAMAR_SHOPS, "Tomtermais — Gårdsbutikk"];
    const BERGEN = ["Fløyen Fisk", "Sandviken Surdeig", "Vestkant Ost"];

    // 1. A farm shop near a place: the farm shops there, by the sales channel or the tag
    for (const q of ["gårdsbutikk Hamar", "gårdsbutikker i Hamar", "gardsbutikk i Hamar", "gårdsutsalg nær Hamar",
      "hvor finner jeg en gårdsbutikk i Hamar", "farm shops near Hamar"]) {
      await everywhere(q, HAMAR_SHOPS, `1: «${q}» gives the farm shops there`);
    }
    // … and everyone, said out loud, where there is none
    await everywhere("gårdsbutikk i Bergen", BERGEN, "1b: «gårdsbutikk i Bergen»: no farm shop there, so everyone there, and it says so", true);
    await everywhere("stort gårdsutsalg i Hamar", HAMAR_SHOPS, "1e: a word for the size is no product to look up");
    await everywhere("gårdsbutikker", ALL_SHOPS, "1f: «gårdsbutikker» alone gives the farm shops");
    same((await on.mcp("gårdsbutikk")).names, ["Tomtermais — Gårdsbutikk"], "1g: one word that stands in a producer name is read as before");
    // … together with another keyword or a category
    same((await on.mcp("fersk gårdsbutikk i Hamar")).names, ["Mjøsepler"], "1c: «fersk gårdsbutikk» asks for both");
    same((await on.mcp("gårdsbutikk med epler i Hamar")).names, ["Mjøsepler"], "1d: «gårdsbutikk med epler i Hamar»");

    // 2. Local food near a place: everyone there, not only the ones tagged «local»
    for (const q of ["lokalmat Hamar", "lokalmat fra Hamar", "gårdsmat i Hamar", "lokal mat i Hamar", "lokale produsenter i Hamar",
      "lokal produsent i Hamar", "local food in Hamar", "Where can I find local food in Hamar?"]) {
      await everywhere(q, ALL_HAMAR, `2: «${q}» gives everyone there`);
    }
    for (const q of ["mat i Hamar", "food in Hamar"]) await everywhere(q, ALL_HAMAR, `2a: «${q}» is a search too`);
    await everywhere("lokalmat Bergen", BERGEN, "2b: «lokalmat Bergen» gives the producers in Bergen");
    same(parse("lokal ost i Bergen").tags, ["local"], "2c: «lokal ost» keeps its keyword: only the words for the whole catalogue lose it");

    // 3. A word nobody has is said to be unknown
    for (const s of ["mcp", "sok", "a2a"] as const) same((await on[s]("gårdsbutikk xyzzy")).names, [], `3: «gårdsbutikk xyzzy» finds nobody [${s}]`);
    same((await mcp("gårdsbutikk xyzzy")).includes("xyzzy"), true, "3b: … and names the word");

    // 4. Producers are found by name as before, also with a question or their town around it
    for (const [q, name] of [["Viker Gårdsutsalg", "Viker Gårdsutsalg — Vikersund"], ["Stana Lokalmat", "Stana Lokalmat — Ullensvang"],
      ["Tomtermais gårdsbutikk", "Tomtermais — Gårdsbutikk"], ["Bærum Gårdsmat", "Bærum Gårdsmat"], ["Gårdsutsalget", "Gårdsutsalget"],
      ["Løkken Gårdsmat", "Løkken Gårdsmat"], ["hva har Gårdsutsalget", "Gårdsutsalget"], ["Gårdsutsalget Kristiansand", "Gårdsutsalget"],
      ["hva har Bærum Gårdsmat", "Bærum Gårdsmat"]]) {
      same((await on.mcp(q)).names, [name], `4: «${q}» finds the producer [mcp]`);
      same((await on.sok(q)).names, [name], `4: «${q}» finds the producer [sok]`);
    }
    await everywhere("Stana gårdsutsalg", ["Gårdsutsalget", "Stana Lokalmat — Ullensvang", "Viker Gårdsutsalg — Vikersund"],
      "4a: a word that stands in a producer name still makes a search for a name");
    await everywhere("gårdsutsalget i Hamar", HAMAR_SHOPS, "4b: «gårdsutsalget i Hamar» is no producer in Kristiansand");
    // «Slik rangerer vi»: a search with «gård», «ysteri» … is one for a name
    for (const q of ["gård med gårdsbutikk i Hamar", "gårdsbutikk med ysteri Hamar", "lokalmat marked Hamar"]) {
      same(!!(parse(q) as any)._nameQuery, true, `4c: «${q}» is still a search for a name`);
    }

    // 5. The country is the whole catalogue, not a place and not a name
    for (const w of COUNTRY_WORDS) {
      same(await geocodingService.geocode(w[0].toUpperCase() + w.slice(1)), null, `5: «${w}» has no position`);
      await everywhere(`ost i ${w}`, ["Vestkant Ost"], `5b: «ost i ${w}» searches the whole country`);
    }
    for (const q of ["farm shops in Norway", "gårdsbutikker i Norge", "beste gårdsbutikk i Norge"]) {
      await everywhere(q, ALL_SHOPS, `5c: «${q}» gives the farm shops`);
    }
    for (const q of ["honey Norway", "honning fra Norge"]) {
      await everywhere(q, ["Bikuben Finse", "Hedmark Honningkrukke"], `5d: «${q}» gives the honey producers`);
    }
    await everywhere("farm shops in Hamar, Norway", HAMAR_SHOPS, "5e: a place before the country still counts");
    same((await on.mcp("mat fra Norge")).names, (await on.mcp("mat")).names, "5f: «mat fra Norge» reads as «mat»");
    await everywhere("Seaweed from Norway", ["Seaweed from Norway — Værlandet"], "5g: a producer's whole name is found as before");
    const noCake = await mcp("kransekake i Norge");
    same([namesIn(noCake), noCake.includes("kransekake")], [[], true], "5h: a product nobody has gives nobody and names the word");

    // 6. The words themselves
    same([...FARM_SHOP_WORDS].every((w) => LOCAL_FOOD_WORDS.has(w)), true, "6: every farm-shop word is a local-food word");
    same([...LOCAL_FOOD_WORDS].filter((w) => w !== w.toLowerCase() || /\s/.test(w)), [], "6b: lower case, one word each");
    same(LOCAL_FOOD_WORDS.has("gårdssalg"), false, "6c: «gårdssalg» stays a drink word");
    for (const w of LOCAL_FOOD_WORDS) {
      const p = parse(`${w} i Hamar`);
      same([(p as any)._nameQuery, p._unknownTerms, p.tags], [undefined, undefined, FARM_SHOP_WORDS.has(w) ? [FARM_SHOP_TAG] : undefined], `6d: «${w} i Hamar» is no name and no product`);
    }
    for (const [q, localFood, farmShop, food] of [["ost", false, false, false], ["lokal ost", false, false, false], ["Lokal mat?", true, false, true],
      ["local farms", true, false, true], ["Farm shop, please", true, true, true], ["farmshops Hamar", true, true, true], ["Gårdsbutikk!", true, true, true],
      ["farming shoppen", false, false, false], ["Food?", false, false, true], ["hello", false, false, false]] as const) {
      same(localFoodIntent(q), { farmShop, localFood, food }, `6e: «${q}»`);
    }
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    console.log = print;
    a2aConversationCap.reset();
    fixtures.restore();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSokGardsbutikkLokalmatTests({ log: true }).then((r) => {
    for (const f of r.failures) console.error("✗ " + f);
    console.log(`rfb-sok-gardsbutikk-lokalmat: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
