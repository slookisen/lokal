/**
 * opplevagent-sok-korte-stedsnavn.test.ts — a kommune in the text is the place,
 * not the letters inside other words («Råde» in «området»), and a search word
 * beside a structured place is not dropped without a word (A2A dev-request
 * 2026-12-28-opplevagent-sok-forstaar-sporsmalet, D5 and D6).
 *
 * Runs standalone (npx tsx src/services/opplevagent-sok-korte-stedsnavn.test.ts)
 * and from tests/test.ts. In-memory DB, own copy of the store in require.cache.
 */

import express from "express";
import * as http from "http";

export interface TestSummary { passed: number; failed: number; failures: string[] }

// [id, title, description, category, fylke, kommune, lat, lng]
type Row = [string, string, string | null, string, string, string, number | null, number | null];
const ROWS: Row[] = [
  // The names inside other words: området, Kirkenes, Nesaksla, Stavanger, flåte, fiskestangen, boken, hjemmet/heimen.
  ["voss", "Gondol på Voss", "Utsikt over hele området", "natur_friluft", "Vestland", "Voss", 60.63, 6.42],
  ["romsdal", "Gondol til Nesaksla", null, "sightseeing_transport", "Møre og Romsdal", "Rauma", 62.57, 7.69],
  ["preik", "Fjordtur fra Stavanger", "Flåte på fjorden, med fiskestangen klar", "sightseeing_transport", "Rogaland", "Stavanger", 58.97, 5.73],
  ["verk", "Jernverksmuseum på Nes verk", "Høyt oppe på åsen", "kultur_historie", "Agder", "Tvedestrand", 58.62, 8.93],
  ["oslo1", "Bymuseet", null, "kultur_historie", "Oslo", "Oslo", 59.92, 10.70],
  ["oslo2", "Kajakk i havna", null, "natur_friluft", "Oslo", "Oslo", 59.91, 10.73],
  ["fred", "Festning med omvisning", null, "kultur_historie", "Østfold", "Fredrikstad", 59.21, 10.95],
  ["bodo", "Tur til Saltstraumen", null, "natur_friluft", "Nordland", "Bodø", 67.28, 14.40],
  ["alta", "Hundekjøring i Alta", null, "vinter_sno", "Finnmark", "Alta", 69.97, 23.27],
  ["whale", "Hvalsafari i Tromsø", null, "dyreliv_safari", "Troms", "Tromsø", 69.65, 18.95],
  ["beito", "Topptur ved Beitostølen", null, "natur_friluft", "Innlandet", "Øystre Slidre", 61.25, 8.91],
  ["vaga", "Fottur over eggen", "En lang dag i høyfjellet", "natur_friluft", "Innlandet", "Vågå", 61.87, 9.10],
  ["sigdal", "Fjellstue i Sigdal", "Ligger i Sigdal kommune", "overnatting_opplevelse", "Buskerud", "Modum", 59.96, 9.98],
  ["strand", "Bad på Bore strand", null, "natur_friluft", "Rogaland", "Klepp", 58.80, 5.55],
];

