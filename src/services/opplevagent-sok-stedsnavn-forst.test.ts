/**
 * opplevagent-sok-stedsnavn-forst.test.ts — a place name that is also a word,
 * first in the text and before an activity («Hol rafting»), a category the
 * text says no to («Oslo uten museum») and «familieferie» (A2A dev-request
 * 2026-12-28-opplevagent-sok-forstaar-sporsmalet, D7).
 *
 * Runs standalone (npx tsx src/services/opplevagent-sok-stedsnavn-forst.test.ts)
 * and from tests/test.ts. In-memory DB, own copy of the store in require.cache.
 */

import express from "express";
import * as http from "http";

export interface TestSummary { passed: number; failed: number; failures: string[] }

// [id, title, description, category, fylke, kommune, lat, lng]
type Row = [string, string, string | null, string | null, string, string, number, number];
const ROWS: Row[] = [
  ["hol", "Elvepadling og rafting", null, "adrenalin_action", "Buskerud", "Hol", 60.57, 8.30],
  ["geilo", "Skitur på Geilo", null, "vinter_sno", "Buskerud", "Hol", 60.53, 8.20],
  // The names as words, as the published texts have them.
  ["grane", "Rafting i elva", "Ei lakselv, stranda og kanskje hvaler", "adrenalin_action", "Nordland", "Grane", 65.5, 13.3],
  ["sjoa", "Rafting på Sjoa", null, "adrenalin_action", "Innlandet", "Sel", 61.68, 9.55],
  ["moss", "Klatring ved fjorden", null, "natur_friluft", "Østfold", "Moss", 59.43, 10.66],
  ["alta", "Klatring i nord", null, "natur_friluft", "Finnmark", "Alta", 69.97, 23.27],
  ["fly", "Flymuseum", null, "kultur_historie", "Rogaland", "Sola", 58.88, 5.63],
  ["oslo-m", "Bymuseet", null, "kultur_historie", "Oslo", "Oslo", 59.92, 10.70],
  ["oslo-k", "Kajakk i havna", null, "natur_friluft", "Oslo", "Oslo", 59.91, 10.73],
  ["oslo-x", "Byvandring", null, null, "Oslo", "Oslo", 59.91, 10.74],
  // Has every word of «ikke museum i Bergen» in its text.
  ["bergen-m", "Hansagården", "Ikke et vanlig museum i Bergen", "kultur_historie", "Vestland", "Bergen", 60.39, 5.32],
  ["bergen-f", "Fjordcruise", null, "sightseeing_transport", "Vestland", "Bergen", 60.39, 5.32],
  ["bergen-s", "Badstue ved kaia", null, "velvaere_spa", "Vestland", "Bergen", 60.39, 5.32],
  // All of Risør is in one category, and so is all of Agder; Fredrikstad is, but not Østfold.
  ["risor", "Kystmuseet", null, "kultur_historie", "Agder", "Risør", 58.72, 9.23],
  ["fred", "Festning med omvisning", null, "kultur_historie", "Østfold", "Fredrikstad", 59.21, 10.95],
];
const MUSEUMS = ROWS.filter((r) => r[3] === "kultur_historie").map((r) => r[0]);

export async function runOpplevagentSokStedsnavnForstTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  conversation.startConversation = (() => undefined) as any;
  let server: http.Server | undefined;
  let closeMcp: (() => Promise<void>) | undefined;
  try {
    const factory = require("../database/db-factory") as typeof import("../database/db-factory");
    factory.__resetDbFactoryForTesting();
    const db = factory.getDb("experiences");
    const store = require("./experience-store") as typeof import("./experience-store");
    const intent = require("./experiences-query-intent") as typeof import("./experiences-query-intent");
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

    /** The rows and the answer's text of one question, from each AI surface. */
    const all = async (q: string) => {
      const [r, m, a] = [await rest({ q }), await mcp.discover({ query: q }), await agent(q)];
      return [{ ids: ids(r).sort(), text: r.note ?? "", filter: r.query }, { ids: ids(m).sort(), text: m.summary, filter: m.filter_applied }, { ...a, ids: a.ids.sort() }];
    };
    const same = async (q: string, want: string[], label: string) => {
      const got = await all(q);
      eq(got.map((g) => g.ids), [want, want, want], `${label}: «${q}» in REST, MCP and A2A`);
      return got;
    };
    const read = (q: string) => { const { hasContent: _h, ...values } = intent.interpretDiscoverQuery(q); return values; };
    const LEFT_OUT = "Kategorien kultur_historie er utelatt. / The category kultur_historie is left out.";

    // ── D7-1: the name first, before an activity, is the place ──
    for (const [q, want, kommune] of [
      ["Hol rafting for nybegynnere", ["hol"], "Hol"], ["hol rafting", ["hol"], "Hol"], ["Moss klatring", ["moss"], "Moss"], ["moss klatring", ["moss"], "Moss"],
      ["sola museum", ["fly"], "Sola"], ["Sola museum", ["fly"], "Sola"], ["Hol familieferie med rafting", ["hol"], "Hol"],
    ] as const) {
      const got = await same(q, [...want], "D7-1");
      eq(got.map((g) => [g.filter.kommune, g.filter.weather]), [[kommune, undefined], [kommune, undefined], [kommune, undefined]], `D7-1b: … and the filter is ${kommune}, not sunshine`);
    }
    for (const q of ["Otta rafting", "otta rafting"]) await same(q, ["sjoa"], "D7-1c: a town that is no kommune, what is near it");
    eq(store.runOpplevagentSokTextSearch("hol rafting").rows.map((r) => r.id), ["hol"], "D7-1d: the website reads the same");

    // ── D7-2: read as before ──
    for (const [q, want] of [
      ["hvaler safari", { terms: ["hvaler"] }], ["Hvaler safari", { terms: ["hvaler"] }],
      ["i sola", { weather: "clear" }], ["sola", { weather: "clear" }], ["museum i sola", { category: "kultur_historie", weather: "clear" }],
      ["gå på ski", { terms: ["gå", "ski"] }], ["en time i kajakk", { terms: ["kajakk"] }], ["time i kajakk", { terms: ["kajakk"] }],
      ["lakselv fiske", { terms: ["lakselv", "fiske"] }], ["Lakselv fiske", { terms: ["lakselv", "fiske"] }],
      ["stranda kajakk", { terms: ["stranda", "kajakk"] }], ["sola skinner på museum", { weather: "clear", category: "kultur_historie", terms: ["skinner"] }],
      ["moss", { terms: ["moss"] }], ["hol i veggen", { terms: ["hol", "veggen"] }], ["hol vinter", { season: "winter", terms: ["hol"] }],
      ["hol rafting Oslo", { kommune: "Oslo", terms: ["hol", "rafting"] }], ["rafting hol", { terms: ["rafting", "hol"] }],
    ] as const) eq(read(q), want, `D7-2: «${q}» is read as before`);

    // ── D7-3: a category the text says no to ──
    for (const [q, want] of [
      ["Oslo uten museum", ["oslo-k", "oslo-x"]], ["ikke museum i Bergen", ["bergen-f", "bergen-s"]], ["no museums in Oslo", ["oslo-k", "oslo-x"]],
      ["Oslo without museums", ["oslo-k", "oslo-x"]], ["kajakk i Oslo, ikke museum", ["oslo-k"]], ["Hol uten museum", ["geilo", "hol"]],
      ["no museums", ROWS.map((r) => r[0]).filter((id) => !MUSEUMS.includes(id)).sort()],
    ] as const) {
      const got = await same(q, [...want], "D7-3");
      eq(got.map((g) => g.text.includes(LEFT_OUT)), [true, true, true], "D7-3b: … and every answer says what is left out");
    }
    eq([(await rest({ q: "Oslo uten museum" })).total, (await rest({ q: "Oslo uten museum", limit: "1" })).total], [2, 2], "D7-3c: the total is without them too");
    // Everything in the kommune is left out: the rest of the fylke, or nothing, never a museum.
    const elsewhere = await all("Fredrikstad uten museum");
    eq(elsewhere.map((g) => [g.ids, g.text.includes("Det finnes ikke noe annet i Fredrikstad."), g.text.includes("There is nothing else in Fredrikstad.")]), Array(3).fill([["moss"], true, true]), "D7-3d: a kommune with nothing else says so, and gives the rest of its fylke");
    for (const q of ["Risør uten museum", "sommer i Risør uten museum", "kajakk i Risør uten museum", "Agder uten museum"]) {
      const place = q.includes("Agder") ? "Agder" : "Risør";
      const got = await all(q);
      eq(got.map((g) => [g.ids, g.text.includes(`Det finnes ikke noe annet i ${place}.`)]), Array(3).fill([[], true]), `D7-3e: «${q}» finds nothing, and never lets go of what was left out`);
    }
    // Every wish let go of: the ones left out stay out on every path.
    for (const q of ["Oslo uten museum om vinteren når det regner", "zzqqx i Oslo uten museum", "hundekjøring i Oslo uten museum", "Sandvika uten museum", "Geilo uten museum", "no museums zzqqx", "alt unntatt kajakk i Oslo, ikke museum", "badstue uten museum", "vi reiser fra Bergen til Oslo, ikke museum"]) {
      eq((await all(q)).map((g) => [g.ids.filter((id) => MUSEUMS.includes(id)), g.text.includes("kultur_historie er utelatt.")]), Array(3).fill([[], true]), `D7-3f: «${q}» shows no museum and says so`);
    }
    eq((await all("no museums zzqqx")).map((g) => g.ids), [[], [], []], "D7-3g: what is left out is no search on its own: words nobody has still give nothing");
    eq([read("Oslo uten museum og spa").not_categories, read("uten museum og kajakk").not_categories, read("museum i Oslo, ikke kultur"), read("Oslo uten museum, spa")],
      [["kultur_historie", "velvaere_spa"], ["kultur_historie"], { not_categories: ["kultur_historie"], kommune: "Oslo" }, { not_categories: ["kultur_historie"], kommune: "Oslo", category: "velvaere_spa" }], "D7-3h: one joined with «og» is left out too, and what is left out is never the category");
    eq((await agent("Oslo uten gårdssalg")).ids.sort(), ["oslo-k", "oslo-m", "oslo-x"], "D7-3i: A2A does not answer «uten gårdssalg» with the producers");
    eq((await agent("friluft i Oslo")).filter.indoor_outdoor, "outdoor", "D7-3j: «friluft» is the outdoors for A2A");
    eq((await agent("Oslo uten friluft")).filter, { not_categories: ["natur_friluft"], kommune: "Oslo" }, "D7-3k: … but not «uten friluft»");
    for (const q of ["Oslo uten museum", "ikke museum i Bergen", "no museums"]) eq(store.runOpplevagentSokTextSearch(q).rows.filter((r) => MUSEUMS.includes(r.id ?? "")).length, 0, `D7-3l: nor does the website show museums for «${q}»`);

    // The category as a parameter wins, and nothing else sets what is left out.
    const given = await rest({ category: "kultur_historie", q: "Oslo uten museum" });
    eq([ids(given), given.query, given.note], [["oslo-m"], { kommune: "Oslo", category: "kultur_historie" }, undefined], "D7-3m: REST with a category as a parameter leaves nothing out");
    const mGiven = await mcp.discover({ category: "kultur_historie", query: "Oslo uten museum" });
    eq([ids(mGiven), mGiven.filter_applied.not_categories, /utelatt/.test(mGiven.summary)], [["oslo-m"], undefined, false], "D7-3n: so does MCP");
    eq(ids(await rest({ kommune: "Oslo", not_categories: "kultur_historie" })).includes("oslo-m"), true, "D7-3o: it is no parameter of the API");
    eq(ids(await rest({ kommune: "Oslo", q: "uten museum" })).sort(), ["oslo-k", "oslo-x"], "D7-3p: beside a place as a parameter it is left out");

    // No category is said no to here.
    for (const q of ["ikke bare museum", "uten bil i Oslo", "Oslo uten transport", "museum uten kø", "ikke. museum", "Is it far? No, museum in Oslo", "no winter", "ikke dyr tur i Oslo"]) {
      eq([intent.leftOutCategories(q), read(q).not_categories], [{ categories: [], rest: q }, undefined], `D7-3q: «${q}» leaves nothing out`);
    }
    eq(read("ikke bare museum").category, "kultur_historie", "D7-3r: «ikke bare museum» still asks for museums");

    // ── D7-4: «familieferie» says who comes along ──
    for (const word of ["familieferie", "familieferien"]) {
      const [a, b] = [await all(`${word} på Geilo`), await all("ferie på Geilo")];
      eq([JSON.stringify(a), a[0].ids], [JSON.stringify(b), ["geilo"]], `D7-4: «${word} på Geilo» is answered as «ferie på Geilo»`);
    }

    // ── D7-5: every other question ──
    for (const [q, want] of [
      ["museum i Oslo", { category: "kultur_historie", kommune: "Oslo", ids: ["oslo-m"] }], ["kajakk i Oslo", { kommune: "Oslo", text_terms: ["kajakk"], ids: ["oslo-k"] }],
      ["Oslo", { kommune: "Oslo", ids: ["oslo-k", "oslo-m", "oslo-x"] }], ["klatring i Moss", { kommune: "Moss", text_terms: ["klatring"], ids: ["moss"] }],
    ] as const) {
      const { ids: found, ...filter } = want as { ids: string[] };
      const [r, m, a] = await same(q, [...found], "D7-5");
      const keys = (o: object) => Object.entries(o).filter(([, v]) => v !== undefined).sort();
      eq([keys(r.filter), keys(m.filter), keys(a.filter)], Array(3).fill(keys(filter)), "D7-5b: … with the filter it had");
      eq([r.text, m.text, a.text], ["", ...Array(2).fill(`Fant ${found.length} opplevelse(r). / Found ${found.length} experience(s).`)], "D7-5c: … and no more text than before");
    }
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
  runOpplevagentSokStedsnavnForstTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  }).catch((e) => { console.error(e); process.exit(1); });
}
