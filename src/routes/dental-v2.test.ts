/**
 * dental-v2.test.ts — A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside: Finn-tannlege's new look.
 *
 *   a  switches off: no page has a trace of the new look, and «/for-klinikker»,
 *      «/porselen/…» and the map's addresses are 404.
 *   b  switches on: every kind of page answers 200 in the new look with one
 *      <h1> (two on a page in two languages, as before), one
 *      <main id="innhold"> and the skip link; its head and JSON-LD
 *      are those of the old page, letter for letter, and what agents read
 *      (llms.txt, sitemap.xml, robots.txt) is unchanged.
 *   c  the map: a sole proprietorship is never at its own coordinates, not in
 *      the search, not in all the points and not on its profile; where a
 *      clinic without a point of its own stands; nobody is on the map who is
 *      not on /sok; the answers' shape and errors; on this site only.
 *   d  «/for-klinikker»: search, the clinic in the mirror, what it lacks, the
 *      e-mail; nothing from the address bar gets into the page as markup; a
 *      rejected clinic is not found.
 *   e  names, phone numbers, addresses and codes in a reader's words, and only
 *      on the pages.
 *   f  the names on the map stand where the camera of the still pictures sees
 *      the places; every colour pair a text uses has contrast 4.5 : 1.
 *   g  the secret preview: only the right key, only that browser, noindex and
 *      not stored; the API and what agents read are never previewed.
 *
 * Own :memory: dental database and loopback server. Sets and restores the
 * switches.
 *
 * Exported runDentalV2Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/dental-v2.test.ts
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

const KEY = "proev-".repeat(7);
const SWITCHES = ["DENTAL_DESIGN_V2_ENABLED", "DENTAL_FOR_KLINIKKER_ENABLED", "DENTAL_GATEKART_ENABLED", "DENTAL_FORHANDSVISNING_KEY"];
const HOST = "finn-tannlege.com";
/** What only the new look has. */
const NEW_LOOK = /Porselen Sans|\/porselen\/|data-kart|class="topp"|for-klinikker/;