export async function runOpplevagentSokKorteStedsnavnTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0, failed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string): void => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; if (log) console.log(`  ✓ ${label}`); return; }
    failed++;
    failures.push(`✗ ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
    if (log) console.log("  " + failures[failures.length - 1]);
  };

  const prevPath = process.env.EXPERIENCES_DB_PATH;
  process.env.EXPERIENCES_DB_PATH = ":memory:";
  const restore = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
    require.resolve("../database/db-factory"), require.resolve("./experience-store"), require.resolve("./experiences-query-intent"),
    require.resolve("../routes/opplevelser"), require.resolve("../routes/experiences-a2a"), require.resolve("../routes/experiences-mcp"),
  ]);
  // discover_experiences logs each call; this suite has no conversations table.
  const conversation = (require("./conversation-service") as typeof import("./conversation-service")).conversationService;
  const realStartConversation = conversation.startConversation;
  const logged: string[] = [];
  conversation.startConversation = ((...args: unknown[]) => { logged.push(JSON.stringify(args)); return undefined; }) as any;
  let server: http.Server | undefined;
  let closeMcp: (() => Promise<void>) | undefined;
  try {
    const factory = require("../database/db-factory") as typeof import("../database/db-factory");
    factory.__resetDbFactoryForTesting();
    const db = factory.getDb("experiences");
    const store = require("./experience-store") as typeof import("./experience-store");
    const intent = require("./experiences-query-intent") as typeof import("./experiences-query-intent");
    const { kommuner2024 } = require("./norway-postnummer") as typeof import("./norway-postnummer");
    const ins = db.prepare(`INSERT INTO experiences (id, slug, title, description, category, fylke, kommune, loc_lat, loc_lon, geo_precision, confidence, verification_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'address', 'high', 'verified')`);
    for (const [id, ...rest] of ROWS) ins.run(id, id, ...rest);

    const app = express();
    app.use(express.json());
    app.use("/api/opplevelser", (require("../routes/opplevelser") as typeof import("../routes/opplevelser")).default);
    app.use("/", (require("../routes/experiences-a2a") as typeof import("../routes/experiences-a2a")).default);
    server = http.createServer(app);
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const rest = async (params: Record<string, string>): Promise<any> =>
      (await fetch(`${base}/api/opplevelser/discover?${new URLSearchParams(params)}`, { headers: { host: "opplevagent.no" } })).json();
    const agent = async (text: string): Promise<{ ids: string[]; text: string; filter: any }> => {
      const r = await fetch(`${base}/a2a`, { method: "POST", headers: { host: "opplevagent.no", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", parts: [{ kind: "text", text }] } } }) });
      const { result } = (await r.json()) as any;
      return { ids: result.artifacts[1].parts[0].data.experiences.map((e: any) => e.id), text: result.artifacts[0].parts[0].text, filter: result.metadata.filter };
    };
    const { openOpplevagentMcpSession } = require("../routes/opplevagent-mcp-query-intent.test") as typeof import("../routes/opplevagent-mcp-query-intent.test");
    const mcp = await openOpplevagentMcpSession(require("../routes/experiences-mcp") as typeof import("../routes/experiences-mcp"));
    closeMcp = mcp.close;
    const ids = (r: any): string[] => (r.results ?? r.experiences).map((e: any) => e.id);

    // ── D5-1: the place, not the letters, the same on every AI surface ──
    for (const [q, want] of [
      ["opplevelser i Råde", ["fred"]], ["opplevelser i Nes", ["oslo2", "oslo1"]], ["opplevelser i Vang", ["beito"]],
      ["opplevelser i råde", ["fred"]], ["Råde", ["fred"]], ["Nes kommune", ["oslo2", "oslo1"]], ["things to do in Vang", ["beito"]],
    ] as const) {
      const [r, m, a] = [await rest({ q }), await mcp.discover({ query: q }), await agent(q)];
      const sorted = [...want].sort();
      eq([ids(r).sort(), ids(m).sort(), a.ids.sort()], [sorted, sorted, sorted], `D5-1: «${q}» is what is near the place, in REST, MCP and A2A`);
    }
    eq([ids(await rest({ q: "kajakk i Råde" })), ids(await rest({ q: "Råde kajakk" }))], [["oslo2"], ["oslo2"]], "D5-1b: with an activity, the nearest of that activity");
    const lookedAt = await rest({ q: "opplevelser i Stange" });
    eq([ids(lookedAt).sort(), lookedAt.query.kommune, lookedAt.relaxed_filters], [["beito", "vaga"], "Stange", ["kommune→fylke"]], "D5-1c: a kommune the gazetteer knows by its fylke is no «fiskestangen»");

    for (const q of ["opplevelser i Ås", "Ås"]) {
      const [r, m, a] = [await rest({ q }), await mcp.discover({ query: q }), await agent(q)];
      eq([r.query.radius_km, r.count > 0, ids(m).sort(), a.ids.sort()], [50, true, ids(r).sort(), ids(r).sort()], `D5-1d: «${q}», known by its fylke, is what is near it when something is, on every surface`);
    }

    // ── D5-2: nothing within 50 km: the fylke, and it is said ──
    for (const [place, fylke, want] of [["Røst", "Nordland", ["bodo"]], ["Gamvik", "Finnmark", ["alta"]]] as const) {
      const q = `opplevelser i ${place}`;
      const [r, m, a] = [await rest({ q }), await mcp.discover({ query: q }), await agent(q)];
      eq([ids(r), ids(m), a.ids], [want, want, want], `D5-2: «${q}» is the rest of ${fylke}`);
      const said = `Ingen treff i ${place}. Her er det som finnes ellers i ${fylke}. / No matches in ${place}. These are from the rest of ${fylke}.`;
      eq([r.note.includes(said), m.summary.includes(said), a.text.includes(said)], [true, true, true], `D5-2b: … and every answer says that ${place} has none`);
      eq([r.total, r.relaxed_filters, r.query_interpretation], [want.length, ["kommune→fylke"], { source: "query", kommune: place }], "D5-2c: … as kommune= does");
    }
    const shared = await rest({ q: "opplevelser i Herøy" });
    eq(shared.results.every((e: any) => e.fylke === "Nordland" || e.fylke === "Møre og Romsdal"), true, "D5-2d: a name two kommuner share stays in one of their fylker");
    eq(ids(await rest({ q: "hundekjøring i Røst" })), ["alta"], "D5-2e: with an activity it is still the nearest of it");

    // ── D5-3: ordinary words are no places («hol rafting» is the place since D7: opplevagent-sok-stedsnavn-forst.test.ts) ──
    const read = (q: string) => { const { near, kommune, fylke, terms } = intent.interpretDiscoverQuery(q); return { place: near?.name ?? kommune ?? fylke, terms }; };
    for (const [q, want] of [
      ["gå på ski", { terms: ["gå", "ski"] }], ["en time i kajakk", { terms: ["kajakk"] }], ["strand", { terms: ["strand"] }], ["bore strand", { terms: ["bore", "strand"] }],
      ["hol rafting", { place: "Buskerud", terms: ["hol", "rafting"] }], ["Sigdal", { terms: ["sigdal"] }], ["fjellstue i Sigdal", { terms: ["fjellstue", "sigdal"] }],
      ["Nes verk", { terms: ["nes", "verk"] }], ["på Nes Verk", { terms: ["nes", "verk"] }], ["nes", { terms: ["nes"] }], ["fisk med stang fra flåte", { terms: ["fisk", "stang", "flåte"] }],
      ["ål", { terms: ["ål"] }],
    ] as const) eq(read(q), want, `D5-3: «${q}» is read as before`);
    eq(ids(await rest({ q: "Sigdal" })), ["sigdal"], "D5-3b: a name an experience has as a word of its own is still a search word");
    eq([store.placeNameInPublishedTexts("Råde"), store.placeNameInPublishedTexts("Nes"), store.placeNameInPublishedTexts("Sigdal"), store.placeNameInPublishedTexts("Lærdal")],
      [{ word: false, inside: true }, { word: true, inside: true }, { word: true, inside: false }, { word: false, inside: false }], "D5-3c: a word of its own, or inside others");

    // ── D5-4: every kommune in the register ──
    const letters = (s: string) => s.toLowerCase();
    const wrong: string[] = [], empty: string[] = [];
    for (const { kommune } of kommuner2024()) {
      const r = await rest({ q: `opplevelser i ${kommune}`, limit: "100" });
      const asWord = new RegExp(`(?<![\\p{L}\\p{N}])${letters(kommune)}s?(?![\\p{L}\\p{N}])`, "u");
      if (r.query.text_terms && !r.relaxed_filters) {
        for (const e of r.results) {
          const row = ROWS.find((x) => x[0] === e.id)!;
          if (!asWord.test(letters(`${row[1]} ${row[2] ?? ""}`))) wrong.push(`${kommune}: ${e.id}`);
        }
      }
      if (r.count === 0 && ROWS.some((x) => x[4] === r.query.fylke)) empty.push(kommune);
    }
    eq([kommuner2024().length > 350, wrong, empty], [true, [], []], "D5-4: no kommune gives a hit only because its name is a part of another word");

    // ── D6: a search word beside a structured place ──
    const [plain, asked, mPlain, mAsked] = [await rest({ kommune: "Oslo" }), await rest({ kommune: "Oslo", q: "hvalsafari" }), await mcp.discover({ kommune: "Oslo" }), await mcp.discover({ kommune: "Oslo", query: "hvalsafari" })];
    const none = "Ingen av treffene har «hvalsafari». / None of the matches has «hvalsafari».";
    eq([ids(asked), asked.total, asked.query, asked.query_interpretation, asked.note], [ids(plain), plain.total, plain.query, undefined, none], "D6-1: REST gives the same hits, and says that none of them has the word");
    eq([ids(mAsked), mAsked.filter_applied, mAsked.query_interpretation, mAsked.summary], [ids(mPlain), mPlain.filter_applied, undefined, `${mPlain.summary} ${none}`], "D6-1b: so does MCP");
    eq(logged.some((l) => /hvalsafari/.test(l)), false, "D6-1c: the word is not logged");
    eq((await rest({ kommune: "Oslo", q: "kajakk", limit: "1" })).note, "Søket er ikke begrenset til «kajakk». / The search is not limited to «kajakk».", "D6-1d: a word some of them have, also when it is not on this page, is said not to be used");
    eq((await rest({ category: "kultur_historie", q: "hvalsafari i Oslo" })).note, none, "D6-1e: the same beside a category");
    for (const q of ["ting å gjøre", "Oslo", "ting å gjøre i Oslo", "Bergen", "what can we do in Oslo", "Oslo kommune"]) {
      const { query: _q1, ...with_ } = await rest({ kommune: "Oslo", q }), { query: _q2, ...without } = plain;
      eq(JSON.stringify(with_), JSON.stringify(without), `D6-2: REST «${q}» leaves no word over: the answer is unchanged`);
      eq(JSON.stringify(await mcp.discover({ kommune: "Oslo", query: q })), JSON.stringify(mPlain), `D6-2: MCP «${q}» too`);
    }
    // A kommune only the catalogue has (in no text here), in small letters or without a preposition: no false «none has it».
    for (const [params, q] of [[{ fylke: "Innlandet" }, "aktiviteter i vågå"], [{ fylke: "Innlandet" }, "Vågå"], [{ category: "natur_friluft" }, "Vågå fottur"]] as const) {
      const [r, m] = [await rest({ ...params, q }), await mcp.discover({ ...params, query: q })];
      eq([ids(r).includes("vaga"), /vågå/i.test(r.note ?? ""), /vågå/i.test(m.summary)], [true, false, false], `D6-4: ${JSON.stringify(params)} «${q}» says nothing of the kommune's name`);
    }
    eq(intent.unusedSearchWords("hvalsafari vågå", { fylke: "Innlandet" }), ["hvalsafari"], "D6-4b: the activity beside it is still named");
    const talk = "vi er fire venner som skal feire bryllupsdag og ønsker noe spesielt med god utsikt og hvalsafari";
    eq(intent.unusedSearchWords(talk, { kommune: "Oslo" }), ["hvalsafari"], "D6-3: of a conversation only the activity is named");
    eq([intent.unusedSearchWords("hvalsafari", {}), intent.unusedSearchWords("flying in from London", { kommune: "Oslo" }), intent.unusedSearchWords("Hammerfest", { fylke: "Finnmark" })], [[], [], []], "D6-3b: nothing without a parameter, and no place names");
  } finally {
    if (closeMcp) await closeMcp();
    if (server) await new Promise<void>((r) => { (server as any).closeAllConnections?.(); server!.close(() => r()); });
    conversation.startConversation = realStartConversation;
    restore();
    if (prevPath === undefined) delete process.env.EXPERIENCES_DB_PATH; else process.env.EXPERIENCES_DB_PATH = prevPath;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOpplevagentSokKorteStedsnavnTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  }).catch((e) => { console.error(e); process.exit(1); });
}
