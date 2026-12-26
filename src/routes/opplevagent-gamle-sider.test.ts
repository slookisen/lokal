/**
 * opplevagent-gamle-sider.test.ts — A2A dev-request 2026-12-26-opplevagent-
 * gamle-sider-nytt-design-og-videresending, G1: old addresses that lead to the
 * new page, with the site's own routers, in one process.
 *
 *   g1  off, whatever the switch is set to: the old pages, lists, counts and
 *       answers as they are, and the rule for what is shown is the published one.
 *   g2  on: a producer's old pages answer 301 to the profile, tied by the
 *       provider's id: by address, by id, for a row merged into another, for one
 *       that is no longer published, with the request's own query.
 *   g3  on: none of them is in a list, a count, the sitemap, the API, MCP or A2A,
 *       nor along a route, and everything else is where it was.
 *   g4  a place whose published experiences all have a profile leads there, in one
 *       step also from English; one with others keeps its page, and an unknown one
 *       is still a 404.
 *   g5  the old list leads to the doors, and the old form to the form on the
 *       profile, only while those are open; what went wrong with a form is
 *       still told.
 *   g6  the click links keep working, and a hidden producer opens nothing.
 *
 * Own :memory: database, files packed into a folder of its own, a loopback
 * server. Sets and restores the switches.
 *
 * Exported runOpplevagentGamleSiderTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-gamle-sider.test.ts
 */
import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "OPPLEVAGENT_GAMLE_SIDER_VIDERE_ENABLED";
const FORSIDE = "OPPLEVAGENT_FORSIDE_V3_ENABLED";
const PROFIL = "OPPLEVAGENT_PROFIL_V2_ENABLED";
const UUID = "11111111-2222-4333-8444-555555555555";
const ENV_KEYS = [
  FLAG, FORSIDE, PROFIL, "OPPLEVAGENT_FOR_PRODUSENTER_ENABLED", "OPPLEVAGENT_HANDVERKSFILM_ENABLED", "OPPLEVAGENT_FORSIDE_V2_ENABLED",
  "OPPLEVAGENT_LANG_SWITCHER_ENABLED", "EXPERIENCES_DB_PATH", "ENABLE_EXPERIENCES", "BOOKING_DISPATCH_ENABLED", "DB_PATH", "PRODUKT_BY_MIN_EXPERIENCES",
];

interface Svar { status: number; to: string; headers: http.IncomingHttpHeaders; body: string }

export async function runOpplevagentGamleSiderTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); return; }
    failed++;
    const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`;
    failures.push(msg);
    if (log) console.info(`  ${msg}`);
  };

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  // Modules of its own, on a database of its own, as in opplevagent-bankpaa.test.ts.
  const src = path.join(__dirname, "..") + path.sep;
  const loaded = Object.keys(require.cache).filter((k) => k.startsWith(src)).map((k) => [k, require.cache[k]] as const);
  const forget = () => { for (const k of Object.keys(require.cache)) if (k.startsWith(src)) delete require.cache[k]; };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "oa-gamle-"));
  const prevLog = console.log;
  let server: http.Server | null = null;
  let dbFactory: typeof import("../database/db-factory") | null = null;
  let filer: typeof import("../services/opplevagent-bankpaa-filer") | null = null;
  try {
    forget();
    for (const k of ENV_KEYS) setEnv(k, null);
    setEnv("DB_PATH", ":memory:");
    dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    filer = require("../services/opplevagent-bankpaa-filer") as typeof import("../services/opplevagent-bankpaa-filer");
    if (!log) console.log = () => { /* silence route chatter */ };
    setEnv("EXPERIENCES_DB_PATH", ":memory:");
    setEnv("ENABLE_EXPERIENCES", "1");
    setEnv("BOOKING_DISPATCH_ENABLED", "true");
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* loaded already */ }
    dbFactory.__resetDbFactoryForTesting();
    const db = dbFactory.getDb("experiences");
    const provider = db.prepare(
      `INSERT INTO experience_providers (id, navn, vertical, fylke, kommune, producer_type, booking_live, catalog_hidden, brreg_active, slug, epost,
         hjemmeside, enrichment_state, verification_status, source, confidence)
       VALUES (@id, @navn, 'experiences', 'Vestland', @kommune, @type, @live, @hidden, 1, @slug, @epost, @side, 'raw', 'pending_verify', 'test-fixture', 'medium')`);
    const p = (id: string, navn: string, slug: string, o: Record<string, unknown> = {}) =>
      provider.run({ id, navn, slug, kommune: "Voss", type: null, live: null, hidden: null, epost: null, side: `https://${id}.example.no`, ...o });
    p("p-bryggeri", "Fossen Bryggeri", "fossen-bryggeri", { type: "bryggeri", live: 1, epost: "post@fossen.example.no" });
    p("p-sideri", "Tunet Sideri", "tunet-sideri", { type: "cideri", kommune: "Fitjar" });
    p(UUID, "Nord Bryggeri", "nord-bryggeri", { type: "bryggeri", kommune: "Sveio" });
    p("p-to-b", "Sør Bryggeri", "sor-bryggeri", { type: "bryggeri", kommune: "Sveio" });
    p("p-skjult", "Skjult Bryggeri", "skjult-bryggeri", { type: "bryggeri", hidden: 1 });
    p("p-mjod", "Honninghuset", "honninghuset", { type: "mjøderi", kommune: "Ulvik" }); // the fifth: from here on the catalogue stands in the sitemap
    p("p-guide", "Fjellguiden", "fjellguiden");
    // The same name as the brewery, and no producer of drinks: a name ties nothing.
    p("p-navnebror", "Fossen Bryggeri", "fossen-bryggeri-kafe");
    const exp = db.prepare(
      `INSERT INTO experiences (id, title, category, kommune, fylke, provider_id, slug, description, booking_url, canonical_id, verification_status)
       VALUES (@id, @title, @category, @kommune, 'Vestland', @provider, @slug, @text, @url, @canonical, @status)`);
    const e = (id: string, title: string, slug: string, prov: string, o: Record<string, unknown> = {}) => exp.run({
      id, title, slug, provider: prov, category: "mat_drikke", kommune: "Voss", url: `https://${prov}.example.no/tur`, canonical: null, status: "verified",
      text: `${title}. En lang nok beskrivelse av stedet, hva gjesten får se, hvor lenge det varer og hvordan man kommer dit fra sentrum.`, ...o,
    });
    e("e-dobbel", "Omvisning i kjelleren", "omvisning-i-kjelleren", "p-bryggeri");
    e("e-slatt", "Omvisning i kjeller", "omvisning-i-kjeller", "p-guide", { canonical: "e-dobbel" });
    e("e-karantene", "Åpen torsdag", "apen-torsdag", "p-bryggeri", { status: "needs_review" });
    e("e-fitjar", "Gardsutsalet", "gardsutsalet", "p-sideri", { kommune: "Fitjar" });
    e("e-sveio-a", "Utsalg nord", "utsalg-nord", UUID, { kommune: "Sveio" });
    e("e-sveio-b", "Utsalg sør", "utsalg-sor", "p-to-b", { kommune: "Sveio" });
    e("e-skjult", "Skjult omvisning", "skjult-omvisning", "p-skjult");
    e("e-tur", "Fottur med guide", "fottur-med-guide", "p-guide", { category: "natur_friluft" });
    e("e-tur2", "Klatring med guide", "klatring-med-guide", "p-guide", { category: "natur_friluft" });
    e("e-aldri", "Aldri publisert", "aldri-publisert", "p-bryggeri", { kommune: "Modalen", status: "needs_review" });
    e("e-kafe", "Lunsj ved fossen", "lunsj-ved-fossen", "p-navnebror");
    e("e-kafe2", "Bakekurs ved fossen", "bakekurs-ved-fossen", "p-navnebror", { kommune: "Stord" });
    db.prepare("INSERT INTO experiences (id, title, category, kommune, fylke, slug, description, verification_status) VALUES ('e-uten', 'Nasjonal turistveg', 'natur_friluft', 'Voss', 'Vestland', 'nasjonal-turistveg', 'En vei med utsikt over fjorden, åpen for alle hele sommeren, med rasteplasser underveis.', 'verified')").run();

    db.prepare("UPDATE experiences SET confidence = 'high', loc_lat = 60.63, loc_lon = 6.42, geo_precision = 'address'").run();
    db.prepare("UPDATE experiences SET group_min = 4 WHERE id = 'e-dobbel'").run(); // the only one with a size of group

    const { buildBankpaa } = require("../bankpaa/build.js") as { buildBankpaa: (out: string) => unknown };
    buildBankpaa(folder);
    filer.__setBankpaaDirForTesting(folder);

    const app = express();
    app.set("trust proxy", 1);
    app.use((req: any, _res, next) => {
      req.lang = /^\/en(\/|$)/.test(req.path) ? "en" : "no";
      if (req.lang === "en") req.url = req.url.replace(/^\/en\/?/, "/");
      next();
    });
    app.use(express.json());
    app.use("/api/opplevelser", (require("./opplevelser") as typeof import("./opplevelser")).default as any);
    app.use((req, res, next) => (/^\/mcp(\/|$)/.test(req.path) ? (require("./experiences-mcp") as typeof import("./experiences-mcp")).default(req, res, next) : next()));
    app.use((require("./experiences-a2a") as typeof import("./experiences-a2a")).default as any);
    app.use((require("./experiences-seo") as typeof import("./experiences-seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    let asked = 0; // a new caller for every ten requests: the limits per address are not what is tested here
    const net = `100.${64 + Math.floor(Math.random() * 64)}`;
    const ask = (address: string, o: { json?: unknown; form?: string; headers?: Record<string, string> } = {}) => new Promise<Svar>((resolve, reject) => {
      const data = o.form ?? (o.json === undefined ? null : JSON.stringify(o.json));
      const req = http.request({
        host: "127.0.0.1", port, path: address, agent: false, method: data === null ? "GET" : "POST",
        headers: {
          Host: "opplevagent.no", Accept: "*/*", "User-Agent": "gamle-sider-test", "X-Forwarded-For": `${net}.${Math.floor(asked / 2500) % 250}.${1 + Math.floor(asked++ / 10) % 250}`, "Accept-Language": "nb",
          ...(data === null ? {} : { "Content-Type": o.form ? "application/x-www-form-urlencoded" : "application/json", "Content-Length": Buffer.byteLength(data) }), ...o.headers,
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, to: String(res.headers.location ?? ""), headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(data ?? undefined);
    });
    const seo = require("./experiences-seo") as typeof import("./experiences-seo");
    const sitemap = async (): Promise<string[]> => {
      seo.__resetExperiencesSitemapCacheForTesting();
      return [...(await ask("/sitemap.xml")).body.matchAll(/<loc>https?:\/\/[^/<]+([^<]*)<\/loc>/g)].map((m) => decodeURIComponent(m[1]));
    };
    const mcp = async (name: string, args: unknown): Promise<string> => {
      const accept = { Accept: "application/json, text/event-stream" };
      const init = await ask("/mcp", { json: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, headers: accept });
      return (await ask("/mcp", { json: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, headers: { ...accept, "mcp-session-id": String(init.headers["mcp-session-id"] ?? ""), "mcp-protocol-version": "2025-06-18" } })).body;
    };
    const a2a = async (text: string) => (await ask("/a2a", { json: { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", messageId: "m1", parts: [{ kind: "text", text }] } } } })).body;
    const lists = ["/opplevelser", "/kategori/mat_drikke", "/fylke/Vestland", "/kommune/Voss", "/sok?q=omvisning", "/sok?q=utsalg", "/", "/en"];
    const store = require("../services/experience-store") as typeof import("../services/experience-store");
    const gamle = require("../services/opplevagent-gamle-sider") as typeof import("../services/opplevagent-gamle-sider");
    const profil = (slug: string) => `/kategori/gardssalg/produsent/${slug}`;
    const doubles = ["omvisning-i-kjelleren", "gardsutsalet", "utsalg-nord", "utsalg-sor"];
    const others = ["fottur-med-guide", "klatring-med-guide", "lunsj-ved-fossen", "bakekurs-ved-fossen", "nasjonal-turistveg"];
    const corridor = require("../services/route-corridor-service") as typeof import("../services/route-corridor-service");
    /** What no page shows whole: the counts on the front page, the row of similar ones, the stops along a route, and what a search may ask for. */
    const direkte = () => ({
      tilbydere: store.countPublishedProviders(), kommuner: store.countPublishedKommuner(),
      lignende: store.getRelatedPublishedExperiences("mat_drikke", "e-kafe", 20).map((r) => String(r.slug)).sort(),
      rute: corridor.loadExperienceCandidates({ minLat: 60, maxLat: 61, minLng: 6, maxLng: 7 }, db).map((c) => c.id).sort(),
      gruppe: store.unfilterableDiscoverFields({ group_size: 6 }),
    });
    /** The rows a double leaves: everything it stood in, with the double out of it. */
    const slugsIn = (html: string) => [...new Set([...html.matchAll(/\/opplevelse\/([a-z0-9-]+)/g)].map((m) => m[1]))].sort();

    // ── g1: off ──
    const everything = async () => {
      const out: Record<string, string> = {};
      for (const a of [...lists, ...doubles.map((s) => `/opplevelse/${s}`), "/tilbyder/fossen-bryggeri", "/kommune/Fitjar", "/kategori/gardssalg", "/kategori/gardssalg/book/fossen-bryggeri", profil("fossen-bryggeri"), "/api/opplevelser/categories", "/api/opplevelser/discover?limit=50"]) {
        const r = await ask(a);
        out[a] = `${r.status} ${r.to}\n${r.body.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(?::[\d.]+Z)?/g, "<time>").replace(/-discover-\d+/g, "-discover-<n>")}`;
      }
      out.sitemap = (await sitemap()).join("\n");
      return out;
    };
    for (const k of [FORSIDE, PROFIL]) setEnv(k, "1");
    const before = await everything();
    ok(doubles.every((s) => before[`/opplevelse/${s}`].startsWith("200 ") && before.sitemap.includes(`/opplevelse/${s}`)) && before["/tilbyder/fossen-bryggeri"].startsWith("200 "), "g1a: off, the old pages are there");
    ok(before["/kategori/gardssalg"].startsWith("200 ") && before["/kategori/gardssalg/book/fossen-bryggeri"].startsWith("200 ") && before["/kommune/Fitjar"].startsWith("200 "), "g1a: and the old list, the old form and the municipality");
    for (const v of ["0", "false", "", "nei"]) {
      setEnv(FLAG, v);
      const now = await everything();
      ok(Object.keys(before).every((k) => now[k] === before[k]), `g1b: «${v}» is off: every answer is the same`, Object.keys(before).filter((k) => now[k] !== before[k]));
    }
    ok(gamle.utenDobleSql() === "" && gamle.profilForOpplevelse("omvisning-i-kjelleren") === null && gamle.profilForTilbyder("fossen-bryggeri") === null, "g1c: off, nothing is added to the rule, and nothing leads on");
    const byId = await ask("/api/opplevelser/e-dobbel");
    const heard = { mcp: await mcp("discover_experiences", { query: "omvisning i Voss" }), a2a: await a2a("omvisning i kjelleren på Voss"), gardssalg: await mcp("discover_gardssalg", { query: "bryggeri i Voss" }), tur: await mcp("discover_experiences", { query: "fottur" }) };
    ok(byId.status === 200 && heard.mcp.includes("Omvisning i kjelleren") && heard.gardssalg.includes("Fossen Bryggeri") && heard.tur.includes("Fottur med guide"), "g1d: and assistants are told of them");

    const direkteFoer = direkte();
    const stederFoer = store.publishedKommuneSet();
    ok(direkteFoer.rute.includes("e-dobbel") && direkteFoer.lignende.includes("omvisning-i-kjelleren") && direkteFoer.gruppe.length === 0 && stederFoer.has("Sveio") && !stederFoer.has("Modalen"), "g1e: and they stand along a route, among similar ones and in what a search may ask for", direkteFoer);

    // ── g2: on ──
    setEnv(FLAG, "1");
    const leads = async (from: string, to: string, label: string) => {
      const r = await ask(from);
      ok(r.status === 301 && r.to === to && r.headers["cache-control"] === "no-cache", `g2: ${label}`, [r.status, r.to, r.headers["cache-control"]]);
    };
    await leads("/opplevelse/omvisning-i-kjelleren", profil("fossen-bryggeri"), "the experience leads to its provider's profile");
    await leads("/opplevelse/omvisning-i-kjeller", profil("fossen-bryggeri"), "so does a row merged into it, in one step");
    await leads("/opplevelse/apen-torsdag", profil("fossen-bryggeri"), "and one that is no longer published");
    await leads("/tilbyder/fossen-bryggeri", profil("fossen-bryggeri"), "the provider's page leads to the profile");
    await leads("/tilbyder/tunet-sideri?utm_source=epost&utm_medium=x", `${profil("tunet-sideri")}?utm_source=epost&utm_medium=x`, "with the request's own query");
    await leads(`/tilbyder/${UUID}`, profil("nord-bryggeri"), "also by the provider's id");
    for (const s of doubles) { const r = await ask(`/opplevelse/${s}`); ok(r.status === 301 && (await ask(r.to)).status === 200, `g2: ${s} leads to a page that is there`, r.to); }
    for (const s of others) ok((await ask(`/opplevelse/${s}`)).status === 200, `g2: ${s} stays`);
    ok((await ask("/tilbyder/fjellguiden")).status === 200 && (await ask("/tilbyder/fossen-bryggeri-kafe")).status === 200, "g2: a provider with the same name, and no profile, keeps its page");
    ok((await ask("/opplevelse/finnes-ikke")).status === 404 && (await ask("/tilbyder/finnes-ikke")).status === 404, "g2: an unknown address is still a 404");

    // ── g3: in no list ──
    for (const a of lists) {
      const now = slugsIn((await ask(a)).body);
      const was = slugsIn(before[a]).filter((s) => !doubles.includes(s));
      ok(now.join() === was.join(), `g3a: ${a} has everything it had but the doubles`, [now, was]);
    }
    const urls = await sitemap();
    const gone = before.sitemap.split("\n").filter((u) => !urls.includes(u)).sort();
    ok(gone.join() === [
      "/kategori/gardssalg", "/kategori/mat_drikke/Sveio", "/kategori/mat_drikke/Voss", "/kommune/Fitjar", "/kommune/Sveio", ...doubles.map((s) => `/opplevelse/${s}`), ...["fossen-bryggeri", "tunet-sideri", "nord-bryggeri", "sor-bryggeri"].map((s) => `/tilbyder/${s}`),
    ].sort().join(), "g3b: the sitemap has lost those addresses, and the two pages for food that have too little left, and no other", gone);
    for (const [from, to] of [["/kategori/mat_drikke/Voss", "/kommune/Voss"], ["/kategori/mat_drikke/Sveio", "/#dorer"]]) { const r = await ask(from); ok(r.status === 301 && r.to === to, `g3b: ${from} leads on`, [r.status, r.to]); }
    ok(urls.every((u) => before.sitemap.split("\n").includes(u)), "g3b: and has no new one");
    const codes = await Promise.all(urls.filter((u) => /^\/(opplevelse|tilbyder|kommune|fylke|kategori)\//.test(u)).map(async (u) => [u, (await ask(encodeURI(u))).status] as const));
    ok(codes.length > 10 && codes.every(([, c]) => c === 200), "g3c: every address in it answers", codes.filter(([, c]) => c !== 200));
    const found = JSON.parse((await ask("/api/opplevelser/discover?limit=50")).body) as { total: number; results: Array<{ id: string }> };
    ok(found.total === others.length && found.results.every((r) => !/dobbel|fitjar|sveio/.test(r.id)), "g3d: the API lists the others", [found.total, found.results.map((r) => r.id)]);
    const count = (json: string, c: string) => (JSON.parse(json) as { categories: Array<{ category: string; count: number }> }).categories.find((x) => x.category === c)?.count ?? 0;
    const was = before["/api/opplevelser/categories"].split("\n").slice(1).join("\n");
    const kat = (await ask("/api/opplevelser/categories")).body;
    ok(count(kat, "mat_drikke") === count(was, "mat_drikke") - doubles.length && count(kat, "natur_friluft") === 3 && count(was, "natur_friluft") === 3, "g3d: and counts the others", [was, kat]);
    ok((await ask("/api/opplevelser/e-dobbel")).status === 404 && (await ask("/api/opplevelser/e-tur")).status === 200, "g3e: by id: not a double, still the others");
    ok(!(await mcp("discover_experiences", { query: "omvisning i Voss" })).includes("Omvisning i kjelleren") && !(await a2a("omvisning i kjelleren på Voss")).includes("Omvisning i kjelleren"), "g3f: MCP and A2A do not name the double");
    const strip = (s: string) => s.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>");
    ok(strip(await mcp("discover_gardssalg", { query: "bryggeri i Voss" })) === strip(heard.gardssalg), "g3f: the producer is answered as before");
    ok(strip(await mcp("discover_experiences", { query: "fottur" })) === strip(heard.tur), "g3f: and so is a walk");
    ok(store.getPublishedExperienceById("e-uten") !== null, "g3g: an experience without a provider stays");

    const direkteNaa = direkte();
    ok(direkteNaa.tilbydere === direkteFoer.tilbydere - 4 && direkteNaa.kommuner === direkteFoer.kommuner - 2, "g3h: the counts of providers and of municipalities are without them", [direkteFoer, direkteNaa]);
    ok(direkteNaa.lignende.length > 0 && direkteNaa.lignende.join() === direkteFoer.lignende.filter((x) => !doubles.includes(x)).join(), "g3h: so are the similar ones on a page", direkteNaa.lignende);
    ok(direkteNaa.rute.join() === direkteFoer.rute.filter((id) => !["e-dobbel", "e-fitjar", "e-sveio-a", "e-sveio-b"].includes(id)).join(), "g3h: and the stops along a route", direkteNaa.rute);
    ok(direkteNaa.gruppe.join() === "group_size", "g3h: a size of group that only a double had narrows nothing now", direkteNaa.gruppe);
    const clock = Date.now;
    Date.now = () => clock() + 6 * 60_000; // the set of places is kept for five minutes
    try { ok([...store.publishedKommuneSet()].sort().join() === "Stord,Voss", "g3h: and a place that had only doubles is not one to search in", [...store.publishedKommuneSet()]); } finally { Date.now = clock; }

    // ── g4: municipalities ──
    await leads("/kommune/Fitjar", profil("tunet-sideri"), "a municipality with one producer leads to the profile");
    await leads("/kommune/fitjar", profil("tunet-sideri"), "also when written another way");
    await leads("/kommune/Sveio", "/#dorer", "one with several leads to the doors");
    await leads("/kategori/mat_drikke/Fitjar", profil("tunet-sideri"), "so does the page for a category there");
    await leads("/kategori/mat_drikke/voss", "/kommune/Voss", "but not where there are others, however it is written");
    ok((await ask("/kommune/Modalen")).status === 404 && (await ask("/kategori/mat_drikke/Modalen")).status === 404, "g4: a place whose only experience was never published is still a 404");
    await leads("/en/kommune/Sveio", "/#dorer", "in one step from an English address too, as the others from it");
    setEnv("OPPLEVAGENT_LANG_SWITCHER_ENABLED", "true");
    await leads("/en/kommune/Sveio", "/en/kategori/gardssalg", "and to the English list, which is still there, when the site has English addresses");
    setEnv("OPPLEVAGENT_LANG_SWITCHER_ENABLED", null);
    ok((await ask("/kategori/natur_friluft/Fitjar")).status === 404 && (await ask("/kommune/Atlantis")).status === 404, "g4: a place or category that never had any is still a 404");
    db.prepare("UPDATE experiences SET kommune = 'Stord' WHERE id = 'e-fitjar'").run();
    db.prepare("UPDATE experiences SET category = 'natur_friluft' WHERE id = 'e-kafe2'").run();
    await leads("/kategori/mat_drikke/Stord", "/kommune/Stord", "a category that is empty where there are other experiences leads to the municipality");
    ok((await ask("/kommune/Stord")).status === 200, "g4: which is there");

    // ── g5: the list and the form ──
    await leads("/kategori/gardssalg", "/#dorer", "the old list leads to the doors");
    await leads("/kategori/gardssalg?page=3", "/?page=3#dorer", "also from a page further on");
    ok((await ask("/kategori/gardssalg/bryggeri")).status === 200 && (await ask("/en/kategori/gardssalg")).status === 200, "g5: a list of one kind keeps its page, and so does the English list");
    ok((await ask("/")).body.includes('id="dorer"') && (await ask(profil("fossen-bryggeri"))).body.includes('<a href="/#dorer">'), "g5: the doors are there, and the profile's way back goes straight to them");
    await leads("/kategori/gardssalg/book/fossen-bryggeri?utm_source=x", `${profil("fossen-bryggeri")}?utm_source=x#skjema`, "the old form leads to the one on the profile");
    ok((await ask(profil("fossen-bryggeri"))).body.includes('<form id="skjema"'), "g5: which is there");
    ok((await ask("/kategori/gardssalg/book/finnes-ikke")).status === 404, "g5: an unknown producer is still a 404");
    const wrong = await ask("/kategori/gardssalg/book/fossen-bryggeri", { form: "guest_name=Test" });
    const told = await ask(wrong.to);
    ok(wrong.status === 303 && /[?&]error=/.test(wrong.to) && told.status === 200 && told.body.includes('role="alert"'), "g5: what is wrong with a form sent without JavaScript is told on a page", [wrong.status, wrong.to, told.status]);
    setEnv(PROFIL, null);
    ok((await ask("/kategori/gardssalg/book/fossen-bryggeri")).status === 200, "g5: without the new profile the old form stays, or it would lead in a ring");
    setEnv(PROFIL, "1");
    setEnv(FORSIDE, null);
    ok((await ask("/kategori/gardssalg")).status === 200 && (await sitemap()).includes("/kategori/gardssalg"), "g5: without the doors the old list stays, and stands in the sitemap");
    await leads("/kommune/Sveio", "/kategori/gardssalg", "and is where several producers are found");
    setEnv(FORSIDE, "1");

    // ── g6: click links, hidden producers ──
    const click = require("../services/profile-link-clicks") as typeof import("../services/profile-link-clicks");
    ok(click.resolveProfileLinkEntity("opplevelse", "e-dobbel")?.urls.booking === "https://p-bryggeri.example.no/tur" && click.resolveProfileLinkEntity("tilbyder", "p-bryggeri") !== null, "g6: a click link on a page somebody has open still works");
    ok((await ask("/opplevelse/skjult-omvisning")).status === 404 && (await ask("/tilbyder/skjult-bryggeri")).status === 404, "g6: a hidden producer opens nothing");
    db.prepare("UPDATE experience_providers SET catalog_hidden = 1 WHERE id = 'p-bryggeri'").run();
    ok((await ask("/opplevelse/omvisning-i-kjelleren")).status === 404 && !(await ask("/opplevelser")).body.includes("omvisning-i-kjelleren"), "g6: nor one that is hidden later, on either page");
  } catch (err) {
    ok(false, "the tests threw", (err as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    filer?.__setBankpaaDirForTesting(null);
    fs.rmSync(folder, { recursive: true, force: true });
    dbFactory?.__resetDbFactoryForTesting();
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    forget();
    for (const [k, m] of loaded) require.cache[k] = m;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOpplevagentGamleSiderTests({ log: true }).then((r) => {
    console.log(`\nopplevagent-gamle-sider: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
