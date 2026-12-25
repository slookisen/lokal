/**
 * rfb-sok-butikkord.test.ts — A2A dev-request
 * 2026-12-25-rfb-sok-butikkord-og-sammenskrevne-navn: «fiskebutikk Hamar»
 * gives who sells fish in Hamar, and «ttmeat» gives «TT Meat», the same on
 * every surface: MCP lokal_search, /sok (runSokSearch, also the map and
 * WebMCP), GET /api/marketplace/search and POST /a2a.
 *
 * - SHOP_WORDS: a word for a shop is read as its goods, when the search has
 *   more words and names no producer (marketplace-registry.ts shopWordsAsGoods).
 * - nameWrittenOtherwise(): a producer's name with the words written together
 *   or apart, without hyphen or accent.
 *
 * In-memory DB with the production schema (restored in finally), geocoder
 * offline, no network.
 *
 * Exported runRfbSokButikkordTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-butikkord.test.ts
 */

import { EventEmitter } from "node:events";
import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { captureTools, enterFixtures, namesIn, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const HAMAR = [60.7945, 11.068, "Hamar"] as const, LARVIK = [59.053, 10.035, "Larvik"] as const;
const BERGEN = [60.393, 5.324, "Bergen"] as const, TRONDHEIM = [63.43, 10.395, "Trondheim"] as const;

let n = 0;
function seed(name: string, [lat, lng, city]: readonly [number, number, string], category: string, product: string): Seed {
  return {
    id: `2d000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, name, lat, lng, city, categories: [category],
    products: [{ name: product, category }], catalog: [{ name: product, priceNok: 50, category }],
  };
}

// Three in every group that is searched near a place: with fewer, /sok and the API widen the radius.
const SEEDS: Seed[] = [
  seed("Mjøsrøye", HAMAR, "fish", "Fersk røye"),
  seed("Åkersvika", HAMAR, "fish", "Gjeddekaker"),
  seed("Stangelandet", HAMAR, "fish", "Røkt sik"),
  seed("Hedmark Svin", HAMAR, "meat", "Koteletter"),
  seed("Ridabuviltet", HAMAR, "meat", "Hjortestek"),
  seed("Ottestadlammet", HAMAR, "meat", "Lammelår"),
  // With a word for a shop in the name
  seed("Fiskebutikken Nevlunghavn Brygge", LARVIK, "fish", "Fiskekaker"),
  seed("Voss Gardsslakteri", [60.63, 6.42, "Voss"], "meat", "Pølse"),
  seed("Trondheim Slaktehus", TRONDHEIM, "meat", "Biff"),
  seed("Bymarka Vilt", TRONDHEIM, "meat", "Elgkarbonader"),
  // Written in one word or in two
  seed("TT Meat", [59.91, 10.75, "Oslo"], "meat", "Entrecote"),
  seed("Sveahjort", LARVIK, "meat", "Hjortefilet"),
  seed("Brygge Bakeren — Hommersåk", [58.93, 5.85, "Hommersåk"], "bakery", "Kringle"),
  seed("REKO-ringen Bergen", BERGEN, "market", "Henting"),
  seed("Toten Kjøtt AS", [60.72, 10.61, "Bøverbru"], "meat", "Medister"),
  seed("Aron Mat — Kvaløysletta", [69.69, 18.87, "Kvaløysletta"], "meat", "Karbonader"),
  seed("Likanés Honning", BERGEN, "honey", "Lynghonning"),
  // A shop in a place of two letters, among others with meat there
  seed("Bø Gårdsslakteri", [59.41, 9.06, "Bø i Telemark"], "meat", "Lammelår"),
  seed("Lifjellhjort", [59.42, 9.05, "Bø i Telemark"], "meat", "Hjortestek"),
  // A shop whose name does not say the town, beside a producer whose name does; and two in a big place
  seed("Jens Eide Slakteri", [58.25, 8.38, "Lillesand"], "meat", "Spekeskinke"),
  seed("Gorines — Lillesand", [58.25, 8.38, "Lillesand"], "bakery", "Skolebrød"),
  seed("Slakter Frivold", [58.15, 8.0, "Kristiansand"], "meat", "Medisterkaker"),
  seed("Spikkeland Viltslakteri", [58.15, 8.0, "Kristiansand"], "meat", "Elgpølse"),
  // A shop word few names have, with the place only in the town; and one that only ends a name
  seed("Erdahl Kjøttforretning AS", [65.84, 13.19, "Mosjøen"], "meat", "Lammerull"),
  seed("Øyfjellvilt", [65.84, 13.19, "Mosjøen"], "meat", "Elggryte"),
  seed("Fjordslaktehuset AS", LARVIK, "meat", "Pinnekjøtt"),
  // A place and a product in one word, among others with that product there
  seed("Hamarhonning", HAMAR, "honey", "Sommerhonning"),
  seed("Vikingskipet Bigård", HAMAR, "honey", "Kløverhonning"),
  seed("Domkirkeodden", HAMAR, "honey", "Skogshonning"),
  seed("Ostebutikken Deli", [59.91, 10.75, "Oslo"], "dairy", "Brunost"),
  seed("Vålerenga Meieri", [59.91, 10.75, "Oslo"], "dairy", "Kremost"),
  seed("Paaske Gård", [59.83, 10.43, "Asker"], "vegetables", "Gulrot"),
];

const SURFACES = ["mcp", "sok", "api", "a2a"] as const;
type Surface = (typeof SURFACES)[number];

let ipSeq = 0;
/** One request through router.handle(); the JSON body of the answer. */
function call(router: any, method: "GET" | "POST", path: string, query: Record<string, string>, body?: unknown): Promise<any> {
  return new Promise((resolve) => {
    ipSeq++;
    const ip = `10.128.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`;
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

export async function runRfbSokButikkordTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
    const { marketplaceRegistry, nameWrittenOtherwise, PRODUCT_CATEGORY_KEYWORDS } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    (marketplaceRegistry as any)._agentsCache = null;
    const { SHOP_WORDS } = require("../services/search-intent/rfb-filler-words") as typeof import("../services/search-intent/rfb-filler-words");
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
    const everywhere = async (q: string, names: string[], label: string) => {
      for (const s of SURFACES) same((await on[s](q)).sort(), [...names].sort(), `${label} [${s}]`);
    };

    // 1. A shop for one kind of goods, near a place: who sells them there
    const FISH = ["Mjøsrøye", "Stangelandet", "Åkersvika"], MEAT = ["Hedmark Svin", "Ottestadlammet", "Ridabuviltet"];
    await everywhere("fiskebutikk Hamar", FISH, "1: «fiskebutikk Hamar»");
    await everywhere("slakter i Hamar", MEAT, "1b: «slakter i Hamar»");
    for (const q of ["Hamar fiskebutikk", "fiskehandleren på Hamar", "fiskebutikk Hamar åpningstider", "fiskebutikk Hamar åpent lørdag", "fishmonger Hamar"]) same((await on.mcp(q)).sort(), FISH, `1c: «${q}»`);
    for (const q of ["Hamar slakteri", "kjøttbutikk Hamar", "butcher near Hamar"]) same((await on.mcp(q)).sort(), MEAT, `1d: «${q}»`);
    // 2. A producer's name goes first
    await everywhere("Fiskebutikken Nevlunghavn", ["Fiskebutikken Nevlunghavn Brygge"], "2: the start of a name");
    same([(await on.sok("Trondheim Slaktehus"))[0], (await on.sok("Voss Gardsslakteri"))[0]], ["Trondheim Slaktehus", "Voss Gardsslakteri"], "2b: names with a place and a shop");
    same(await on.sok("Bymarka slakteri"), ["Bymarka Vilt"], "2c: a word of a name beside the shop word: a search for that name");
    same(await on.sok("fiskebutikk"), ["Fiskebutikken Nevlunghavn Brygge"], "2d: one word is read as before");
    for (const [q, name] of [["slakteri Voss", "Voss Gardsslakteri"], ["Voss slakteri", "Voss Gardsslakteri"], ["slaktehus Trondheim", "Trondheim Slaktehus"]]) await everywhere(q, [name], `2e: the words apart in a name: «${q}»`);
    await everywhere("ostebutikken Oslo", ["Ostebutikken Deli"], "2f: the shop word in the name, the place in the producer's town");
    // 2g. … also with a word about the shop, or the country; 2h. … and a place of two letters, as a whole word of the name
    for (const q of ["slakteri Voss pris", "slakteri Voss, Norge", "Voss slakteri telefon"]) same(await on.sok(q), ["Voss Gardsslakteri"], `2g: «${q}»`);
    same([await on.sok("Bø slakteri"), await on.sok("slakter i Bø")], [["Bø Gårdsslakteri"], ["Bø Gårdsslakteri"]], "2h: «Bø»");
    const os = marketplaceRegistry.parseNaturalQuery("slakteri Os") as any;
    same([os.categories, os._nameQuery], [["meat"], undefined], "2h2: «Os» is not «Voss»: a search for meat there, not for a name");
    // 2i. The shop word in the name and the place only in the town: a name search that cannot find the shop is a search for its goods there
    for (const s of SURFACES) {
      const there = await on[s]("slakteri Lillesand");
      same([there[0], there.includes("Gorines — Lillesand")], ["Jens Eide Slakteri", false], `2i: «slakteri Lillesand» [${s}]`);
    }
    await everywhere("ostebutikk Oslo", ["Ostebutikken Deli", "Vålerenga Meieri"], "2i2: «ostebutikk» is only the start of a word in a name");
    same((await on.sok("slakteri Kristiansand"))[0], "Spikkeland Viltslakteri", "2i3: a big place is left out of the name search, which finds the shop near it");
    same(await on.sok("kjøttforretning Mosjøen"), ["Erdahl Kjøttforretning AS"], "2i4: the name search finds the shop by a word few names have");
    same((await on.sok("slaktehuset Larvik")).filter((n) => /slaktehuset|Svea/.test(n)).sort(), ["Fjordslaktehuset AS", "Sveahjort"], "2i5: a shop word that only ends a name makes no name search");
    // 3. The name, with the words together or apart
    const written: Record<string, string> = {
      "ttmeat": "TT Meat", "svea hjort": "Sveahjort", "bryggebakeren": "Brygge Bakeren — Hommersåk", "bryggebakeren hommersåk": "Brygge Bakeren — Hommersåk",
      "rekoringen bergen": "REKO-ringen Bergen", "reko ringen bergen": "REKO-ringen Bergen", "totenkjøtt": "Toten Kjøtt AS", "aronmat": "Aron Mat — Kvaløysletta",
      "likanes honning": "Likanés Honning", "rekoringen i bergen": "REKO-ringen Bergen",
    };
    for (const [q, name] of Object.entries(written)) same(await on.sok(q), [name], `3: «${q}»`);
    await everywhere("ttmeat", ["TT Meat"], "3b: «ttmeat»");
    same((await on.sok("rekoring bergen"))[0], "REKO-ringen Bergen", "3b2: «rekoring bergen»");
    // 3c. A place and a product is a search there, not for the one with both in its name
    await everywhere("hamar honning", ["Hamarhonning", "Vikingskipet Bigård", "Domkirkeodden"], "3c: «hamar honning»");
    same([(marketplaceRegistry.parseNaturalQuery("reko ringerike") as any)._nameQuery, await on.sok("påske")], ["reko ringerike", []], "3d: a place that starts with «ring», and a day");
    // 3e. Nobody the site does not show
    fixtures.db.prepare("UPDATE agents SET is_vetted = 0 WHERE name = 'TT Meat'").run();
    (marketplaceRegistry as any)._agentsCache = null;
    same([await on.sok("ttmeat"), await on.mcp("ttmeat")], [[], []], "3e: not vetted, not found");
    // 3f. «slakteri» makes a name search by itself, also when no producer has it as a word of its own
    fixtures.db.prepare("UPDATE agents SET is_vetted = 0 WHERE name = 'Jens Eide Slakteri'").run();
    (marketplaceRegistry as any)._agentsCache = null;
    same(await on.sok("Voss slakteri"), ["Voss Gardsslakteri"], "3f: «Voss slakteri», with «slakteri» only inside names");
    // 4. Not a name
    const generic = (w: string) => ["gårds", "gårdsmat", "mat", "fiske", "butikken", "fiskebutikken"].includes(w);
    const NAMES = ["Gårdsmat Hansen", "Fiskebutikken Nevlunghavn", "TT Meat", "Sætre Honning"];
    same(["gårds mat", "fiske butikken", "TT Meat", "tt", "meat", "sætre hon", "ttmeatoslo", ""].map((q) => nameWrittenOtherwise(q, NAMES, generic)), Array(8).fill(null),
      "4: general words, a name written as it is, too short, half a word or more than the name: no name");
    same(["TTMeat", "saetre honning", "sætrehonning", "gårdsmathansen"].map((q) => nameWrittenOtherwise(q, NAMES, generic)), ["TT Meat", "Sætre Honning", "Sætre Honning", "Gårdsmat Hansen"], "4b: the name in its own spelling");
    // 4c. A search is read also when the producers cannot be (as before this change)
    fixtures.db.close();
    const unread = marketplaceRegistry.parseNaturalQuery("fiskebutikk Bodø") as any;
    same([unread.categories, unread._nameQuery], [["fish"], undefined], "4c: without a database");
    // 5. The table: every shop is read as goods the search knows, and none of the words «Slik rangerer vi» calls words of names
    const goods = new Set(Object.values(PRODUCT_CATEGORY_KEYWORDS).flat());
    same([...SHOP_WORDS].filter(([w, g]) => !goods.has(g) || w !== w.toLowerCase() || ["gård", "butikk", "ysteri", "marked"].includes(w)), [], "5: the shop words");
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
  runRfbSokButikkordTests({ log: true }).then((r) => {
    console.log(`rfb-sok-butikkord: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log("  FAIL " + f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
