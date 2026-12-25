/**
 * rfb-sok-varer-og-navn.test.ts — A2A dev-request
 * 2026-12-25-rfb-sok-varer-ikke-navn: a word for goods that also stands in a
 * producer's name is read as goods. «mel» gives those with flour on their
 * product list, not the 16 producers in Hjelmeland; «sjokolade» gives those
 * named after it first, then everybody who sells it.
 *
 * Measured 2026-12-25 on the catalogue, 20 such words without a place, those of the
 * first ten answers whose products have the word: 37 of 86 before. «mel» counts too
 * much there («Melk» starts with it), so it is left out of the count after.
 *
 * In-memory DB with the production schema (restored in finally), no network.
 *
 * Exported runRfbSokVarerOgNavnTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-varer-og-navn.test.ts
 */

import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { call, type TestSummary } from "./rfb-sok-fylke-landsdel.test";
import { captureTools, enterFixtures, namesIn, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

let n = 0;
/** A producer with these products, all at the same distance from everything unless `at` is given. */
function maker(name: string, products: string[], city = "Lom", at: [number, number] = [61.8385, 8.5677], description?: string): Seed {
  return {
    ...(description ? { description } : {}),
    id: `2e000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, name, lat: at[0], lng: at[1], city, categories: ["other"],
    products: products.map((p) => ({ name: p })), catalog: products.map((p) => ({ name: p, priceNok: 50, category: "other" })),
  };
}
const OSLO: [number, number] = [59.9139, 10.7522];
const LOM: [number, number] = [61.8385, 8.5677];

const SEEDS: Seed[] = [
  // «mel» only sits inside «Hjelmeland»
  maker("Fruktbua — Hjelmeland", ["Epler"], "Hjelmeland"), maker("Mellomstølen", ["Ved"]), maker("Kverna", ["Mel av bygg"]), maker("Stampa", ["Mel"]),
  // «sjokolade»: one name has it as a word, one starts with it; three others list it
  maker("Fjell Sjokolade", ["Karameller"]), maker("Sjokoladebrygga", ["Mørk sjokolade"]),
  maker("Kaféen", ["Sjokolade 100 g"], "Oslo", OSLO), maker("Konfekten", ["Sjokoladeplate"], "Oslo", OSLO), maker("Bakstehuset", ["Lys sjokolade", "Topper"], "Oslo", OSLO),
  // «sopp»: a name of two words that are goods
  maker("Topp Sopp AS — Stavanger", ["Østerssopp"], "Stavanger", [58.97, 5.7331]), maker("Myra", ["Soppsalt", "Sopp"]), maker("Lia", ["Østerssopp"]), maker("Hula", ["Sopp"]), maker("Soppbua", ["Sopp, tørket"]),
  // Names that also stand in products: «polar» only starts them, «røtter» only ends them, «kolonial» and «pølsemakeri» are in as many names
  maker("Polar Røye", ["Røye"]), maker("Nordnes", ["Polar te"]), maker("Vestnes", ["Polar gin"]), maker("Sørnes", ["Polar salt"]),
  maker("Røtter Butikk", ["Kaffekopp"]), maker("Teigen", ["Gulrøtter"]), maker("Åsen", ["Gulrøtter"]), maker("Haugen", ["Gulrøtter"]),
  maker("Lom Kolonial", ["Kaffekopp"]), maker("Vågå Handel", ["Kolonial"]), maker("Skjåk Handel", ["Kolonialvarer"]),
  // … «avdem» by the one named so and one other, and «cake» is English
  maker("Avdemsbua", ["Ost fra Avdem"]), maker("Lesja Ost", ["Avdem spesialost"]),
  maker("Cake Kafé", ["Kaffekopp"]), maker("Kringla", ["Cheesecake", "Cake med bær"]), maker("Vaffelen", ["Cake med eple"]), maker("Snurren", ["Cake med nøtt"]),
  maker("Annes Pølsemakeri", ["Medister"]), maker("Berits Pølsemakeri", ["Falukorv"]), maker("Slakterhjørnet", ["Fra eget pølsemakeri"]),
  // «tang»: a short word starts names of other kinds
  maker("Tangen Bakst", ["Lefse"]), maker("Tanghytta", ["Tang, tørket"]), maker("Fjæra", ["Tang"]), maker("Tanga Kiosk", ["Kaffekopp"]),
  // «juletre», «ull», «chips»: no name has them as a word
  maker("Juletregården", ["Epler"], "Lier", [59.7908, 10.2405]), maker("Granskogen", ["Juletre (edelgran)"]),
  maker("Ullandtunet", ["Kaffekopp"]), maker("Garnbua", ["Ullsokker"]), maker("Spinneriet", ["Ullgarn"]), maker("Vevstua", ["Ullpledd"]),
  maker("Chipsfabrikken", ["Potet"]), maker("Lofotfisk", ["Tørrfisk chips 30 g"]),
  // … and one near Bergen has it
  maker("Fanagran", ["Juletre"], "Bergen", [60.3, 5.33]),
  // «kake»: a word of four letters starts and ends names; the product, or the producer's own text, says that it is the goods
  maker("Kaka Kiosk", ["Kaffekopp"]), maker("Kakan Kiosk", ["Kaffekopp"]), maker("Kakefiesta", ["Kaffekopp"]), maker("Edens Kaker", ["Kaffekopp"]),
  maker("Kakemesteren", ["Kaffekopp"], "Lom", LOM, "Vi baker bryllupskake på bestilling."), maker("Konditoriet", ["Eplekake"]), maker("Sofies Hjørne", ["Kakemiks"]),
  // «gelato»: the name has the place too, and the position is another
  maker("Arktis Gelato — Bergen", ["Kaffekopp"]), maker("Isbua", ["Gelato"]), maker("Iskiosken", ["Gelato med bær"]), maker("Softisen", ["Gelato"]),
  // «korn» is common in names, and goods
  maker("Guldkornet", ["Kaffekopp"]), maker("Åkeren", ["Korn"]),
  // «solli»: only a producer nobody has vetted lists it
  maker("Solli Tun", ["Kaffekopp"]), maker("Uvettet", ["Eple solli", "Solli pære", "Solli most"]),
];

export async function runRfbSokVarerOgNavnTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
    fixtures.db.prepare("UPDATE agents SET is_vetted = 0 WHERE name = 'Uvettet'").run();
    const registry = (require("../services/marketplace-registry") as typeof import("../services/marketplace-registry")).marketplaceRegistry;
    registry._agentsCache = null;
    const { runSokSearch } = require("../services/rfb-sok-search") as typeof import("../services/rfb-sok-search");
    const a2aRouter = (require("./a2a") as any).default;
    const restRouter = (require("./marketplace") as any).default;
    const rest = async (q: string): Promise<{ names: string[]; note?: string }> => {
      const body = await call(restRouter, "GET", "/search", { q, limit: "30" });
      return { names: (body?.results ?? []).map((r: any) => r.agent.name), note: body?.note };
    };
    const tools = captureTools();
    const sok = async (q: string): Promise<string[]> =>
      (await runSokSearch({ q, coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false })).results.map((r: any) => r.agent.name);
    const mcp = async (query: string): Promise<string> => textOf(await tools.get("lokal_search")!({ query, limit: 10 }));
    const a2a = async (q: string): Promise<any> =>
      (await call(a2aRouter, "POST", "/a2a", {}, { jsonrpc: "2.0", method: "message/send", id: "v", params: { message: { role: "user", parts: [{ kind: "text", text: q }] } } }))
        ?.result?.artifacts?.[0]?.parts?.[0]?.data;
    /** The search page: first those named after the goods, then the others that list them; nobody else. */
    const goods = async (q: string, named: string[], others: string[], label: string) => {
      const got = await sok(q);
      same([got.slice(0, named.length).sort(), got.slice(named.length).sort()], [[...named].sort(), [...others].sort()], `${label} «${q}»`);
    };
    const name = async (q: string, want: string[], label: string) => same((await sok(q)).sort(), [...want].sort(), `${label} «${q}»`);

    // 1. Goods, also when they stand in a name
    await goods("mel", [], ["Kverna", "Stampa"], "1a: inside a name:");
    await goods("sjokolade", ["Fjell Sjokolade", "Sjokoladebrygga"], ["Kaféen", "Konfekten", "Bakstehuset"], "1b: a word of a name:");
    await goods("sopp", ["Topp Sopp AS — Stavanger", "Soppbua"], ["Myra", "Lia", "Hula"], "1c:");
    await goods("sopp Stavanger", ["Topp Sopp AS — Stavanger", "Soppbua"], ["Myra", "Lia", "Hula"], "1c: the place after the name is not the name:");
    await goods("juletre", ["Juletregården"], ["Granskogen", "Fanagran"], "1d: the start of a name:");
    await goods("chips", ["Chipsfabrikken"], ["Lofotfisk"], "1e: an amount after the goods:");
    await goods("ull", [], ["Garnbua", "Spinneriet", "Vevstua"], "1f: three products start with it:");
    await goods("korn", [], ["Åkeren"], "1g: a word common in names:");
    await goods("tang", ["Tanghytta"], ["Fjæra"], "1h: a short word, only those that have it:");
    await goods("god sjokolade", ["Fjell Sjokolade", "Sjokoladebrygga"], ["Kaféen", "Konfekten", "Bakstehuset"], "1i:");
    await goods("sjokolade Oslo", [], ["Kaféen", "Konfekten", "Bakstehuset"], "1j: at a place, those there:");

    same(((await a2a("juletre Lier"))?.agents ?? []).map((r: any) => r.agent.name), ["Juletregården"], "1k: nobody there lists it, one is named after it: «juletre Lier»");

    same(await sok("kake").then((got) => [got[0], got.slice(1, 3).sort(), got.slice(3).sort()]), ["Kakemesteren", ["Konditoriet", "Sofies Hjørne"], ["Edens Kaker", "Kakefiesta"]],
      "1l: a word of four letters in a name: first when the producer's own text has it, else last, and not when it is only the word with an ending: «kake»");

    // 1m: the goods and the place in one name: first, wherever its position is, and the assistants are told of it alone
    same([(await sok("gelato Bergen"))[0], [...namesIn(await mcp("gelato Bergen"))].map((s) => s.replace(/ — Kategoritreff.*/, "")), (await a2a("gelato Bergen"))?.agents?.map((r: any) => r.agent.name)],
      ["Arktis Gelato — Bergen", ["Arktis Gelato — Bergen"], ["Arktis Gelato — Bergen"]], "1m: «gelato Bergen»");

    // 1n: those near the place first, and the note counts them
    const near = await runSokSearch({ q: "juletre Bergen", coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false });
    same([near.results.map((r: any) => r.agent.name), near.geoDropped, near.nearCount], [["Fanagran", "Juletregården", "Granskogen"], true, 1], "1n: /sok «juletre Bergen»");
    const none = await runSokSearch({ q: "sopp Tromsø", coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false });
    same([none.results.length, none.geoDropped, none.nearCount], [5, true, 0], "1n: nobody near: «sopp Tromsø»");

    const other = await runSokSearch({ q: "Nordkvist gard Bergen", coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false });
    same([other.nameQuery, other.results.length > 0, other.geoDropped, other.nearCount], ["Nordkvist gard", true, true, 0], "1n: a neighbour with another name is no match: «Nordkvist gard Bergen»");

    // 1o: GET /api/marketplace/search has the page's answers
    for (const q of ["mel", "sjokolade", "sopp Stavanger", "kake", "gelato Bergen", "juletre Bergen", "sopp Tromsø", "solli", "topp sopp"]) same((await rest(q)).names, await sok(q), `1o: REST «${q}»`);
    same([(await rest("juletre Bergen")).note?.split(" / ")[0], (await rest("sopp Tromsø")).note?.split(" / ")[0], (await rest("sjokolade")).note],
      ["Bare 1 treff nær Bergen — utvidet til hele Norge.", "Ingen treff nær Tromsø — utvidet til hele Norge.", undefined], "1o: and says how many are near");
    const nobody = await rest("zzzqqx Bergen");
    same([nobody.names, nobody.note?.includes("«zzzqqx»")], [[], true], "1o: a word nobody has gives nobody, and says so");

    // 2. Names, as before
    await name("polar", ["Polar Røye"], "2a: no product ends in it:");
    await name("røtter", ["Røtter Butikk"], "2a: no product starts with it:");
    await name("pølsemakeri", ["Annes Pølsemakeri", "Berits Pølsemakeri"], "2b: more names than products:");
    await name("kolonial", ["Lom Kolonial"], "2b: one name and two products:");
    await name("solli", ["Solli Tun"], "2c: only a producer nobody has vetted lists it:");
    await name("avdem", ["Avdemsbua"], "2c: the products of the one named so do not count:");
    await name("cake", ["Cake Kafé"], "2c: a word the search knows, but not as goods:");
    await name("solli sopp", ["Solli Tun", "Soppbua", "Topp Sopp AS — Stavanger"], "2c: a name beside goods:");
    await name("topp sopp", ["Topp Sopp AS — Stavanger"], "2d: words that stand together in one name:");
    await name("fjell sjokolade", ["Fjell Sjokolade"], "2d:");
    await name("chipsfabrikken", ["Chipsfabrikken"], "2e:");

    // 3. The assistants are told who has the goods on the list
    const text = await mcp("sjokolade");
    same([...namesIn(text)].map((s) => s.replace(/ — Kategoritreff.*/, "")).sort(), ["Bakstehuset", "Fjell Sjokolade", "Kaféen", "Konfekten", "Sjokoladebrygga"], "3a: lokal_search has the same producers");
    same([...namesIn(text)].slice(0, 2).map((s) => s.replace(/ — Kategoritreff.*/, "")).sort(), ["Fjell Sjokolade", "Sjokoladebrygga"], "3a: in the search page's order, those named after it first");
    same(text.split("\n").filter((l) => l.includes("Kategoritreff /")).map((l) => l.includes("Fjell Sjokolade") && l.includes("«sjokolade» ikke oppført")), [true], "3a: and says that Fjell Sjokolade does not list it");
    const reasons = Object.fromEntries(((await a2a("sjokolade"))?.agents ?? []).map((r: any) => [r.agent.name, r.matchReasons[0]]));
    same([reasons["Fjell Sjokolade"], reasons["Sjokoladebrygga"], reasons["Kaféen"]], ["Navnetreff: «sjokolade» ikke oppført", "Produkter: Mørk sjokolade", "Produkter: Sjokolade 100 g"], "3b: A2A has the reasons");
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
  runRfbSokVarerOgNavnTests({ log: true }).then((r) => {
    console.log(`rfb-sok-varer-og-navn: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log("  FAIL " + f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
