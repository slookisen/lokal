/**
 * opplevagent-bankpaa.test.ts — A2A dev-request 2026-12-25-opplevagent-bank-
 * paa-forside-produsentside-og-besoksside: Opplevagent's «Bank på» pages, with
 * the site's own routers, in one process.
 *
 *   b1  (AK1) every switch off, or the files not built: today's front page and
 *       profile, no producers' page, no packed files, no line in the sitemap.
 *   b2  (AK2) every switch on: what assistants and search engines read is the
 *       same, letter for letter: MCP, A2A, the API, llms.txt, the agent card,
 *       robots.txt, openapi.json; the head and JSON-LD of the front page and of
 *       a profile; the English front page. The sitemap gets one address more.
 *   b3  (AK3) everything is in the HTML: a link to every open producer, the
 *       search as a form, the steps, the questions; the request form posts to
 *       today's address.
 *   b4  names from the catalogue are text wherever they stand, also over the
 *       door, in the address and in the page's data; hidden producers are not
 *       there; an unknown name is not put over the door.
 *   b5  (AK8) a page with a real name shows a door and no equipment, and
 *       says the picture is made on a computer; no list of products.
 *   b6  every file a page points at is packed; AK7: the films are no bigger
 *       than 8 MB, are fetched by a press only and have a switch of their own.
 *   b7  the packed files: a year in the browser, brotli before gzip, 206 and
 *       416 for clips, nothing outside the list.
 *   b8  the secret preview: the cookie opens these pages for one browser, is
 *       good on this site only, and leaves everybody else's pages alone.
 *   b9  the doors: kinds, words to search by, position, and who takes requests.
 *   b10 a click on a door is never lost, and never wins over a later choice.
 *
 * Own :memory: database, files packed into a folder of its own, a loopback
 * server. Sets and restores the switches.
 *
 * Exported runOpplevagentBankpaaTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-bankpaa.test.ts
 */
import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { mock } from "node:test";
import { headOf } from "../../tests/rfb-ai-surfaces";
import { FORBUDT } from "./opplevagent-bankpaa-tekster.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const HOST = "opplevagent.no";
const KEY = "test-".repeat(8);
const VONDT = `Bryggeri <img src=x onerror=alert(1)> "O'Lær" & </script>`;
const ENV_KEYS = [
  "OPPLEVAGENT_FORSIDE_V3_ENABLED", "OPPLEVAGENT_FOR_PRODUSENTER_ENABLED", "OPPLEVAGENT_PROFIL_V2_ENABLED", "OPPLEVAGENT_HANDVERKSFILM_ENABLED",
  "RFB_FORHANDSVISNING_KEY", "EXPERIENCES_DB_PATH", "BOOKING_DISPATCH_ENABLED", "PRODUSENTLOFTET_ENABLED", "OPPLEVAGENT_FORSIDE_V2_ENABLED",
  "OPPLEVAGENT_LANG_SWITCHER_ENABLED", "DB_PATH",
];
const [FORSIDE, PRODUSENTER, PROFIL, FILM] = ENV_KEYS;
/** Equipment and rooms: never on a page with a real name. («port-annet» is an open door to an empty yard.) */
const UTSTYR = /\/(?:rom|port-(?!annet)|kar|brenneri|svanehals|kjoler|fatild|lager|mesk|kok|gjar|tanker|presse|saft|vask|kjeller|innenfra)[-.]/;

interface Svar { status: number; headers: http.IncomingHttpHeaders; body: string; bytes: number }

export async function runOpplevagentBankpaaTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); return; }
    failed++;
    const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 900)}`}`;
    failures.push(msg);
    if (log) console.info(`  ${msg}`);
  };

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const switches = (value: string | null) => { for (const k of [FORSIDE, PRODUSENTER, PROFIL, FILM]) setEnv(k, value); };
  // Modules of its own, on a database of its own: an earlier suite may have left
  // the pages tied to another copy of the database module than this one gets.
  const src = path.join(__dirname, "..") + path.sep;
  const loaded = Object.keys(require.cache).filter((k) => k.startsWith(src)).map((k) => [k, require.cache[k]] as const);
  const forget = () => { for (const k of Object.keys(require.cache)) if (k.startsWith(src)) delete require.cache[k]; };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "oa-bankpaa-"));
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
    setEnv("BOOKING_DISPATCH_ENABLED", "true");
    setEnv("PRODUSENTLOFTET_ENABLED", "1");
    setEnv("OPPLEVAGENT_FORSIDE_V2_ENABLED", "1");
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* loaded already */ }
    dbFactory.__resetDbFactoryForTesting();
    const db = dbFactory.getDb("experiences");
    const add = db.prepare(
      `INSERT INTO experience_providers (id, navn, vertical, fylke, kommune, poststed, producer_type, booking_live, catalog_hidden, lat, lon,
         geocode_confidence, slug, epost, hjemmeside, products, enrichment_state, verification_status, source, confidence, claimed_at)
       VALUES (@id, @navn, 'experiences', @fylke, @kommune, @kommune, @type, @live, @hidden, @lat, @lon,
         @conf, @slug, @epost, @side, @varer, 'raw', 'pending_verify', 'test-fixture', 'medium', @eier)`);
    const row = (o: Record<string, unknown>) => add.run({
      fylke: "Vestland", kommune: "Voss", type: "bryggeri", live: null, hidden: null, lat: 60.63, lon: 6.42, conf: "high", epost: null, side: null, varer: null, eier: null, ...o,
    });
    row({ id: "bp-1", navn: "Åpen Dør Bryggeri", slug: "apen-dor", live: 1, epost: "post@apendor.example.no", eier: "2026-12-01T09:00:00.000Z" });
    row({ id: "bp-2", navn: "Kobberkjelen", slug: "kobberkjelen", type: "destilleri", kommune: "Vågan", fylke: "Nordland", side: "https://kobberkjelen.example.no", varer: JSON.stringify(["Hemmelig Akevitt 42", "Fjordgin"]) });
    row({ id: "bp-3", navn: VONDT, slug: "vondt-navn" });
    row({ id: "bp-4", navn: "Skjult Sideri", slug: "skjult-sideri", type: "cideri", hidden: 1 });
    row({ id: "bp-5", navn: "Honninghuset", slug: "honninghuset", type: "mjøderi", conf: "kommune" });
    row({ id: "bp-6", navn: "Frukthagen Sideri", slug: "frukthagen", type: "cideri", kommune: "Ullensvang", lat: 60.32, lon: 6.65 });
    row({ id: "bp-7", navn: "Uten Type", slug: "uten-type", type: "annet" });
    db.prepare("INSERT INTO experiences (id, title, category, kommune, fylke, verification_status) VALUES ('bp-e1', 'Fottur med guide', 'natur', 'Voss', 'Vestland', 'verified')").run();

    const { buildBankpaa } = require("../bankpaa/build.js") as { buildBankpaa: (out: string) => import("../services/opplevagent-bankpaa-filer").BankpaaManifest };
    const built = buildBankpaa(folder);
    const empty = path.join(folder, "ingenting");

    const { opplevagentForhandsvisning } = require("../middleware/opplevagent-forhandsvisning") as typeof import("../middleware/opplevagent-forhandsvisning");
    const { rfbForhandsvisning } = require("../middleware/rfb-forhandsvisning") as typeof import("../middleware/rfb-forhandsvisning");
    const app = express();
    app.set("trust proxy", 1);
    app.use(rfbForhandsvisning, opplevagentForhandsvisning);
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
    // An address of its own from the shared range, so no limiter here meets another suite's.
    const ip = `100.${64 + Math.floor(Math.random() * 64)}.${Math.floor(Math.random() * 256)}.7`;
    const ask = (p: string, o: { headers?: Record<string, string>; json?: unknown; host?: string } = {}) => new Promise<Svar>((resolve, reject) => {
      const data = o.json === undefined ? null : JSON.stringify(o.json);
      const req = http.request({
        host: "127.0.0.1", port, path: p, agent: false, method: data ? "POST" : "GET",
        headers: {
          Host: o.host ?? HOST, Accept: "*/*", "User-Agent": "bankpaa-test", "X-Forwarded-For": ip, "Accept-Language": "nb",
          ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}), ...o.headers,
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => { const b = Buffer.concat(chunks); resolve({ status: res.statusCode || 0, headers: res.headers, body: b.toString("utf8"), bytes: b.length }); });
      });
      req.on("error", reject);
      req.end(data ?? undefined);
    });
    const seo = require("./experiences-seo") as typeof import("./experiences-seo");
    const sitemap = async () => { seo.__resetExperiencesSitemapCacheForTesting(); return ask("/sitemap.xml"); };
    const profil = (slug: string) => `/kategori/gardssalg/produsent/${slug}`;
    /** The same answer twice: times, dates and random ids apart. */
    const even = (s: string) => s.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/-discover-\d+/g, "-discover-<n>").replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>");

    /** Everything an assistant or a search engine reads that is not a page with a new look. */
    const machine = async (): Promise<Record<string, string>> => {
      const out: Record<string, string> = {};
      for (const p of [
        "/llms.txt", "/robots.txt", "/agents.txt", "/openapi.json", "/.well-known/agent-card.json", "/agent-card.json", "/.well-known/mcp.json",
        "/.well-known/mcp/server-card.json", "/manifest.json", "/a2a", "/en", "/for-tilbydere", "/slik-fungerer-det", "/kategori/gardssalg", "/opplevelser",
        "/kategori/gardssalg/book/apen-dor", "/api/opplevelser/discover?category=gardssalg", "/api/opplevelser/categories", "/finnes-ikke",
      ]) { const r = await ask(p); out[`GET ${p}`] = `${r.status} ${r.headers["content-type"]} ${r.headers["cache-control"]} ${r.headers["x-robots-tag"]}\n${even(r.body)}`; }
      const mcp = { Accept: "application/json, text/event-stream" };
      const init = await ask("/mcp", { json: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, headers: mcp });
      out["MCP initialize"] = even(init.body);
      const session = { ...mcp, "mcp-session-id": String(init.headers["mcp-session-id"] ?? ""), "mcp-protocol-version": "2025-06-18" };
      for (const [method, params] of [
        ["tools/list", {}], ["resources/list", {}],
        ["tools/call", { name: "discover_gardssalg", arguments: { query: "bryggeri i Voss" } }],
        ["tools/call", { name: "discover_experiences", arguments: { query: "fottur" } }],
      ] as Array<[string, unknown]>) out[`MCP ${method} ${JSON.stringify(params)}`] = even((await ask("/mcp", { json: { jsonrpc: "2.0", id: 2, method, params }, headers: session })).body);
      out["A2A"] = even((await ask("/a2a", { json: { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", messageId: "m1", parts: [{ kind: "text", text: "bryggerier i Voss" }] } } } })).body);
      return out;
    };

    const T = require("./opplevagent-bankpaa-tekster") as typeof import("./opplevagent-bankpaa-tekster");
    const { esc } = require("./opplevagent-bankpaa-grunn") as typeof import("./opplevagent-bankpaa-grunn");

    // ── b1: off, or nothing built ──
    filer.__setBankpaaDirForTesting(folder);
    switches(null);
    const old = { front: await ask("/"), profile: await ask(profil("apen-dor")), other: await ask(profil("kobberkjelen")), machine: await machine(), sitemap: await sitemap(), order: await ask("/slik-rangerer-vi") };
    ok(old.front.status === 200 && old.profile.status === 200 && !/bankpaa|bp-data/.test(old.front.body + old.profile.body + old.sitemap.body), "b1a: off is as unset: today's front page and profile, with no trace of the new", [old.front.status, old.profile.status]);
    const gone = ["/for-produsenter", "/for-produsenter/eksempel", "/for-produsenter/navn.json", `/bankpaa/${built.version}/css/forside.css`, `/bankpaa/${built.version}/film/ol-h.mp4`];
    for (const p of gone) ok((await ask(p)).status === 404, `b1b: ${p} is a 404`);
    filer.__setBankpaaDirForTesting(empty);
    switches("1");
    ok((await ask("/")).body === old.front.body && (await ask(profil("apen-dor"))).body === old.profile.body, "b1c: switches on but nothing built: today's pages, letter for letter");
    for (const p of gone) ok((await ask(p)).status === 404, `b1c: and ${p} is still a 404`);
    ok((await sitemap()).body === old.sitemap.body, "b1c: nor is it in the sitemap");
    ok(old.order.status === 200 && (await ask("/slik-rangerer-vi")).body === old.order.body, "b1c: and the page about the order says nothing new");
    filer.__setBankpaaDirForTesting(folder);
    for (const v of ["0", "false", "", "nei"]) { switches(v); ok((await ask("/")).body === old.front.body, `b1d: «${v}» is off`); }

    // ── b2: on ──
    switches("1");
    const front = await ask("/");
    ok((await ask("/slik-rangerer-vi")).body.replace(` ${esc(T.FORSIDE.rangering)}`, "") === old.order.body && !old.order.body.includes(esc(T.FORSIDE.rangering)), "b2a: the page about the order tells of «Nærmest meg», and is else the same");
    const profile = await ask(profil("apen-dor"));
    const other = await ask(profil("kobberkjelen"));
    ok(front.body.includes('id="bp-data"') && profile.body.includes('id="bp-data"'), "b2a: the new front page and profile");
    {
      const inData = [...profile.body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1])).find((d) => d["@type"] === "BreadcrumbList").itemListElement;
      const onPage = [.../<nav class="breadcrumb"[^>]*>([\s\S]*?)<\/nav>/.exec(profile.body)![1].matchAll(/<a href="([^"]*)">/g)].map((m) => m[1]);
      ok(inData.length === 4 && onPage.length === 3 && inData[2].item.endsWith(onPage[2]) && onPage[2] === "/kategori/gardssalg/bryggeri", "b2a: the breadcrumb goes by the page of the kind of drink, on the page and in the structured data", [inData, onPage]);
    }
    for (const [name, a, b] of [["front page", old.front, front], ["profile", old.profile, profile], ["profile without requests", old.other, other]] as const) {
      ok(headOf(a.body).join("\n") === headOf(b.body).join("\n"), `b2b: the ${name}'s head and JSON-LD are the same`, headOf(b.body).filter((l) => !headOf(a.body).includes(l)));
      ok(["content-type", "cache-control", "link", "x-robots-tag", "vary"].every((h) => String(a.headers[h]) === String(b.headers[h])), `b2b: and the ${name}'s headers`);
      const start = (s: string) => s.slice(0, s.indexOf("<style>") < 0 ? s.length : s.indexOf("<style>"));
      ok(b.body.startsWith(start(a.body)), `b2b: the ${name} starts with today's head, letter for letter`);
    }
    const now = await machine();
    // «For tilbydere» sends the reader on to the examples on «/for-produsenter», which exists only while it is on. That sentence is the one difference.
    const examples = ' Vil du vite hvordan siden din kan se ut? <a href="/for-produsenter#eksempel">Se tre eksempler</a>.';
    ok(!old.machine["GET /for-tilbydere"].includes("/for-produsenter") && now["GET /for-tilbydere"].split(examples).length === 2, "b2c: «For tilbydere» links to the examples once, and only while they are there");
    now["GET /for-tilbydere"] = now["GET /for-tilbydere"].replace(examples, "");
    for (const [k, v] of Object.entries(old.machine)) ok(now[k] === v, `b2c: ${k} is the same`, now[k] === v ? undefined : [v.length, now[k]?.length]);
    ok(Object.values(old.machine).join().includes("Åpen Dør Bryggeri") && old.machine["MCP initialize"].includes("protocolVersion"), "b2c: and they are real answers");
    const urls = (xml: string) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
    const more = urls((await sitemap()).body).filter((u) => !urls(old.sitemap.body).includes(u));
    ok(more.length === 1 && more[0].endsWith("/for-produsenter"), "b2d: the sitemap has the producers' page, and nothing else is new", more);

    // ── b3: everything is in the HTML ──
    const text = (h: string) => h.replace(/<script[\s\S]*?<\/script>/g, "");
    const open = ["apen-dor", "kobberkjelen", "vondt-navn", "honninghuset", "frukthagen", "uten-type"];
    for (const s of open) ok(text(front.body).includes(`href="${profil(s)}"`), `b3a: the front page links to ${s}`);
    ok(/<form class="sok" action="\/sok" method="get"/.test(front.body) && front.body.includes('name="q"'), "b3b: the search works as a form");
    ok(Object.values(T.HANDVERK).every((h) => h.trinn.every(([t, x]) => text(front.body).includes(`<h3>${esc(t)}</h3><p>${esc(x)}</p>`))), "b3c: every step of the craft is there");
    ok(front.body.includes('href="/kategori/natur"') && front.body.includes('id="kategorier"'), "b3d: the way to the other experiences");
    for (const href of ["/kategori/gardssalg", "/reise", "/opplevelser", "/guide-opplevelser-mcp", "https://chatgpt.com/", "https://rettfrabonden.com", "https://finn-tannlege.com", "/kommune/"]) ok(old.front.body.includes(`href="${href}`) && text(front.body).includes(`href="${href}`), `b3d: the link to ${href} is kept`);
    ok(/<a [^>]*id="sokalt" href="\/sok"/.test(front.body), "b3d: a search that finds no producer leads on to all the experiences");
    ok((front.body.match(/data-tar="1"/g) ?? []).length === 1 && front.body.includes(esc(T.FORSIDE.tarImot)), "b3e: the one who takes requests is marked");
    const maker = await ask("/for-produsenter");
    ok(maker.status === 200 && maker.headers["cache-control"] === "public, max-age=300" && T.PRODUSENT.sporsmal.every(([q]) => text(maker.body).includes(esc(q))), "b3f: the producers' page has its questions and answers");
    ok(/<form class="felt" id="navneskjema" action="\/for-tilbydere\/finn" method="get"/.test(maker.body), "b3g: finding your business works as a form");
    ok(/<meta name="robots" content="index/.test(maker.body) && maker.body.includes(`href="https://opplevagent.no/for-produsenter"`), "b3h: it may be indexed under its own address");
    const form = /<form id="skjema"[\s\S]*?<\/form>/.exec(profile.body)?.[0] ?? "";
    const today = (await ask("/kategori/gardssalg/book/apen-dor")).body;
    const fields = (h: string) => [...new Set([...h.matchAll(/<(?:input|textarea|select)\b[^>]*\bname="([a-z_]+)"/g)].map((m) => m[1]))].sort().join();
    ok(form.includes('action="/kategori/gardssalg/book/apen-dor"') && form.includes('method="post"') && fields(form) !== "", "b3i: the request goes to today's address");
    ok(fields(form) === fields(/<form[^>]*method="post"[\s\S]*?<\/form>/i.exec(today)?.[0] ?? ""), "b3i: with the fields today's form has", [fields(form), fields(/<form[^>]*method="post"[\s\S]*?<\/form>/i.exec(today)?.[0] ?? "")]);
    ok(!/<form/.test(other.body) && other.body.includes(esc(T.PROFIL.tarIkke)), "b3j: no form where requests are not taken, and the page says so");
    ok([front, maker, profile, other].every((r) => (r.body.match(/<h1/g) ?? []).length === 1 && /<main /.test(r.body)), "b3k: one heading and one main part on each page");

    // Every door can be opened: the ones who take no requests are doors like the others.
    ok(open.every((s) => new RegExp(`<a class="hus h\\d" href="${profil(s)}"><span class="b"></span>`).test(front.body)) && front.body.includes(esc(T.FORSIDE.dorerNoen.replace("{antall}", String(open.length)))), "b3l: every place has a door that leads to its profile");
    ok(!front.body.includes('class="rad3"'), "b3m: one who takes requests is not put in a row alone");
    const live = db.prepare("UPDATE experience_providers SET booking_live = ?, epost = ? WHERE id = ?");
    live.run(1, "post@kobberkjelen.example.no", "bp-2");
    ok(!(await ask("/")).body.includes('class="rad3"'), "b3m: nor are two");
    live.run(1, "post@frukthagen.example.no", "bp-6");
    const three = (await ask("/")).body;
    live.run(null, null, "bp-2");
    live.run(null, null, "bp-6");
    const row3 = /<div class="rad3">[\s\S]*?<\/ul><\/div>/.exec(three)?.[0] ?? "";
    const inRow = [...row3.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    const inList = [...(/<ul class="dorer" id="liste">[\s\S]*?<\/ul>/.exec(three)?.[0] ?? "").matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    ok(inRow.join() === inList.filter((h) => inRow.includes(h)).join() && [...inRow].sort().join() === ["apen-dor", "frukthagen", "kobberkjelen"].map(profil).sort().join(), "b3n: three are: all of them, in the order of the list", inRow);
    ok(inList.length === open.length && row3.includes(esc(T.FORSIDE.radT)), "b3n: the list keeps every place, and the row says how it is sorted", inList.length);

    // ── b4: names are text ──
    const bad = [front, await ask(profil("vondt-navn")), await ask("/for-produsenter/eksempel?sted=vondt-navn")];
    ok(bad.every((r) => r.status === 200 && !r.body.includes("<img src=x") && r.body.includes("&lt;img src=x onerror=alert(1)&gt;")), "b4a: a name with markup is shown as text", bad.map((r) => r.status));
    ok(bad.every((r) => (r.body.match(/<script/g) ?? []).length === (r.body.match(/<\/script>/g) ?? []).length), "b4a: and ends no script");
    const names = await ask("/for-produsenter/navn.json");
    ok(names.headers["content-type"]?.includes("application/json") === true && JSON.parse(names.body).length === open.length && JSON.parse(names.body).some((n: string[]) => n[0] === VONDT), "b4b: the names for the search are JSON, the open producers only");
    ok([front, maker, names].every((r) => !r.body.includes("Skjult")), "b4c: a hidden producer is nowhere");
    const made = await ask(`/for-produsenter/eksempel?sted=${encodeURIComponent('"><b>Falskt</b>')}&navn=Falskt`);
    ok(made.status === 200 && !made.body.includes("Falskt"), "b4d: nobody can put another name over the door");
    ok((await ask("/for-produsenter/eksempel?sted=skjult-sideri")).body.includes(esc(T.EKSEMPEL.steder.destillat.navn).replace(/ (\S+)$/, " $1")), "b4d: nor the name of a hidden producer");
    ok((await ask("/for-produsenter/eksempel?type=ol&type=sider")).status === 200 && (await ask("/for-produsenter/eksempel?sted[a]=1")).status === 200, "b4e: odd addresses are answered");

    // ── b5: a real name never meets equipment ──
    const own = await ask("/for-produsenter/eksempel?sted=kobberkjelen");
    for (const [name, r] of [["profile that takes requests", profile], ["profile that does not", other], ["example with a real name", own]] as const) {
      const html = text(r.body);
      ok(!UTSTYR.test(html), `b5a: no equipment on the ${name}`, UTSTYR.exec(html)?.[0]);
      ok(html.includes(esc(T.PROFIL.bilde)) || html.includes(esc(T.EKSEMPEL.eget.merke)), `b5b: the ${name} says how the picture is made`);
    }
    ok([profile, other].every((r) => /<div class="lerret"><picture>[^]*?bilder\/navnedor-b\.jpg" alt="Ei åpen/.test(r.body)), "b5h: the door on the profile stands open, also without a script");
    const goesUp = ["b", "h"].every((f) => Object.hasOwn(built.files, `klipp/navnedor-${f}.mp4`)); // the clip of the door
    ok([profile, other].every((r) => goesUp === /<head[\s\S]*;r\.add\("lukket"\);setTimeout\(function\(\)\{r\.remove\("lukket"\)\},4000\)[\s\S]*css\/profil\.css[\s\S]*<\/head>/.test(r.body)), "b5h: it is closed only when there is a clip to open it, and never for more than four seconds");
    ok(profile.body.includes("bilder/bryter-av.jpg") && !other.body.includes("bilder/bryter-av.jpg"), "b5h: no closed door by the contact information of one who takes no requests");
    const ajar = [...fs.readFileSync(path.join(folder, "css/forside.css"), "utf8").matchAll(/url\(["']?\.\.\/dorer\/([^"')]+)/g)].map((m) => m[1]);
    ok(ajar.length === 20 && ajar.every((f) => /^\dt?\.webp$/.test(f)), "b5b: behind a producer's door in the list there is a road between trees, no equipment", ajar.filter((f) => !/^\dt?\.webp$/.test(f)));
    ok(!/Hemmelig|Fjordgin/.test(other.body.slice(other.body.indexOf("</head>"))) && other.body.includes(esc(T.PROFIL.produkter).split("{")[0]), "b5c: the profile lists no products, and points to the producer's own site");
    ok(/noindex/.test(String(own.headers["x-robots-tag"])) && /<meta name="robots" content="noindex/.test(own.body), "b5d: the example is not indexed");
    // A door nobody has reached is not laid out, and its height is a guess: 221 guesses put a link below them hundreds of pixels off. The height of one that has been drawn is remembered (auto), or «back» from such a link ends somewhere else.
    ok(/\.dorer li\{content-visibility:auto;contain-intrinsic-size:auto \d+px auto \d+px\}:root:has\(:target:not\(#dorer\)\) \.dorer li\{content-visibility:visible\}/.test(fs.readFileSync(path.join(folder, "css/forside.css"), "utf8")), "b5b: the doors are laid out in full for a link to a place below them");
    // What a reader sees without a script: nothing that is hidden, no dialog.
    const inView = (h: string) => h.replace(/<(\w+)[^>]*\shidden[\s>][\s\S]*?<\/\1>/g, "").replace(/<(script|style|dialog|noscript)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ");
    setEnv(FILM, null);
    const [makerBare, frontBare] = [await ask("/for-produsenter"), await ask("/")];
    setEnv(FILM, "1");
    const said: Array<[{ body: string }, string]> = [[makerBare, T.PRODUSENT.eksT], [makerBare, T.PRODUSENT.eksempelLapp], [frontBare, T.FORSIDE.dorerLaget], [frontBare, T.FORSIDE.handverkIngress], [own, T.EKSEMPEL.eget.merke], [other, T.PROFIL.bilde]];
    ok(said.every(([r, t]) => /laget på datamaskin/.test(t) && inView(r.body).includes(esc(t))), "b5g: how the pictures are made is said in plain sight, without a script, a search or the films", said.filter(([r, t]) => !inView(r.body).includes(esc(t))).map(([, t]) => t));
    for (const [name, r] of [["profile that takes requests", profile], ["profile that does not", other]] as const) {
      const words = inView(r.body.slice(r.body.indexOf("<body"))).toLowerCase();
      ok(FORBUDT.every((f) => !f.test(words)), `b5f: the ${name} keeps to the words of the rules`, FORBUDT.map((f) => f.exec(words)).filter(Boolean).map((m) => words.slice(m!.index - 40, m!.index + 40)));
    }
    ok(inView(makerBare.body).split(esc(T.PRODUSENT.eksempelLapp)).length === 3, "b5g: and at both the doors a name can be written on");
    const invented = await Promise.all(["ol", "destillat", "sider"].map((k) => ask(`/for-produsenter/eksempel?type=${k}`)));
    ok(invented.every((r) => r.body.includes(esc(T.EKSEMPEL.merke)) && !r.body.includes("/produsent/") && !/Åpen Dør|Kobberkjelen|Honninghuset|Frukthagen Sideri/.test(r.body)), "b5e: the invented places say so, and name nobody");

    // ── b6: the files ──
    const pages = [front, maker, profile, other, own, ...invented];
    const wanted = new Set(pages.flatMap((r) => [...r.body.matchAll(/\/bankpaa\/([^/"\s]+)\/([^"\s)]+)/g)].map((m) => `${m[1]} ${m[2]}`)));
    const missing = [...wanted].filter((w) => !w.startsWith(`${built.version} `) || !Object.hasOwn(built.files, w.split(" ")[1]));
    ok(wanted.size > 30 && missing.length === 0, "b6a: every file the pages point at is packed", missing);
    for (const page of ["forside", "produsenter", "eksempel", "profil"]) {
      const css = fs.readFileSync(path.join(folder, `css/${page}.css`), "utf8");
      const lost = [...css.matchAll(/url\(["']?\.\.\/([^"')]+)/g)].map((m) => m[1]).filter((f) => !Object.hasOwn(built.files, f));
      ok(lost.length === 0 && !/url\(["']?(?:https?:)?\/\//.test(css), `b6b: every file css/${page}.css points at is packed, and none is elsewhere`, lost);
    }
    const films = Object.entries(built.files).filter(([n]) => n.startsWith("film/") && n.endsWith(".mp4"));
    ok(["ol", "destillat", "sider"].every((k) => Object.hasOwn(built.files, `film/${k}-h.mp4`)) && films.every(([, f]) => f.bytes <= 8e6), "b6c: three upright films, and none of more than 8 MB", films.map(([n, f]) => [n, f.bytes]));
    ok(pages.every((r) => !/<(?:video|source)[^>]*\bfilm\//.test(r.body) && !/preload="(?:auto|metadata)"/.test(r.body)), "b6d: no page fetches a film by itself");
    ok(maker.body.includes(esc(T.PRODUSENT.filmH2)) && front.body.includes("data-film="), "b6e: the films are offered");
    ok(["ol", "destillat", "sider"].every((k) => new RegExp(`data-film="${k}" data-bred`).test(front.body) === Object.hasOwn(built.files, `film/${k}-b.mp4`)), "b6e: a wide film is asked for only where there is one");
    setEnv(FILM, null);
    ok(!(await ask("/")).body.includes("data-film=") && !(await ask("/for-produsenter")).body.includes(esc(T.PRODUSENT.filmH2)) && (await ask(`/bankpaa/${built.version}/film/ol-h.mp4`)).status === 404, "b6f: with their own switch off they are not there");
    setEnv(FILM, "1");
    const grows = async () => (await Promise.all([ask("/"), ask(profil("apen-dor"))])).map((r) => r.body.includes('id="overgang"')).join();
    const together = await grows();
    setEnv(PROFIL, null);
    const alone = await grows();
    setEnv(PROFIL, "1");
    ok(together === "true,true" && alone === "false,false", "b6h: the picture grows from page to page only when both pages are open", [together, alone]);
    const scripts = (h: string) => h.match(/<script[\s\S]*?<\/script>/g) ?? [];
    const known = new Set([old.front, old.profile, old.other].flatMap((r) => scripts(r.body)));
    const fresh = pages.map((r) => scripts(r.body).filter((s) => !known.has(s)).map((s) => s.slice(0, 60).replace(built.version, "v")));
    const own1 = fresh.map((s) => (s[0].startsWith('<script>try{(function(c){if(matchMedia(') ? s.shift() : ""));
    ok(own1.every((s, i) => Boolean(s) === (goesUp && [profile, other].includes(pages[i]))), "b6g: the script that shows the door closed first is on the profiles only", own1);
    ok(fresh.every((s) => s.length === 2 && s[0].startsWith('<script type="application/json" id="bp-data">') && s[1].startsWith('<script type="module" src="/bankpaa/v/js/')), "b6g: the only new scripts are the page's words and its own file", fresh);

    // ── b7: how the files are given ──
    const css = `/bankpaa/${built.version}/css/forside.css`;
    const [br, gz, plain] = [await ask(css, { headers: { "Accept-Encoding": "gzip, br" } }), await ask(css, { headers: { "Accept-Encoding": "gzip" } }), await ask(css)];
    ok(br.headers["content-encoding"] === "br" && gz.headers["content-encoding"] === "gzip" && !plain.headers["content-encoding"] && br.bytes < gz.bytes && gz.bytes < plain.bytes, "b7a: brotli before gzip before plain");
    ok(plain.headers["cache-control"] === "public, max-age=31536000, immutable" && String(plain.headers["content-type"]).startsWith("text/css") && plain.headers.vary === "Accept-Encoding", "b7b: a year in the browser", plain.headers);
    ok((await ask("/bankpaa/gammel1234/css/forside.css")).headers["cache-control"] === "public, max-age=0", "b7c: under an older version: given, but not to keep");
    const clip = `/bankpaa/${built.version}/film/ol-h.mp4`;
    const part = await ask(clip, { headers: { Range: "bytes=0-99" } });
    ok(part.status === 206 && part.bytes === 100 && part.headers["content-type"] === "video/mp4", "b7d: a part of a film", part.headers);
    ok((await ask(clip, { headers: { Range: "bytes=999999999-" } })).status === 416, "b7d: a part outside it");
    for (const p of ["manifest.json", "css/../manifest.json", "%2e%2e/manifest.json", "css/forside.css.br", "../../package.json", "", "constructor", "__proto__"]) ok((await ask(`/bankpaa/${built.version}/${p}`)).status === 404, `b7e: «${p}» is a 404`);

    // ── b8: the preview ──
    switches(null);
    setEnv("RFB_FORHANDSVISNING_KEY", KEY);
    const link = await ask(`/forhandsvisning/${KEY}`);
    const cookie = (link.headers["set-cookie"] ?? [""])[0].split(";")[0];
    ok(link.status === 303 && link.headers.location === "/" && cookie.length > 40 && !cookie.includes(KEY), "b8a: the link sets the cookie, without the key, and goes on to the front page", link.headers);
    ok((await ask("/forhandsvisning/feil-nokkel")).status === 404, "b8a: a wrong key does not");
    const mine = { headers: { Cookie: cookie } };
    const seen = [await ask("/", mine), await ask(profil("apen-dor"), mine), await ask("/for-produsenter", mine), await ask("/for-produsenter/eksempel", mine)];
    ok(seen.every((r) => r.status === 200 && r.body.includes('id="bp-data"') && r.body.includes(T.FELLES.forhandsvisning) && r.headers["cache-control"] === "private, no-store" && r.headers["x-robots-tag"] === "noindex"), "b8b: all the pages, marked, not stored and not indexed", seen.map((r) => [r.status, r.headers["cache-control"]]));
    const style = await ask(css, mine);
    ok(style.status === 200 && style.headers["cache-control"] === "private, max-age=31536000, immutable" && (await ask(css)).status === 404, "b8c: and their files, for this browser alone", style.headers);
    ok((await ask("/")).body === old.front.body && (await ask(profil("apen-dor"))).body === old.profile.body && (await ask("/for-produsenter")).status === 404, "b8d: everybody else gets today's, letter for letter");
    seo.__resetExperiencesSitemapCacheForTesting();
    ok((await ask("/sitemap.xml", mine)).body === old.sitemap.body && (await ask("/en", mine)).body === (await ask("/en")).body, "b8e: the sitemap and the English page are not part of it");
    ok(!(await ask("/", { ...mine, host: "rettfrabonden.com" })).body.includes(T.FELLES.forhandsvisning), "b8f: the cookie opens nothing on Rett fra Bonden's address");
    const theirs = (await ask(`/forhandsvisning/${KEY}`, { host: "rettfrabonden.com" })).headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    ok(theirs.length > 40 && theirs !== cookie && (await ask("/", { headers: { Cookie: theirs } })).body === old.front.body, "b8f: nor theirs here");
    const end = await ask("/forhandsvisning/avslutt", mine);
    ok(end.status === 303 && /Expires=Thu, 01 Jan 1970/.test(end.headers["set-cookie"]?.[0] ?? ""), "b8g: «Avslutt» takes it away");
    const index = fs.readFileSync(path.join(__dirname, "../index.ts"), "utf8");
    const at = index.indexOf("app.use(opplevagentForhandsvisning)");
    ok(at > 0 && at < index.indexOf("app.use(analyticsService.middleware())"), "b8h: it stands before analytics");
    setEnv("RFB_FORHANDSVISNING_KEY", null);

    // ── b9: the doors ──
    const dorer = require("../services/opplevagent-dorer") as typeof import("../services/opplevagent-dorer");
    const list = dorer.listDorer((p) => ({ title: p.navn, sted: p.kommune ?? "" }));
    const of = (slug: string) => list.find((d) => d.slug === slug)!;
    ok(list.length === open.length && of("apen-dor").type === "b" && of("kobberkjelen").type === "d" && of("frukthagen").type === "s" && of("honninghuset").type === "m" && of("uten-type").type === null, "b9a: the kinds", list.map((d) => d.type));
    ok(/Vestland .*Vestlandet/.test(of("apen-dor").ord) && of("kobberkjelen").ord.includes("Lofoten") && of("frukthagen").ord.includes("Hardanger") && of("frukthagen").ord.includes("sideri"), "b9b: the county, the part of the country, the district and the kind are words to search by", of("kobberkjelen").ord);
    ok(of("honninghuset").pos === null && JSON.stringify(of("apen-dor").pos) === "[60.63,6.42]", "b9c: no position where only the municipality is known");
    ok(list.filter((d) => d.tar).map((d) => d.slug).join() === "apen-dor", "b9d: who takes requests");
    setEnv("BOOKING_DISPATCH_ENABLED", "false");
    ok(!dorer.listDorer((p) => ({ title: p.navn, sted: "" })).some((d) => d.tar), "b9d: nobody while requests are off for the site");
    const many = dorer.velgDorer(Array.from({ length: 221 }, (_, i) => ["b", "d", "s", "f"][i % 4]));
    ok(many.every((d) => d >= 0 && d < 10) && many.every((d, i) => i === 0 || d !== many[i - 1]) && many.every((d, i) => i < 7 || d !== many[i - 7]) && new Set(many).size === 10, "b9e: neighbours have different doors, and all ten are used");

    // ── b10: the door that goes up (src/bankpaa/js/dor.js) ──
    const { dorvakt, UP, GIVE_UP, BACK } = await import("../bankpaa/js/dor.js" as string);
    const story = (tell: (v: any, wait: (ms: number) => void) => void): string => {
      const said: string[] = [];
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        tell(dorvakt({ opne: (a: string) => { if (a === "C") throw new Error("no clip"); said.push(`+${a}`); }, lukk: (a: string) => said.push(`-${a}`), ga: (a: string) => said.push(`go ${a}`) }), (ms) => mock.timers.tick(ms));
      } finally { mock.timers.reset(); }
      return said.join(" ");
    };
    const says = (label: string, want: string, tell: Parameters<typeof story>[0]) => { const got = story(tell); ok(got === want, `b10: ${label}`, got); };
    says("a door goes up, and then the profile is asked for", "+A go A", (v, wait) => { v.trykk("A"); wait(UP - 1); wait(1); });
    says("a second click on the same door changes nothing", "+A go A", (v, wait) => { v.trykk("A"); wait(200); v.trykk("A"); wait(UP); v.trykk("A"); wait(1000); });
    says("another door wins while the first goes up", "+A -A +B go B", (v, wait) => { v.trykk("A"); wait(250); v.trykk("B"); wait(UP); });
    says("and at once when the first profile is on its way", "+A go A -A +B go B", (v, wait) => { v.trykk("A"); wait(1200); v.trykk("B"); wait(0); });
    says("a link, a filter or a search wins over the door", "+A -A", (v, wait) => { v.trykk("A"); wait(250); v.avbryt(); wait(9000); });
    says("a link also over a profile that is on its way", "+A go A -A", (v, wait) => { v.trykk("A"); wait(1200); v.avbryt(true); wait(9000); });
    says("where a filter, or a link to a place on the page, comes too late: the door stays open until the profile is there", "+A go A", (v, wait) => { v.trykk("A"); wait(1200); v.avbryt(); wait(3000); });
    says("which are nothing to it when no door is open", "", (v) => { v.avbryt(); v.tilbake(); v.borte(); });
    says("a profile that never comes: the door closes, and can be opened again", "+A go A -A +A go A", (v, wait) => { v.trykk("A"); wait(GIVE_UP); v.trykk("A"); wait(UP); });
    says("a page that is left asks for nothing", "+A -A", (v, wait) => { v.trykk("A"); wait(100); v.borte(); wait(9000); v.tilbake(); wait(BACK); });
    says("after Back another door opens at once, and the old one closes by itself", "+A go A +B -A go B", (v, wait) => { v.trykk("A"); wait(UP); v.borte(); v.tilbake(); wait(100); v.trykk("B"); wait(UP); });
    says("after Back the same door opens again, and stays open", "+A go A +A go A", (v, wait) => { v.trykk("A"); wait(UP); v.borte(); v.tilbake(); wait(100); v.trykk("A"); wait(UP); });
    says("a door that cannot show its clip still leads to the profile", "go C", (v, wait) => { try { v.trykk("C"); } catch { /* the door stays shut, the profile comes */ } wait(UP); });
  } catch (e) {
    ok(false, "the tests threw", (e as Error).stack);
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
  runOpplevagentBankpaaTests({ log: true }).then((r) => {
    console.log(`\nopplevagent-bankpaa: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
