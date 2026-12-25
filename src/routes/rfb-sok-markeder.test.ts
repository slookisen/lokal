/**
 * rfb-sok-markeder.test.ts — A2A dev-request 2026-12-25-rfb-sok-finner-markedene:
 * a search for a market by name («bondens marked oslo») gives that market, on
 * MCP lokal_search, /sok (runSokSearch, also WebMCP), GET
 * /api/marketplace/search and POST /a2a.
 *
 * Measured 2026-12-25: the searches list producers only, and a market is an
 * umbrella, so «bondens marked oslo» gave two producers in Bergen.
 *
 * In-memory DB with the production schema (restored in finally), geocoder
 * offline, no network.
 *
 * Exported runRfbSokMarkederTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-markeder.test.ts
 */

import { EventEmitter } from "node:events";
import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { captureTools, enterFixtures, namesIn, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function seed(n: number, name: string, lat: number, lng: number, city: string, category: string, product: string): Seed {
  return {
    id: `2c000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name, lat, lng, city, categories: [category],
    products: [{ name: product, category }], catalog: [{ name: product, priceNok: 50, category }],
  };
}

const SEEDS: Seed[] = [
  seed(1, "Bondens Grøntmarked Bergen", 60.39, 5.32, "Bergen", "vegetables", "Gulrot"),
  seed(2, "Osloslakteren", 59.91, 10.75, "Oslo", "meat", "Lammelår"),
  seed(3, "Mathallen Ost", 59.92, 10.75, "Oslo", "cheese", "Brunost"),
  seed(4, "Bakeriet i Otta", 61.77, 9.54, "Otta", "bread", "Grovbrød"),
];

/** [name, type, parent, city, position] */
const MARKETS: [string, string, string | null, string | null, [number, number]?][] = [
  ["Bondens marked Norge", "market_network", null, null],
  ["Bondens marked Oslo", "market_network", "Bondens marked Norge", "Oslo"],
  ["Bondens marked Bergen", "market_network", "Bondens marked Norge", "Bergen"],
  ["Bondens marked Trøndelag", "market_network", "Bondens marked Norge", "Trondheim"],
  ["Bondens marked Innlandet", "market_network", "Bondens marked Norge", "Lillehammer"],
  ["Bondens marked Vikaterrassen (Vika)", "venue", "Bondens marked Oslo", "Oslo", [59.913, 10.729]],
  ["Bondens marked Asker", "venue", "Bondens marked Oslo", "Asker", [59.833, 10.436]],
  ["Bondens marked — Bærums Verk", "venue", "Bondens marked Oslo", "Bærum"],
  ["Bondens marked — Levanger", "venue", "Bondens marked Trøndelag", "Levanger"],
  ["Bondens marked — Otta", "venue", "Bondens marked Innlandet", "Otta"],
  ["Bondens marked — Ålesund", "venue", "Bondens marked Norge", "Ålesund"],
  ["Bondens marked — Gran", "venue", "Bondens marked Innlandet", "Gran"],
  ["Mathallen Oslo", "venue", null, "Oslo"],
  ["Hanen", "industry_org", null, null],
];

let ipSeq = 0;
/** One request through router.handle(); the JSON body of the answer. */
function call(router: any, method: "GET" | "POST", path: string, query: Record<string, string>, body?: unknown, lang?: string): Promise<any> {
  return new Promise((resolve) => {
    ipSeq++;
    const ip = `10.127.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`;
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "curl/8.5.0" };
    const req: any = {
      method, url: path, originalUrl: path, path, query, headers, body, ip, lang, socket: { remoteAddress: ip },
      get: (name: string) => headers[name.toLowerCase()], header: (name: string) => headers[name.toLowerCase()],
    };
    const res: any = Object.assign(new EventEmitter(), { statusCode: 200, locals: {} });
    for (const m of ["setHeader", "header", "set", "vary", "type", "append"]) res[m] = () => res;
    res.getHeader = () => undefined;
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = (b: any) => { resolve(b); return res; };
    res.send = (b: any) => { resolve(b); return res; };
    router.handle(req, res, () => resolve(null));
  });
}

export async function runRfbSokMarkederTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  // The browser tool and the map are on; an owner's choices are off until 5k.
  const ENV = { RFB_WEBMCP_ENABLED: "1", RFB_LISTER_V2_ENABLED: "0", RFB_FORSIDE_V3_ENABLED: "1", OWNER_FEATURES_ENFORCE: undefined, OWNER_FEATURES_ALLOWED_SUBJECTS: undefined } as Record<string, string | undefined>;
  const setEnv = (values: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(values)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  const envBefore = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  setEnv(ENV);
  try {
    // The markets, as copies of a producer row with the umbrella columns set.
    const { db } = fixtures;
    const cols = (db.prepare("PRAGMA table_info(agents)").all() as { name: string }[]).map((c) => c.name);
    const model = db.prepare("SELECT * FROM agents LIMIT 1").get() as Record<string, unknown>;
    const idOf = (name: string | null) => (name ? `2d000000-0000-4000-8000-${String(MARKETS.findIndex((m) => m[0] === name)).padStart(12, "0")}` : null);
    const insert = db.prepare(`INSERT INTO agents (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`);
    for (const [name, type, parent, city, at] of MARKETS) {
      const id = idOf(name);
      insert.run({ ...model, id, name, city, umbrella_type: type, parent_umbrella_id: idOf(parent), lat: at?.[0] ?? null, lng: at?.[1] ?? null,
        description: `Om ${name}`, ...("api_key" in model ? { api_key: `k-${id}` } : {}), ...("url" in model ? { url: `https://example.no/${id}` } : {}) });
    }
    const day = (daysAhead: number) => new Date(Date.now() + daysAhead * 86_400_000).toISOString().slice(0, 10);
    const event = db.prepare("INSERT INTO bm_market_events (venue_agent_id, event_slug, event_name, location_text, start_at, end_at, source_url) VALUES (?, ?, ?, ?, ?, ?, ?)");
    event.run(idOf("Bondens marked Asker"), "asker-gone", "Asker", "Asker", `${day(-3)}T10:00:00`, `${day(-3)}T15:00:00`, "https://example.no/a");
    event.run(idOf("Bondens marked Asker"), "asker-later", "Asker", "Asker", `${day(20)}T10:00:00`, `${day(20)}T15:00:00`, "https://example.no/b");
    event.run(idOf("Bondens marked Vikaterrassen (Vika)"), "vika-next", "Vika", "Vikaterrassen", `${day(9)}T11:00:00`, null, "https://example.no/c");

    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    (marketplaceRegistry as any)._agentsCache = null;
    const { marketsAskedFor, marketDayText } = require("../services/rfb-market-search") as typeof import("../services/rfb-market-search");
    const { runSokSearch } = require("../services/rfb-sok-search") as typeof import("../services/rfb-sok-search");
    const apiRouter = (require("./marketplace") as any).default;
    const a2aRouter = (require("./a2a") as any).default;
    const tools = captureTools();
    const lokalSearch = async (args: object) => textOf(await tools.get("lokal_search")!(args));
    const api = (query: Record<string, string>) => call(apiRouter, "GET", "/search", query);
    const sok = (q: string, coords: { lat: number; lng: number } | null = null, heleNorge = false) => runSokSearch({ q, coords, radiusKm: 30, heleNorge, trackDiscovery: false });
    const a2a = async (q: string) =>
      (await call(a2aRouter, "POST", "/a2a", {}, { jsonrpc: "2.0", method: "message/send", id: "m", params: { message: { role: "user", parts: [{ kind: "text", text: q }] } } }))
        ?.result?.artifacts?.[0]?.parts?.[0]?.data;
    const found = (q: string, here: { lat: number; lng: number } | null = null, audience: "all" | "ai" = "all") => marketsAskedFor(q, here, audience);
    const names = (q: string) => found(q).map((m) => m.name.replace("Bondens marked ", ""));
    const VIKA = "Vikaterrassen (Vika)";

    // 1. Which markets a text asks for
    for (const q of ["bondens marked oslo", "Bondens marked i Oslo 2026", "når er bondens marked i oslo?", "bondemarked oslo lørdag", "farmers' market in Oslo", "oslo bondensmarked åpningstider",
      "bondens marked oslo i morgen", "bondens marked oslo 9. januar", "bondens marked oslo lørdag kl 10-15", "bondens  marked oslo", "farmersmarket oslo", "bondemarknad oslo", "🧺 bondens marked oslo"]) {
      same(names(q), ["Oslo", VIKA], `1: «${q}»`);
    }
    same(names("bondens marked trondheim"), ["Trøndelag"], "1b: the branch in the town");
    same(names("bondens marked bærums verk"), ["— Bærums Verk"], "1c: a market place of more than one word");
    same(names("bondens marked vika oslo"), [VIKA], "1d: a market and its town");
    same(names("bondens marked innlandet"), ["Innlandet", "— Gran", "— Otta"], "1e: a branch named after an area, with its markets");
    same(names("bondens marked røros"), ["Trøndelag", "— Levanger"], "1f: no market in the town: those in the fylke");
    same(names("bondens marked nord-norge"), ["Norge"], "1g: none in the area: the national page");
    same(names("Bondens marked Norge")[0], "Norge", "1g2: the whole country by name");
    same(names("bondens marked"), ["Norge", "Bergen", "Innlandet", "Oslo", "Trøndelag"], "1h: no place: the national one and its branches");
    same(names("bondens marked nær meg"), ["Norge", "Bergen", "Innlandet", "Oslo", "Trøndelag"], "1i: near me, position unknown");
    same(found("bondens marked", { lat: 59.84, lng: 10.44 }).slice(0, 4).map((m) => [m.name, m.distanceKm !== undefined]), [["Bondens marked Asker", true], ["Bondens marked — Bærums Verk", false], ["Bondens marked Vikaterrassen (Vika)", true], ["Bondens marked Oslo", false]],
      "1j: near a position: the nearest first, with no distance from the middle of a town");
    for (const q of ["Mathallen Oslo", "mathallen", "mathallen i oslo", "mathallen oslo åpningstider"]) same(names(q), ["Mathallen Oslo"], `1k: another market by its own name: «${q}»`);
    same([names("bondens marked møre og romsdal"), names("bondens marked asker og bærums verk")], [["— Ålesund"], ["Asker", "— Bærums Verk"]], "1l: «og» in a name and between two");
    same(names("bondens marked hadeland"), ["— Gran"], "1m: a district");
    same(names("bondens marked –"), names("bondens marked"), "1n: a sign is no place");
    const long = `bondens marked ${"ål voss hamar ".repeat(140)}`, began = performance.now();
    same([found(long), performance.now() - began < 50], [[], true], "1o: a long text names no market, and costs nothing");
    // 2. What is no search for a market
    for (const q of ["kjøtt bondens marked oslo", "honning bondens marked møre og romsdal", "kjøtt bondens marked hadeland", "bondens marked xyzzy nord-norge", "bondens grøntmarked bergen", "oslo", "honning oslo", "bondens marked xyzzy", "hanen", "mathallen ost", "marked", ""]) same(names(q), [], `2: «${q}»`);
    // 3. The next market day: of the market, and for a branch at its venues; never one that is over
    const [branch, vika] = found("bondens marked oslo");
    same([marketDayText(branch.next), marketDayText(vika.next)], [`${day(9)} 11:00, Vikaterrassen`, `${day(9)} 11:00, Vikaterrassen`], "3: a branch has the first day at its venues");
    same(marketDayText(found("bondens marked asker")[0].next), `${day(20)} 10:00–15:00, Asker`, "3b: not the day that has been");
    same(found("bondens marked bergen")[0].next, null, "3c: none registered");
    // 3d. The time is Norwegian, also when the site called it UTC, and a market that is open now is not over
    const clock = (minutes: number) => new Date(Date.now() + minutes * 60_000).toLocaleString("sv-SE", { timeZone: "Europe/Oslo" }).replace(" ", "T");
    event.run(idOf("Bondens marked — Levanger"), "levanger", "Levanger", "Levanger", "2099-01-16T10:00:00+00:00", "2099-01-16T15:00:00+00:00", "https://example.no/d");
    event.run(idOf("Bondens marked — Otta"), "otta-over", "Otta", "Otta", `${clock(-300)}+00:00`, `${clock(-10)}+00:00`, "https://example.no/e");
    event.run(idOf("Bondens marked — Otta"), "otta-now", "Otta", "Otta", `${clock(-90)}+00:00`, `${clock(90)}+00:00`, "https://example.no/f");
    const levanger = found("bondens marked levanger")[0].next;
    same([levanger?.startAt, levanger?.endAt, marketDayText(levanger)], ["2099-01-16T10:00:00+01:00", "2099-01-16T15:00:00+01:00", "2099-01-16 10:00–15:00, Levanger"], "3d: Norwegian time");
    same(found("bondens marked otta")[0].next?.startAt.slice(0, 16), clock(-90).slice(0, 16), "3e: open now");

    // 4. Every surface: the markets, and nobody in Bergen
    const text = await lokalSearch({ query: "bondens marked oslo" });
    same([text.includes("**Bondens marked Oslo** — Oslo"), text.includes(`📅 Neste markedsdag / next market day: ${day(9)} 11:00, Vikaterrassen`), text.includes("/produsent/bondens-marked-oslo"), text.includes("Bergen")], [true, true, true, false], "4: lokal_search");
    const page = await sok("bondens marked oslo");
    same([page.markets.length, page.results.length, page.geoDropped, page.unmatchedTerms], [2, 0, false, undefined], "4b: /sok");
    const rest = await api({ q: "bondens marked oslo" });
    same([rest.markets.map((m: any) => m.name), rest.count, rest.relaxed_filters, rest.markets[0].profileUrl.endsWith("/produsent/bondens-marked-oslo")], [["Bondens marked Oslo", "Bondens marked Vikaterrassen (Vika)"], 0, undefined, true], "4c: the API");
    const task = await a2a("bondens marked oslo");
    same([task.markets.map((m: any) => m.name), task.count, task.conversations, task.note, task.relaxed_filters], [["Bondens marked Oslo", "Bondens marked Vikaterrassen (Vika)"], 0, [], undefined, undefined], "4d: A2A, with no conversation with a producer elsewhere, and no word of them");
    // 5. A producer with the words in its name, there, still stands below
    const bergen = await lokalSearch({ query: "bondens marked bergen" });
    same([bergen.indexOf("**Bondens marked Bergen**") >= 0, bergen.indexOf("**Bondens marked Bergen**") < bergen.indexOf("Bondens Grøntmarked Bergen"), namesIn(bergen).includes("Bondens Grøntmarked Bergen")], [true, true, true], "5: lokal_search");
    same([(await sok("bondens marked bergen")).results.map((r: any) => r.agent.name), (await api({ q: "bondens marked bergen" })).results.map((r: any) => r.agent.name)], [["Bondens Grøntmarked Bergen"], ["Bondens Grøntmarked Bergen"]], "5b: /sok and the API");
    same(bergen.includes("Vi har ingen kommende markedsdager registrert nå"), true, "5c: says so when no day is registered");
    // 5d. A producer with some of the words, there, too («Slik rangerer vi»)
    same([(await sok("bondens marked otta")).markets.map((m) => m.name), (await sok("bondens marked otta")).results.map((r: any) => r.agent.name)], [["Bondens marked — Otta"], ["Bakeriet i Otta"]], "5d: /sok");
    // 5d2. … but with no position for the place, nobody by some of the words («Bondens Grøntmarked Bergen»)
    const VIKA_ONLY = "bondens marked vikaterrassen";
    same([names(VIKA_ONLY), (await sok(VIKA_ONLY)).results.length, (await api({ q: VIKA_ONLY })).count, namesIn(await lokalSearch({ query: VIKA_ONLY })).includes("Bondens Grøntmarked Bergen"), (await a2a(VIKA_ONLY)).count, (await a2a(VIKA_ONLY)).conversations], [[VIKA], 0, 0, false, 0, []], "5d2: every surface");
    // 5e. The page, the browser tool, the map
    try { require("../config/vertical-config").loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    for (const look of ["0", "1"]) {
      setEnv({ RFB_LISTER_V2_ENABLED: look });
      const html = String(await call(require("./seo").default, "GET", "/sok", { q: "bondens marked oslo" }, undefined, "no"));
      same(html.includes('class="li2-rad"'), look === "1", `5e0: look ${look} is the one rendered`);
      same([html.includes("/produsent/bondens-marked-oslo"), html.includes("Bondens marked Vikaterrassen (Vika)"), html.includes("Bondens Grøntmarked Bergen")], [true, true, false], `5e: the page /sok lists the markets, look ${look}`);
    }
    const direct = (handler: any, query: Record<string, string>) => new Promise<any>((resolve) => {
      const headers: Record<string, string> = { host: "rettfrabonden.com", "user-agent": "curl/8.5.0" };
      const res: any = { locals: {}, setHeader() {}, vary() {}, status() { return res; }, json: resolve, send: resolve };
      handler({ method: "GET", query, headers, hostname: "rettfrabonden.com", ip: "10.128.0.1", get: (n: string) => headers[n.toLowerCase()], header: (n: string) => headers[n.toLowerCase()] }, res, () => resolve("next"));
    });
    const { rfbWebMcpSearch } = require("./rfb-webmcp") as any;
    const tool = await direct(rfbWebMcpSearch, { q: "bondens marked oslo" });
    same([tool.markets?.map((m: any) => m.profile_path), tool.producers], [["/produsent/bondens-marked-oslo", "/produsent/bondens-marked-vikaterrassen-vika"], []], "5f: the browser tool");
    const { rfbKartSearch } = require("./rfb-kart") as typeof import("./rfb-kart");
    same([(await direct(rfbKartSearch, { q: "bondens marked oslo" })).go_to, (await direct(rfbKartSearch, { q: "bondens marked", lat: "59.9", lng: "10.7" })).go_to, (await direct(rfbKartSearch, { q: "brunost oslo" })).go_to],
      ["/sok?q=bondens+marked+oslo", "/sok?q=bondens+marked&lat=59.9&lng=10.7", undefined], "5g: the map sends the visitor to the page that lists them");
    // 5h. No producer is counted as found by a search for a market
    const counted = () => (db.prepare("SELECT COALESCE(SUM(discovery_count), 0) AS n FROM agents").get() as { n: number }).n, start = counted();
    await runSokSearch({ q: "bondens marked bergen", coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: true });
    const afterMarket = counted();
    await runSokSearch({ q: "gulrot bergen", coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: true });
    same([afterMarket - start, counted() > afterMarket], [0, true], "5h: the discovery counter");
    // 5i. A market that is not public is in no search, and has no market day
    const asker = idOf("Bondens marked Asker")!;
    for (const [column, hidden, shown] of [["is_active", 0, 1], ["is_vetted", 0, 1], ["catalog_hidden", 1, 0], ["vertical_id", "dental", "rfb"]] as const) {
      db.prepare(`UPDATE agents SET ${column} = ? WHERE id = ?`).run(hidden, asker);
      same([names("bondens marked asker").includes("Asker"), (await lokalSearch({ query: "bondens marked asker" })).includes("Bondens marked Asker**")], [false, false], `5i: ${column} = ${hidden}`);
      db.prepare(`UPDATE agents SET ${column} = ? WHERE id = ?`).run(shown, asker);
    }
    same(names("bondens marked asker"), ["Asker"], "5i2: shown again");
    db.prepare("UPDATE agents SET umbrella_type = 'bm_venue', agent_review_status = 'pending' WHERE id = ?").run(asker);
    same(names("bondens marked asker").includes("Asker"), false, "5j: a place nobody has confirmed is not shown");
    db.prepare("UPDATE agents SET agent_review_status = 'confirmed' WHERE id = ?").run(asker);
    same(found("bondens marked asker").map((m) => [m.name, m.type]), [["Bondens marked Asker", "venue"]], "5j2: a confirmed one is");
    // 5k. The owner keeps it from assistants: only the page shows it
    setEnv({ OWNER_FEATURES_ENFORCE: "1", OWNER_FEATURES_ALLOWED_SUBJECTS: `rfb:${asker}` });
    const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
    same(setOwnerFeatureValue("rfb", asker, "visibility.ai_assistants", false, { actor: "owner" }, { db }).kind, "ok", "5k: the choice is stored");
    const holds = (list: { name: string }[] | undefined) => (list ?? []).some((m) => m.name === "Bondens marked Asker");
    const q = "bondens marked asker";
    same([holds(found(q)), holds((await sok(q)).markets), holds(found(q, null, "ai")), holds((await direct(rfbWebMcpSearch, { q })).markets), holds((await api({ q })).markets), holds((await a2a(q)).markets), (await lokalSearch({ query: q })).includes("Bondens marked Asker**")],
      [true, true, false, false, false, false, false], "5k2: on the page, and not to an assistant");
    setEnv({ OWNER_FEATURES_ENFORCE: undefined, OWNER_FEATURES_ALLOWED_SUBJECTS: undefined });
    // 6. A search that names no market is as before
    const meat = await api({ q: "kjøtt oslo" });
    same([meat.results.map((r: any) => r.agent.name), meat.markets], [["Osloslakteren"], undefined], "6: the API has no markets field");
    same([(await lokalSearch({ query: "kjøtt oslo" })).includes("🧺"), "markets" in (await a2a("kjøtt oslo"))], [false, false], "6b: lokal_search and A2A");
    // 7. The table can be missing or empty
    db.exec("DROP TABLE bm_market_events");
    same(found("bondens marked asker")[0].next, null, "7: no table of market days");
  } catch (err) {
    failed++;
    failures.push("unexpected error: " + String((err as Error)?.stack ?? err));
  } finally {
    console.log = print;
    a2aConversationCap.reset();
    setEnv(envBefore);
    fixtures.restore();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSokMarkederTests({ log: true }).then((r) => {
    console.log(`rfb-sok-markeder: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log("  FAIL " + f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
