/**
 * rfb-ai-sok-utvider.test.ts — A2A dev-request
 * 2026-12-25-rfb-ai-sok-utvider-omraadet: when MCP lokal_search or A2A
 * message/send finds fewer than three near the place, it looks 50, 100 and
 * 200 km out, and in all of Norway for goods nobody there has
 * (services/rfb-search-widening.ts), in the search page's order, and the answer
 * says so.
 *
 * Measured 2026-12-25 on the catalogue: 41 of 168 searches for goods and a
 * place were «Ingen resultater» on MCP, all with an answer on /sok.
 *
 * In-memory DB with the production schema (restored in finally), no network.
 * The place is Voss (25 km); the producers stand due east of it.
 *
 * Exported runRfbAiSokUtviderTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-ai-sok-utvider.test.ts
 */

import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { call, type TestSummary } from "./rfb-sok-fylke-landsdel.test";
import { captureTools, enterFixtures, namesIn, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

const VOSS = { lat: 60.6286, lng: 6.4145 };
const KM_PER_DEGREE_EAST = 111.32 * Math.cos((VOSS.lat * Math.PI) / 180);

let n = 0;
/** A producer `km` east of Voss that lists `product`. */
function at(km: number, name: string, category: string, product: string, city = "Voss"): Seed {
  return {
    id: `2d000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, name, lat: VOSS.lat, lng: VOSS.lng + km / KM_PER_DEGREE_EAST, city, categories: [category],
    products: [{ name: product, category }], catalog: [{ name: product, priceNok: 50, category }],
  };
}

const SEEDS: Seed[] = [
  // Honey: one near, two within 50 km, one within 100
  at(20, "Bordalen Bigård", "honey", "Lynghonning"), at(40, "Myrkdalen Bier", "honey", "Sommerhonning"), at(45, "Flåmsdalen Bier", "honey", "Skoghonning"),
  at(80, "Lærdal Bier", "honey", "Kløverhonning"),
  // Cheese: nobody near, one within 100 km, one within 200, three far away
  at(80, "Hovdalen Ysteri", "dairy", "Geitost"), at(170, "Valdresflya Støl", "dairy", "Kvitost"),
  at(420, "Femunden Støl", "dairy", "Gulost", "Engerdal"), at(425, "Isteren Støl", "dairy", "Brunost", "Engerdal"), at(430, "Sølen Støl", "dairy", "Pultost", "Engerdal"),
  // Eggs: only far away
  at(420, "Drevsjø Høns", "eggs", "Frokostegg", "Engerdal"), at(430, "Sømådalen Høns", "eggs", "Gårdsegg", "Engerdal"),
  // Bread: three near, one 40 km away
  at(2, "Hangursbakst", "bakery", "Lefse"), at(3, "Raundalen Lomper", "bakery", "Lomper"), at(4, "Vossestrand Flatbrød", "bakery", "Flatbrød"), at(40, "Uvdal Brød", "bakery", "Grovbrød"),
  // Fish: one near and two within 50 km; those further out are marked «fresh» in the test
  at(6, "Vangsvatnet Røye", "fish", "Røye"), at(41, "Eidfjord Laks", "fish", "Laks"), at(42, "Kjeåsen Ørret", "fish", "Ørret"),
  // Words the parser does not know: a product 80 km away, and one far away
  at(81, "Borgund Mølle", "grain", "Svedjerug"), at(421, "Elgå Røykeri", "meat", "Vossakorv", "Engerdal"),
  // Beer 80 km away; vegetables near and far away, none between
  at(79, "Årdal Bryggeri", "beverages", "Pils"), at(7, "Skulestadmo Grønt", "vegetables", "Gulrot"), at(422, "Elgå Grønt", "vegetables", "Kålrot", "Engerdal"),
  // Berries: two near, one 40 km away
  at(8, "Tvildemoen Bær", "berries", "Bringebær"), at(9, "Rekve Bær", "berries", "Jordbær"), at(40, "Aurland Bær", "berries", "Blåbær"),
  // Two with the same name, near and 60 km away
  at(10, "Skjervheim Støl", "meat", "Fenalår"), at(60, "Skjervheim Gardsmat", "meat", "Spekepølse"),
  // One in Finnmark, and a market there (made one in the test)
  { ...at(0, "Altaelva Bier", "honey", "Multehonning", "Alta"), lat: 69.97, lng: 23.27 },
  { ...at(0, "Bondens marked Alta", "meat", "Marked", "Alta"), lat: 69.97, lng: 23.27 },
  // Named after Voss and its goods, 440 km away
  at(440, "Voss Ost", "dairy", "Kokeost", "Engerdal"),
  // Hidden from assistants by its owner, 82 km away
  at(82, "Hemmelig Ysteri", "dairy", "Blåmuggost"),
];
const id = (name: string): string => SEEDS.find((s) => s.name === name)!.id;

export async function runRfbAiSokUtviderTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const OWNER_ENV = ["OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS"] as const;
  const prevEnv = OWNER_ENV.map((key) => process.env[key]);
  console.log = () => { /* silence module chatter */ };
  const { a2aConversationCap } = require("../services/a2a-traffic-classifier") as typeof import("../services/a2a-traffic-classifier");
  a2aConversationCap.reset();
  try {
    fixtures.db.prepare("UPDATE agents SET umbrella_type = 'market_network' WHERE name = 'Bondens marked Alta'").run();
    const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
    const { runSokSearch } = require("../services/rfb-sok-search") as typeof import("../services/rfb-sok-search");
    const a2aRouter = (require("./a2a") as any).default;
    const tools = captureTools();
    const mcp = async (args: Record<string, unknown>): Promise<string> => textOf(await tools.get("lokal_search")!({ limit: 10, ...args }));
    const a2a = async (q: string): Promise<any> =>
      (await call(a2aRouter, "POST", "/a2a", {}, { jsonrpc: "2.0", method: "message/send", id: "g", params: { message: { role: "user", parts: [{ kind: "text", text: q }] } } }))
        ?.result?.artifacts?.[0]?.parts?.[0]?.data;
    const names = (data: any): string[] => (data?.agents ?? []).map((r: any) => r.agent.name);
    const line = (text: string): string | undefined => text.split("\n").find((l) => l.startsWith("📍 "));
    const counted = (): Record<string, number> => Object.fromEntries((fixtures.db.prepare("SELECT name, discovery_count AS n FROM agents WHERE discovery_count > 0").all() as Array<{ name: string; n: number }>).map((r) => [r.name, r.n]));
    const registry = (require("../services/marketplace-registry") as typeof import("../services/marketplace-registry")).marketplaceRegistry;
    /** The owner's «Synlig for AI-assistenter» off. */
    const hide = (name: string): void => {
      process.env.OWNER_FEATURES_ENFORCE = "1";
      process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = `rfb:${id(name)}`;
      same(setOwnerFeatureValue("rfb", id(name), "visibility.ai_assistants", false, { actor: "owner" }, { db: fixtures.db }).kind, "ok", `${name} is hidden from assistants`);
      registry._agentsCache = null;
    };
    const resetCount = () => fixtures.db.prepare("UPDATE agents SET discovery_count = 0").run();

    /** The producers in this order on both, and what the answer says of the area. */
    const both = async (q: string, want: readonly string[], no: string, en: string, label: string) => {
      const text = await mcp({ query: q });
      same([namesIn(text), line(text)], [want, `📍 ${no} / ${en}`], `${label} «${q}» on MCP`);
      const data = await a2a(q);
      same([names(data), data?.count, data?.note], [want, want.length, `${no} / ${en}`], `${label} «${q}» on A2A`);
    };

    // 1. The smallest circle with three, in the search page's order: the one near has a weaker profile here
    fixtures.db.prepare("UPDATE agents SET is_verified = 0, trust_score = 0.1 WHERE name = 'Bordalen Bigård'").run();
    fixtures.db.prepare("UPDATE agents SET trust_score = 0.95 WHERE name IN ('Myrkdalen Bier', 'Flåmsdalen Bier')").run();
    registry._agentsCache = null;
    await both("honning Voss", ["Myrkdalen Bier", "Flåmsdalen Bier", "Bordalen Bigård"],
      "Bare 1 treff innen 25 km fra Voss — utvidet til 50 km.", "Only 1 match within 25 km of Voss — widened to 50 km.", "1a:");
    await both("bær Voss", ["Tvildemoen Bær", "Rekve Bær", "Aurland Bær"],
      "Bare 2 treff innen 25 km fra Voss — utvidet til 50 km.", "Only 2 matches within 25 km of Voss — widened to 50 km.", "1a:");
    // Fewer than three within 200 km: those, not the three across the country
    hide("Hemmelig Ysteri");
    await both("ost Voss", ["Hovdalen Ysteri", "Valdresflya Støl"],
      "Ingen treff innen 25 km fra Voss — utvidet til 200 km.", "No matches within 25 km of Voss — widened to 200 km.", "1b: without the one hidden from assistants,");
    // The circle that adds somebody is named, not the widest one looked in
    await both("øl Voss", ["Årdal Bryggeri"],
      "Ingen treff innen 25 km fra Voss — utvidet til 100 km.", "No matches within 25 km of Voss — widened to 100 km.", "1c:");
    // Nobody within 200 km: all of Norway, in the words the other searches use
    await both("egg Voss", ["Drevsjø Høns", "Sømådalen Høns"],
      "Ingen treff nær Voss — utvidet til hele Norge.", "No matches near Voss — expanded to all of Norway.", "1d:");
    same((await a2a("egg Voss"))?.relaxed_filters, ["geo"], "1d: A2A says that the place was dropped");
    same((await a2a("honning Voss"))?.relaxed_filters ?? null, null, "1a: and not for a wider circle");
    same((await mcp({ query: "honning Voss" })).includes(" km unna"), true, "1e: the answer has the distances");

    await both("egg i Finnmark", ["Drevsjø Høns", "Sømådalen Høns"],
      "Ingen treff nær Finnmark — utvidet til hele Norge.", "No matches near Finnmark — expanded to all of Norway.", "1f: a fylke with nobody:");

    // Words that often stand in names («gård»), and no producer with them in its name: no «navnetreff»
    await both("gård med besøksdag som selger egg i Voss", ["Drevsjø Høns", "Sømådalen Høns"],
      "Ingen treff nær Voss — utvidet til hele Norge.", "No matches near Voss — expanded to all of Norway.", "1g:");

    // 2. As before: enough near the place, a producer by name (also one that is far away), no place, nobody but the one near within 200 km, a fylke with one, and words nobody near lists
    for (const [q, want] of [
      ["brød Voss", ["Hangursbakst", "Raundalen Lomper", "Vossestrand Flatbrød"]],
      ["Bordalen Bigård", ["Bordalen Bigård"]],
      ["Bordalen Bigård Voss", ["Bordalen Bigård"]],
      ["Skjervheim Voss", ["Skjervheim Støl"]],
      ["Voss ost", ["Voss Ost"]],
      ["egg", ["Drevsjø Høns", "Sømådalen Høns"]],
      ["grønnsaker Voss", ["Skulestadmo Grønt"]],
      ["honning i Finnmark", ["Altaelva Bier"]],
    ] as const) {
      const text = await mcp({ query: q }), data = await a2a(q);
      same([[...namesIn(text)].sort(), line(text) ?? null], [want, null], `2a: «${q}» on MCP`);
      same([[...names(data)].sort(), data?.note ?? null], [want, null], `2a: «${q}» on A2A`);
    }
    const korv = await mcp({ query: "vossakorv Voss" });
    same([korv.includes("ikke treff på «vossakorv»"), namesIn(korv).includes("Elgå Røykeri")], [true, false], "2b: a product only across the country: MCP says that nobody near has it");
    same(names(await a2a("vossakorv Voss")), [], "2b: and A2A gives nobody");
    await both("svedjerug Voss", ["Borgund Mølle"],
      "Ingen treff innen 25 km fra Voss — utvidet til 100 km.", "No matches within 25 km of Voss — widened to 100 km.", "2c: within 200 km it is found:");

    // 3. The user's own position: a radius the assistant sets is kept, and a place abroad gets no producers from all over
    const pos = { query: "ost", lat: VOSS.lat, lng: VOSS.lng };
    const open = await mcp(pos), set = await mcp({ ...pos, radius_km: 30 }), wide = await mcp({ ...pos, radius_km: 90 });
    same([namesIn(open), line(open), open.includes("(innenfor 200 km)")], [["Hovdalen Ysteri", "Valdresflya Støl"],
      "📍 Ingen treff innen 30 km fra din posisjon — utvidet til 200 km. / No matches within 30 km of your position — widened to 200 km.", true], "3a: no radius: further out");
    same(set, "Ingen resultater for innenfor 30 km. Prøv et bredere søk.", "3b: 30 km is 30 km");
    same([namesIn(wide), line(wide) ?? null, wide.includes("(innenfor 90 km)")], [["Hovdalen Ysteri"], null, true], "3b: and 90 km is 90 km");
    same(await mcp({ query: "ost", lat: 48.8566, lng: 2.3522 }), "Ingen resultater for innenfor 200 km. Prøv et bredere søk.", "3c: Paris");

    // 4. A tag nobody near has («fersk»): those further out who have it, and not the one near who has not
    fixtures.db.prepare("UPDATE agents SET tags = '[\"fresh\"]' WHERE name IN ('Eidfjord Laks', 'Kjeåsen Ørret')").run();
    registry._agentsCache = null;
    same(namesIn(await mcp({ query: "fersk fisk Voss" })).sort(), ["Eidfjord Laks", "Kjeåsen Ørret"], "4: «fersk fisk Voss»");

    // 5. A limit of one is reached by one
    const one = await mcp({ query: "honning Voss", limit: 1 });
    same([namesIn(one), line(one) ?? null], [["Bordalen Bigård"], null], "5: limit 1");
    same([namesIn(await mcp({ query: "ost Voss", limit: 1 })), namesIn(await mcp({ query: "honning Voss", limit: 2 }))], [["Hovdalen Ysteri"], ["Myrkdalen Bier", "Bordalen Bigård"]],
      "5: and never more than the limit, which does not cut off the one near");

    // 6. Each producer shown is counted once, and nobody else
    resetCount();
    await mcp({ query: "honning Voss" });
    same(counted(), { "Bordalen Bigård": 1, "Myrkdalen Bier": 1, "Flåmsdalen Bier": 1 }, "6a: on MCP");
    resetCount();
    a2aConversationCap.reset();
    const talk = await a2a("honning Voss");
    same(counted(), { "Bordalen Bigård": 1, "Myrkdalen Bier": 1, "Flåmsdalen Bier": 1 }, "6b: on A2A");
    resetCount();
    await mcp({ query: "vossakorv Voss" });
    same(Object.values(counted()).every((c) => c === 1) && Object.keys(counted()).length, namesIn(korv).length, "6c: the list of no matches on MCP, as before");

    // A search for a market gives the market and those named after its place, and counts nobody
    resetCount();
    const market = await mcp({ query: "bondens marked Alta" }), marketData = await a2a("bondens marked Alta");
    same([market.includes("**Bondens marked Alta**"), namesIn(market).includes("Altaelva Bier"), marketData?.markets?.length, names(marketData), counted()], [true, true, 1, ["Altaelva Bier"], {}], "6d: a market");

    // 7. A2A opens conversations with those near the place only
    const recorded: string[] = [], record = a2aConversationCap.record;
    a2aConversationCap.record = (key: string) => { recorded.push(key); return record.call(a2aConversationCap, key); };
    const isOver = a2aConversationCap.isOver;
    try {
      await a2a("egg Voss");
      same(recorded.length, 1, "7: an answer with nobody near still counts towards the hourly limit");
      a2aConversationCap.isOver = () => true;
      resetCount();
      same([(await a2a("honning Voss"))?.count, recorded.length, counted()], [3, 1, {}], "7: over the limit: the answer, and nothing counted");
    } finally { a2aConversationCap.record = record; a2aConversationCap.isOver = isOver; }
    same([(talk?.conversations ?? []).map((c: any) => c.sellerAgentName), (await a2a("egg Voss"))?.conversations], [["Bordalen Bigård"], []], "7: conversations");
    same(((await a2a("brød Voss"))?.conversations ?? []).length, 3, "7: with three near, all three");

    // 8. The search page has the same producers in the same order («Slik rangerer vi»)
    for (const q of ["honning Voss", "bær Voss", "egg Voss", "svedjerug Voss"]) {
      const page = (await runSokSearch({ q, coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false })).results.map((r: any) => r.agent.name);
      same(namesIn(await mcp({ query: q })), page, `8: «${q}» as on /sok`);
    }
  } catch (err) {
    failed++;
    failures.push("unexpected error: " + String((err as Error)?.stack ?? err));
  } finally {
    console.log = print;
    OWNER_ENV.forEach((key, i) => { const prev = prevEnv[i]; if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
    a2aConversationCap.reset();
    fixtures.restore();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbAiSokUtviderTests({ log: true }).then((r) => {
    console.log(`rfb-ai-sok-utvider: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log("  FAIL " + f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