export async function runDentalV2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const eq = (actual: unknown, expected: unknown, label: string): void =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), label, { actual, expected });

  const env = process.env;
  const prevEnv = Object.fromEntries([...SWITCHES, "DENTAL_DB_PATH"].map((k) => [k, env[k]]));
  const set = (values: Record<string, string | null>): void => { for (const [k, v] of Object.entries(values)) if (v === null) delete env[k]; else env[k] = v; };
  const off = (): void => set({ DENTAL_DESIGN_V2_ENABLED: null, DENTAL_FOR_KLINIKKER_ENABLED: null, DENTAL_GATEKART_ENABLED: null, DENTAL_FORHANDSVISNING_KEY: null });
  const on = (): void => set({ DENTAL_DESIGN_V2_ENABLED: "1", DENTAL_FOR_KLINIKKER_ENABLED: "1" });
  const prevLog = console.log;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dental-v2-"));
  let server: http.Server | null = null;

  off();
  env.DENTAL_DB_PATH = ":memory:";
  const restoreModules = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
    "../database/db-factory", "../services/dental-store", "../services/dental-area-facts", "../services/dental-kart", "../services/dental-porselen-filer",
    "./dental-landing", "./dental-seo", "./dental-kart", "./dental-v2", "./dental-v2-sider", "./dental-v2-forside", "./dental-for-klinikker", "./porselen-fil",
  ].map((m) => require.resolve(m)));
  let filer: typeof import("../services/dental-porselen-filer") | null = null;

  try {
    if (!log) console.log = () => { /* silence schema chatter */ };
    const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    dbFactory.__resetDbFactoryForTesting();
    const db = dbFactory.getDb("dental");
    const store = require("../services/dental-store") as typeof import("../services/dental-store");
    const areaFacts = require("../services/dental-area-facts") as typeof import("../services/dental-area-facts");
    const seo = require("./dental-seo") as typeof import("./dental-seo");
    const kart = require("./dental-kart") as typeof import("./dental-kart");
    const kartService = require("../services/dental-kart") as typeof import("../services/dental-kart");
    const { dentalForhandsvisning, DENTAL_PREVIEW_END_PATH } = require("../middleware/dental-forhandsvisning") as typeof import("../middleware/dental-forhandsvisning");
    const { DENTAL_PREVIEW_COOKIE } = require("../services/dental-design-flags") as typeof import("../services/dental-design-flags");
    const { __resetDentalSearchGazetteerForTesting } = require("../services/dental-search-gazetteer") as typeof import("../services/dental-search-gazetteer");
    console.log = prevLog;

    // The packed files as the build step leaves them (built for real in src/porselen/porselen.test.ts).
    filer = require("../services/dental-porselen-filer") as typeof import("../services/dental-porselen-filer");
    const entries: Record<string, string> = {};
    const files: Record<string, { type: string; bytes: number }> = {};
    for (const e of ["forside", "side", "klinikker", "porselen-sans.woff2", "norge-bred.webp", "norge-bred-liten.webp", "norge-hoy.webp", "norge-hoy-liten.webp", "speil.webp", "speil-stort.webp"]) {
      const name = e.includes(".") ? e.replace(/\.(?=[^.]+$)/, "-0a1b2c3d.") : `${e}-0a1b2c3d.js`;
      entries[e] = name;
      files[name] = { type: e.includes(".") ? "image/webp" : "text/javascript; charset=utf-8", bytes: 1 };
      fs.writeFileSync(path.join(tmp, name), "x");
    }
    fs.writeFileSync(path.join(tmp, "manifest.json"), JSON.stringify({ entries, files }));
    filer.__setPorselenDirForTesting(tmp);

    // ── the clinics ──
    let org = 927100000;
    const add = (navn: string, poststed: string, fylke: string, more: Record<string, unknown> = {}): { id: string; org: string } => {
      const org_nr = String(++org);
      const id = store.createDentalAgent({ navn, org_nr, poststed, fylke, telefon: "22110099" } as any);
      const cols = { catalog_class: "klinikk", organisasjonsform: "AS", ...more };
      db.prepare(`UPDATE dental_agents SET ${Object.keys(cols).map((c) => `${c} = @${c}`).join(", ")} WHERE id = @id`).run({ ...cols, id });
      return { id, org: org_nr };
    };
    const HOME = { lat: 59.98765, lng: 10.65432 };
    const company = add("SOLBERG TANNKLINIKK AS", "OSLO", "Oslo", {
      lat: 59.91234, lng: 10.73456, postnummer: "0150", adresse: "Storgata 1, 0150 OSLO", languages_spoken: '["no","en"]', treatment_tech: '["panorama_xray"]',
      accessibility: '["wheelchair"]', available_specialties: '["kjeveortopedi"]', om_oss: "Vi har holdt til i Storgata siden 1998, og tar imot både barn og voksne.",
    });
    add("NABO TANN AS", "OSLO", "Oslo", { lat: 59.914, lng: 10.74, postnummer: "0150" });
    const enk = add("KARI NORDMANN", "OSLO", "Oslo", { organisasjonsform: "ENK", ...HOME, postnummer: "0150" });
    const enkNear = add("OLA NORDMANN", "OSLO", "Oslo", { organisasjonsform: "ENK", ...HOME, postnummer: "0159" });
    const enkPlace = add("PER NORDMANN", "OSLO", "Oslo", { organisasjonsform: " enk ", ...HOME, postnummer: "0980" });
    const nowhere = add("ENESTE TANNLEGE", "UTSIRA", "Rogaland", { organisasjonsform: "ENK", lat: 59.30612, lng: 4.88754, postnummer: "5547" });
    const abroad = add("FEIL PUNKT AS", "OSLO", "Oslo", { lat: 0, lng: 0, postnummer: "0150" });
    const rejected = add("AVVIST TANN AS", "OSLO", "Oslo", { lat: 59.92, lng: 10.76, verification_status: "rejected" });
    const evil = add('<img src=x onerror=alert(1)> "TANN" AS', "OSLO", "Oslo", { lat: 59.93, lng: 10.7, postnummer: "0150", om_oss: "</script><script>alert(2)</script>" });
    for (let i = 1; i <= 9; i++) add(`BERGEN TANN ${i} AS`, "BERGEN", "Vestland", { lat: 60.39 + i / 1000, lng: 5.32, postnummer: "5003" });
    const reset = (): void => {
      __resetDentalSearchGazetteerForTesting(); areaFacts.__resetDentalAreaFactsForTesting(); seo.__resetDentalSitemapCacheForTesting();
      kartService.__resetDentalKartForTesting(); kart.__resetDentalKartPointsForTesting();
    };
    reset();

    const app = express();
    app.set("trust proxy", 1);
    app.use(dentalForhandsvisning);
    app.use(kart.default as any);
    app.use(seo.default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (p: string, cookie = "", host = HOST, method = "GET") => new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { "User-Agent": "Mozilla/5.0 Chrome/131.0.0.0", Host: host, Accept: "*/*", ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
      }).on("error", reject).end();
    });
    const json = async (p: string) => JSON.parse((await get(p)).body);
    const profile = `/klinikk/solberg-tannklinikk-as--${company.org}`;
    const pages = ["/", "/sok", "/sok?q=solberg", "/sok?q=finnesikke", "/fylke/Oslo", "/sted/oslo", "/sted/bergen", "/spesialitet/kjeveortopedi", `/klinikk/id/${company.id}`, `/klinikk/id/${enk.id}`,
      "/om", "/kontakt", "/hvordan-det-fungerer", "/proveniens", "/personvern", "/vilkar", "/guide-tannlege-ai"];
    const untimed = (s: string): string => s.replace(/<!-- generated-at: [^>]*-->/, "");
    const forAgents = ["/llms.txt", "/sitemap.xml", "/robots.txt"];

    // ── a: off ──
    const before = new Map<string, { status: number; body: string }>();
    for (const p of [...pages, ...forAgents, "/finnes-ikke"]) before.set(p, await get(p));
    for (const p of pages) ok(before.get(p)!.status === 200 && !NEW_LOOK.test(before.get(p)!.body), `a1: ${p}: 200 as before, no trace of the new look`, before.get(p)!.status);
    for (const p of ["/for-klinikker", "/for-klinikker/finn", `/porselen/${entries.side}`, "/api/kart/tannlege", "/api/kart/tannlege/sok?q=oslo"]) eq((await get(p)).status, 404, `a2: ${p} is a 404`);
    ok(!Object.keys((await get("/for-klinikker/finn")).headers).some((h) => h.startsWith("ratelimit")), "a2b: and does not count against the visitor's limit");
    set({ DENTAL_FOR_KLINIKKER_ENABLED: "1" });
    eq((await get("/for-klinikker")).status, 404, "a3: the page for clinics needs the new look on too");
    off();

    // ── b: on ──
    on();
    reset();
    const head = (html: string, what: RegExp): string[] => [...html.matchAll(what)].map((m) => m[0]);
    const HEAD = /<title>[^<]*<\/title>|<meta (?:name|property)="(?!theme-color)[^>]*>|<link rel="(?:canonical|alternate)"[^>]*>/g;
    const JSONLD = /<script type="application\/ld\+json">[\s\S]*?<\/script>/g;
    const after = new Map<string, string>();
    for (const p of pages) {
      const r = await get(p);
      after.set(p, r.body);
      const old = before.get(p)!.body;
      ok(r.status === 200 && /Porselen Sans/.test(r.body) && r.body.includes('class="topp"'), `b1: ${p}: 200 in the new look`, r.status);
      eq([head(r.body, /<h1[\s>]/g).length, head(r.body, /<main[\s>]/g).length, head(r.body, /id="innhold"/g).length, head(r.body, /href="#innhold"/g).length], [/^\/(proveniens|vilkar)$/.test(p) ? 2 : 1, 1, 1, 1], `b2: ${p}: one <h1>, one <main>, and the skip link goes to it`);
      eq(head(r.body, HEAD), head(old, HEAD), `b3: ${p}: title, description, canonical, robots and share tags as before`);
      eq(head(r.body, JSONLD), head(old, JSONLD), `b4: ${p}: the same JSON-LD`);
    }
    for (const p of forAgents) ok(untimed((await get(p)).body) === untimed(before.get(p)!.body), `b5: ${p} is unchanged`);
    const none = await get("/finnes-ikke");
    ok(none.status === 404 && none.body.includes('content="noindex, follow"') && /Porselen Sans/.test(none.body) && none.body.includes("<h1>Siden finnes ikke</h1>"), "b6: a page that is not there is a 404 in the new look, noindex");
    const front = after.get("/")!;
    ok(front.includes('action="/sok"') && front.includes('name="q"'), "b7: the front page's search works without a script");
    ok(!after.get("/sted/oslo")!.includes("<img src=x") && /&lt;img src=x/i.test(after.get("/sted/oslo")!), "b8: a clinic's name is text on a list, not markup");
    const one = await get(`/klinikk/id/${evil.id}`);
    ok(!one.body.includes("<img src=x") && !one.body.includes("<script>alert(2)"), "b9: nor on its profile");
    const script = await get(`/porselen/${entries.side}`);
    ok(script.status === 200 && /immutable/.test(String(script.headers["cache-control"])), "b10: the packed files are served and may be kept", script.headers["cache-control"]);
    for (const p of ["/porselen/manifest.json", "/porselen/..%2f..%2fpackage.json", "/porselen/constructor"]) eq((await get(p)).status, 404, `b11: ${p}: only names in the manifest`);

    // ── c: the map ──
    const homes = /59\.98|10\.65|59\.306|4\.887/;
    const oslo = await json("/api/kart/tannlege/sok?sted=oslo");
    const everyone = await json("/api/kart/tannlege");
    const point = (rows: any[], key: string) => rows.find((r) => r[4] === key)?.slice(0, 3) ?? null;
    const MIDDLE = [59.914, 10.735]; // the middle of the three companies' clinics in 0150
    eq(point(everyone, company.org), [59.9123, 10.7346, 0], "c1: a company's clinic stands at its own address");
    eq(point(everyone, enk.org), [...MIDDLE, 1], "c2: a sole proprietor stands in the middle of the postnummer");
    eq(point(everyone, enkNear.org), [...MIDDLE, 1], "c3: with nobody else in the postnummer, in the middle of the neighbouring ones");
    eq(point(everyone, enkPlace.org), [...MIDDLE, 1], "c4: else of the place, however the form is written");
    eq(point(everyone, nowhere.org), null, "c5: and is not on the map where there is no company's clinic");
    eq(point(everyone, abroad.org), [...MIDDLE, 1], "c6: coordinates outside Norway are not believed");
    eq(point(everyone, rejected.org), null, "c7: a rejected clinic is not on the map");
    for (const [what, text] of [["the search", JSON.stringify(oslo)], ["all points", JSON.stringify(everyone)], ["the list", after.get("/sted/oslo")!], ["the profile", after.get(`/klinikk/id/${enk.id}`)!.replace(JSONLD, "")]] as const) {
      ok(!homes.test(text), `c8: ${what}: a sole proprietor's own coordinates are not there`, text.match(homes)?.[0]);
    }
    const listed = (after.get("/sted/oslo")!.match(/(\d+) klinikker/) ?? [])[1];
    eq([oslo.antall, oslo.sporring, oslo.side], [Number(listed), "Oslo", "/sted/oslo"], "c9: a place on the map has as many clinics as its page");
    ok(oslo.klinikker.length === 7 && oslo.klinikker.every((k: any) => k.punkt === -1 || oslo.punkter[k.punkt][3] === k.navn), "c10: seven rows, each tied to its own point");
    const read = await json("/api/kart/tannlege/sok?q=solberg");
    ok(read.antall === 1 && read.klinikker[0].navn === "Solberg Tannklinikk AS" && read.klinikker[0].sti === profile && read.klinikker[0].sted === "Storgata 1, Oslo", "c11: a search by name", read.klinikker[0]);
    const nothing = await json("/api/kart/tannlege/sok?q=finnesikke");
    eq([nothing.antall, nothing.klinikker, nothing.punkter], [0, [], []], "c12: no hits is an answer, not an error");
    for (const p of ["/api/kart/tannlege/sok", "/api/kart/tannlege/sok?q=%20", "/api/kart/tannlege/sok?sted=finnesikke", "/api/kart/tannlege/sok?q[]=a"]) eq((await get(p)).status, 400, `c13: ${p}: 400`);
    for (const h of ["rettfrabonden.com", "opplevagent.no"]) eq((await get("/api/kart/tannlege", "", h)).status, 404, `c14: not on ${h}`);

    // ── d: for clinics ──
    const empty = await get("/for-klinikker");
    ok(!/noindex/.test(empty.body) && /noindex, follow/.test((await get("/for-klinikker/finn")).body) && (await get("/for-klinikker?klinikk=solberg")).body === empty.body, "d0: the page may be indexed, its search never, and only /for-klinikker/finn searches");
    ok(empty.status === 200 && !empty.body.includes('content="noindex') && empty.body.includes('name="klinikk"'), "d1: the page may be indexed, and has the field");
    const many = await get("/for-klinikker/finn?klinikk=bergen+tann");
    ok(many.body.includes("Hvilken er din?") && many.body.includes("Bergen Tann 1 AS") && many.body.includes("noindex, follow"), "d2: a name that fits several gives a list to choose from, noindex");
    const sole = (await get("/for-klinikker/finn?klinikk=solberg")).body;
    const chosen = (await get(`/for-klinikker/finn?id=${company.id}`)).body;
    for (const [how, html] of [["by name", sole], ["by id", chosen]] as const) {
      ok(html.includes('class="k-glass"') && html.includes("Solberg Tannklinikk AS"), `d3: ${how}: the clinic is in the mirror`);
      const part = (cls: string) => [...(html.match(new RegExp(`<div class="${cls}"><h2>[\\s\\S]*?</div>`)) ?? [""])[0].matchAll(/<li>([^<]*)<\/li>/g)].map((m) => m[1]);
      eq([part("har"), part("mangler")], [["Telefon", "Adresse", "Om klinikken", "Språk", "Tilgjengelighet"], ["Nettside", "Åpningstider", "Timebestilling på nett", "Behandlinger", "Betalingsmåter"]], `d4: ${how}: what is there and what is missing`);
      const mail = decodeURIComponent((html.match(/href="(mailto:[^"]*subject[^"]*)"/) ?? [])[1]?.replace(/&amp;/g, "&") ?? "");
      ok(mail.startsWith("mailto:kontakt@finn-tannlege.com?subject=") && mail.includes(company.org) && mail.includes("Åpningstider: "), `d5: ${how}: an e-mail with what is missing, from the clinic's own program`, mail);
    }
    const hostile = (await get(`/for-klinikker/finn?klinikk=${encodeURIComponent('"><script>alert(3)</script>')}`)).body;
    ok(!hostile.includes("<script>alert(3)") && hostile.includes("Vi fant ingen klinikk"), "d6: what is written in the field is text");
    for (const q of [`id=${rejected.id}`, "klinikk=avvist+tann", "id=finnesikke"]) ok(!/Avvist Tann|k-glass/.test((await get(`/for-klinikker/finn?${q}`)).body.replace(/value="[^"]*"/g, "").replace(/\.k-glass/g, "")), `d7: ${q}: a clinic that is not public is not found`);
    for (const c of ["person_enk", "lab_leverandor", "holding"]) {
      db.prepare("UPDATE dental_agents SET catalog_class = ? WHERE id = ?").run(c, company.id);
      ok(!/Solberg Tannklinikk/i.test((await get(`/for-klinikker/finn?id=${company.id}`)).body), `d7b: ${c}: what no list shows as a clinic is not in the mirror by its id`);
    }
    db.prepare("UPDATE dental_agents SET catalog_class = 'klinikk' WHERE id = ?").run(company.id);
    ok(!(await get(`/for-klinikker/finn?id=${evil.id}`)).body.includes("<img src=x"), "d8: a name with markup is text in the mirror too");
    eq((await get("/for-klinikker", "", HOST, "POST")).status, 404, "d9: the page takes nothing in");

    // ── e: in a reader's words ──
    const { klinikknavn, telefonVist } = require("../utils/klinikknavn") as typeof import("../utils/klinikknavn");
    const { gateadresse, klinikkordListe } = require("../utils/klinikkord") as typeof import("../utils/klinikkord");
    for (const [stored, shown] of [
      ["BERGEN TANNHELSESENTER AS", "Bergen Tannhelsesenter AS"], ["TANNLEGENE I BERGEN AS", "Tannlegene i Bergen AS"], ["ØYÅS SMIL OG TANN DA", "Øyås Smil og Tann DA"],
      ["DR.ØYÅS SMILE & AESTHETICS AS", "Dr.Øyås Smile & Aesthetics AS"], ["TANNLEGE.NO AS", "tannlege.no AS"], ["HADLER-OLSEN", "Hadler-Olsen"], ["O'BRIEN DENTAL", "O'Brien Dental"],
      ["TANNLEGEVAKT V/SIDDIQUE", "Tannlegevakt v/Siddique"], ["MNTF KARI LI", "MNTF Kari Li"], ["Tannlege McDonald AS", "Tannlege McDonald AS"], ["I SENTRUM TANN", "I Sentrum Tann"], ["  TO  ORD ", "To Ord"], ["", ""],
    ]) eq(klinikknavn(stored!), shown, `e1: «${stored}»`);
    for (const [stored, shown] of [["22191800", "22 19 18 00"], ["+47 912 34 567", "912 34 567"], ["004741234567", "412 34 567"], ["22 19 18 00", "22 19 18 00"], ["116 117", "116 117"], ["+46 8 123 456", "+46 8 123 456"]]) eq(telefonVist(stored!), shown, `e2: ${stored}`);
    for (const [a, p, shown] of [
      ["Welhavens vei 9, 4319 SANDNES", "4319", "Welhavens vei 9"], ["Storgata 1", "0150", "Storgata 1"], ["Storgata 1, 0150 OSLO", "0151", "Storgata 1, 0150 OSLO"], ["4319 Sandnes", "4319", "4319 Sandnes"],
      ["Boks 4319, 4319 SANDNES", "4319", "Boks 4319"], ["Storgata 1", null, "Storgata 1"], ["Veien 1503, 0150 OSLO S", "0150", "Veien 1503"],
    ] as const) eq(gateadresse(a, p), shown, `e3: «${a}» with ${p}`);
    eq([klinikkordListe("sprak", ["no", "nb", "xx", "constructor"]), klinikkordListe("teknologi", ["cbct"])], ["norsk, xx, constructor", "CBCT (3D-røntgen)"], "e4: codes in words, each once, anything else as stored");
    const page = after.get(`/klinikk/id/${company.id}`)!;
    ok(["norsk, engelsk", "panoramarøntgen", "rullestol", "Storgata 1, 0150 Oslo", "22 11 00 99"].every((w) => page.includes(w)), "e5: the profile says it in words");
    ok(page.includes('"name":"SOLBERG TANNKLINIKK AS"') && page.includes('href="tel:22110099"'), "e6: JSON-LD and the link to call keep what is stored");

    // ── f: the picture and the colours ──
    const { place, project, matrix, STILLS, STILL_FOV } = require("../porselen/kamera.js") as any;
    const { KARTNAVN } = require("./dental-v2-forside") as typeof import("./dental-v2-forside");
    for (const [view, w, h] of [["bred", 1900, 1500], ["hoy", 1100, 1500]] as const) {
      const cam = matrix(STILLS[view], { width: w, height: h, f: h / 2 / Math.tan(STILL_FOV / 2), cx: 0, cy: 0 });
      for (const k of KARTNAVN) {
        const [x, y] = project(cam, [...place(k.lat, k.lng), 0.03], w, h);
        const off2 = Math.hypot((x / w) * 100 - k[view][0], (y / h) * 100 - k[view][1]);
        ok(off2 < 0.8, `f1: ${k.name} stands where the ${view} picture shows it`, { x: (x / w) * 100, y: (y / h) * 100, given: k[view] });
      }
    }
    const { DENTAL_V2_FARGER: F } = require("./dental-v2-css") as typeof import("./dental-v2-css");
    const light = (hex: string): number => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i]!, 0);
    const contrast = (a: string, b: string): number => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p) as [number, number]; return (x + 0.05) / (y + 0.05); };
    for (const [text, ground, where] of [
      [F.blekk, F.mint1, "text"], [F.blekk, F.mint3, "text on the darkest mint"], [F.blekk, F.porselen, "text on a card"], [F.dus, F.mint1, "quiet text"], [F.dus, F.mint2, "quiet text on mint"], [F.dus, F.porselen, "quiet text on a card"],
      [F.gulldyp, F.gulllys, "«Verifisert»"], [F.rod, F.rodlys, "the emergency badge"], [F.gulldyp, F.porselen, "the number in a white ring"], [F.blekk, "#CF9A40", "the number on a gold bubble"], ["#5B3E0A", F.gulllys, "«Omtrentlig plassering …»"], ["#5B1A10", F.rodlys, "the emergency notice"], ["#25453F", F.mint1, "a page one reads"], [F.blekk, "#C68F33", "the gold button, at its darkest"], [F.blekk, "#E9BF6B", "and at its lightest"],
      ["#FFFFFF", F.blekk, "the dark button"], ["#FFFFFF", "#12463F", "the dark button, pointed at"], ["#C5D9D2", F.blekk, "the footer"], ["#CFE1DA", F.blekk, "the assistant's box"], ["#56736D", "#FFFFFF", "the words in an empty field"], ["#1C433D", "#A3CBBE", "the front page's lead on the darkest ground"], ["#24504A", "#A3CBBE", "its note"],
    ] as const) ok(contrast(text, ground) >= 4.5, `f2: ${where}: contrast ${contrast(text, ground).toFixed(1)}`);

    // ── g: the preview ──
    off();
    reset();
    const newFront = (r: { body: string }): boolean => /Porselen Sans/.test(r.body);
    for (const [what, key] of [["no key", null], ["a short key", "kort"], ["a key with other characters", "q7Fh+3kL=".repeat(4)]] as const) {
      set({ DENTAL_FORHANDSVISNING_KEY: key });
      const r = await get(`/forhandsvisning/${encodeURIComponent(key ?? "x")}`);
      ok(r.status === 404 && !r.headers["set-cookie"], `g1: ${what}: the link is a 404`, r.status);
    }
    set({ DENTAL_FORHANDSVISNING_KEY: KEY });
    for (const p of [KEY.slice(0, -1), `${KEY}x`, KEY.toUpperCase()]) { const r = await get(`/forhandsvisning/${p}`); ok(r.status === 404 && !r.headers["set-cookie"], "g2: a wrong key is a 404 and sets nothing"); }
    const link = await get(`/forhandsvisning/${KEY}`);
    const cookie = String(link.headers["set-cookie"]?.[0] ?? "");
    ok(link.status === 303 && link.headers.location === "/" && cookie.startsWith(`${DENTAL_PREVIEW_COOKIE}=`) && /HttpOnly/i.test(cookie) && !cookie.includes(KEY), "g3: the right one goes on to «/» with a cookie that does not hold the key");
    const jar = cookie.split(";")[0]!;
    const [seen, other] = await Promise.all([get("/", jar), get("/")]);
    ok(newFront(seen) && seen.headers["cache-control"] === "private, no-store" && seen.headers["x-robots-tag"] === "noindex", "g4: that browser gets the new front page, not stored and not indexed", seen.headers);
    ok(!newFront(other), "g5: everybody else gets today's at the same moment");
    ok((await get("/for-klinikker", jar)).status === 200 && (await get("/api/kart/tannlege/sok?q=oslo", jar)).status === 200, "g6: with the page for clinics and the map");
    ok(!newFront(await get("/", `${DENTAL_PREVIEW_COOKIE}=${"a".repeat(64)}`)), "g7: a made-up cookie changes nothing");
    for (const p of forAgents) ok(untimed((await get(p, jar)).body) === untimed(before.get(p)!.body), `g8: ${p} is never previewed`);
    ok(!newFront(await get("/", jar, "opplevagent.no")), "g9: only on this site");
    set({ DENTAL_FORHANDSVISNING_KEY: `${KEY}ny` });
    ok(!newFront(await get("/", jar)), "g10: a new key ends every preview");
    set({ DENTAL_FORHANDSVISNING_KEY: KEY });
    const end = await get(DENTAL_PREVIEW_END_PATH, jar);
    ok(end.status === 303 && /Expires=Thu, 01 Jan 1970/.test(String(end.headers["set-cookie"])), "g11: «Avslutt» takes the cookie away");
  } catch (err: any) {
    failed++;
    failures.push(`threw: ${err?.stack || err}`);
    if (log) console.error(err);
  } finally {
    console.log = prevLog;
    server?.close();
    filer?.__setPorselenDirForTesting(null);
    for (const [k, v] of Object.entries(prevEnv)) if (v === undefined) delete env[k]; else env[k] = v;
    restoreModules();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runDentalV2Tests({ log: process.argv.includes("--log") }).then((r) => {
    console.log(`dental v2: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed ? 1 : 0);
  });
}
