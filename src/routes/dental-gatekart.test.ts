/**
 * dental-gatekart.test.ts — A2A dev-request 2026-12-26-finn-tannlege-gatekart:
 * the street map that opens from Finn-tannlege's porcelain map.
 *
 *   s  the street in a stored address (services/dental-street.ts): without the
 *      floor, the addressee, a dwelling's number and the post box, and none
 *      when there are two.
 *   d  Daniel's exception (2026-12-26): a (possible) sole proprietorship in the
 *      same doorway as a company's clinic stands where the company's does. Not
 *      in another postnummer, not when either address may be a home, not when
 *      its own page hides the address, and never with its own coordinates.
 *   g  a company's address that finds nothing is looked up once more by its
 *      street alone, also when an earlier start gave it up; a (possible) sole
 *      proprietorship's or a possible home never is.
 *   u  GET /api/kart/tannlege/utvalg counts and names what the list page lists.
 *   p  the switch: off, no page has the button, the words or the line on
 *      /personvern, and the address is a 404; on, or with the secret preview
 *      link, they are there, and no page asks Kartverket for anything.
 *
 * What the map draws is tried in src/porselen/porselen.test.ts. No network:
 * the address lookup gets a made-up Kartverket. Names and addresses are made up.
 *
 * Exported runDentalGatekartTests({log}) -> Promise<TestSummary>; wired into tests/test.ts.
 */
import express from "express";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { dentalStreet, dentalStreetKey, streetText } from "../services/dental-street";
import { DENTAL_GATEKART_TEKST } from "./dental-v2-tekster";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const SWITCHES = ["DENTAL_DESIGN_V2_ENABLED", "DENTAL_GATEKART_ENABLED", "DENTAL_FORHANDSVISNING_KEY"];
const HOST = "finn-tannlege.com";

export async function runDentalGatekartTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const eq = (actual: unknown, expected: unknown, label: string): void => ok(JSON.stringify(actual) === JSON.stringify(expected), label, { actual, expected });

  // ── s ──
  for (const [adresse, want] of [
    ["Storgata 5", "Storgata 5"], ["Storgata 5b", "Storgata 5B"], ["17. mai gate 12 B", "17. mai gate 12B"], ["Prinsens gate 3-5", "Prinsens gate 3"],
    ["4. etasje, Schweigaards gate 6", "Schweigaards gate 6"], ["Solsenteret, Storgata 5, 0150 OSLO", "Storgata 5"], ["c/o Oris Dental Testby, Storgata 5", "Storgata 5"],
    ["Inngang C, Storgata 5", "Storgata 5"], ["Etasje 4, Storgata 5", "Storgata 5"], ["1. og 2. etg., Storgata 5", "Storgata 5"], ["Kontor 5, Storgata 5", "Storgata 5"], ["Postboks 12, Storgata 5", "Storgata 5"],
    ["Meierigården, Storgata 5", "Storgata 5"], ["Hassel Gården, Storgata 5", "Storgata 5"], ["Att; Tanngarden Testby AS, Storgata 5", "Storgata 5"], ["Testklinikken, Plan 6, Storgata 5", "Storgata 5"],
    ["Storgata 12 A-B, Kontor 5", null], ["Postboks 12", null], ["Storgata 5, Lillegata 6", null], ["Solsenteret", null], ["", null], [null, null],
  ] as const) {
    const s = dentalStreet(adresse, "0150");
    eq(s && streetText(s), want, `s1: «${adresse}»`);
  }
  // Somebody may live there: the address gives no doorway, and is not looked up.
  for (const home of [
    "Bruksenhetsnummer H0201", "Bruksenhetsnummer 505", "Bolignummer 049", "Bolignr H102", "Bolignummer Ho3o3", "Leilighet 16", "Leilighetsnr. 16", "Leil. 355", "leil 4", "Hybel 509", "H0101", "Enhet 16", "Seksjon 3", "Oppgang B", "2. etg leil 4", "Testklinikken leilighet 4",
    "c/o Kari Testdatter", "co/ Kari Testdatter", "c / o Kari Testdatter", "C.O. Kari Testdatter", "v/Kari Testdatter", "Att: Kari Testdatter", "Att. Kari Testdatter", "Kari Testdatter", "Tannlege Kari Testdatter", "Kari Huset", "Testesen", "Boks 5 Kari Testdatter", "0150 Kari Testdatter",
  ]) eq(dentalStreet(`${home}, Storgata 5`, "0150"), null, `s5: «${home}, Storgata 5» may be a home`);
  eq([dentalStreet("Enhet 16, Solsenteret", "0150"), dentalStreet("Seksjon 3", "0150")], [null, null], "s5: a unit's number is not a street's");
  for (const adresse of ["Hybelhuset, Storgata 5", "Hybelbygget, Storgata 5", "Storgata 5, Hybelgården", "Storgata 5Leilighet 4", "Hybelleilighet 4, Storgata 5", "Bolig nr 4, Storgata 5"]) {
    eq(dentalStreet(adresse, "0150"), null, `s5: «${adresse}» may be a home`);
  }
  eq([dentalStreet("Storgata 5 H0101", "0150"), dentalStreet("Storgata 5, leilighet 16", "0150")], [null, null], "s5: also after the street");
  ok(dentalStreetKey("Storgata 5B", "0150") !== "" && dentalStreetKey("Storgata 5B", "0150") === dentalStreetKey("2. etg, STORGATA 5 b", "0150"), "s2: the same doorway, however it is written");
  ok(new Set([["Storgata 5", "0150"], ["Storgata 5B", "0150"], ["Storgata 5", "0151"], ["Storgata 6", "0150"]].map(([a, p]) => dentalStreetKey(a, p))).size === 4, "s3: another letter, number or postnummer is another doorway");
  eq([dentalStreetKey("Storgata 5", null), dentalStreetKey("Storgata 5", "150")], ["", ""], "s4: without a postnummer it says none");

  const env = process.env;
  const prevEnv = Object.fromEntries([...SWITCHES, "DENTAL_DB_PATH"].map((k) => [k, env[k]]));
  const set = (values: Record<string, string | null>): void => { for (const [k, v] of Object.entries(values)) if (v === null) delete env[k]; else env[k] = v; };
  set({ DENTAL_DESIGN_V2_ENABLED: "1", DENTAL_GATEKART_ENABLED: "1", DENTAL_FORHANDSVISNING_KEY: null, DENTAL_DB_PATH: ":memory:" });
  const prevLog = console.log;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dental-gatekart-"));
  let server: http.Server | null = null;
  const restoreModules = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
    "../database/db-factory", "../services/dental-store", "../services/dental-area-facts", "../services/dental-kart", "../services/dental-geocode-worker", "../services/dental-porselen-filer",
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
    const geocode = require("../services/dental-geocode-worker") as typeof import("../services/dental-geocode-worker");
    const { dentalForhandsvisning } = require("../middleware/dental-forhandsvisning") as typeof import("../middleware/dental-forhandsvisning");
    const { DENTAL_PREVIEW_COOKIE } = require("../services/dental-design-flags") as typeof import("../services/dental-design-flags");
    const { __resetDentalSearchGazetteerForTesting } = require("../services/dental-search-gazetteer") as typeof import("../services/dental-search-gazetteer");
    console.log = prevLog;

    // The packed files as the build step leaves them (built for real in src/porselen/porselen.test.ts).
    filer = require("../services/dental-porselen-filer") as typeof import("../services/dental-porselen-filer");
    const entries: Record<string, string> = {};
    const files: Record<string, { type: string; bytes: number }> = {};
    for (const e of ["forside", "side", "klinikker", "porselen-sans.woff2", "norge-bred.webp", "norge-bred-liten.webp", "norge-hoy.webp", "norge-hoy-liten.webp"]) {
      const name = e.includes(".") ? e.replace(/\.(?=[^.]+$)/, "-0a1b2c3d.") : `${e}-0a1b2c3d.js`;
      entries[e] = name;
      files[name] = { type: e.includes(".") ? "image/webp" : "text/javascript; charset=utf-8", bytes: 1 };
      fs.writeFileSync(path.join(tmp, name), "x");
    }
    fs.writeFileSync(path.join(tmp, "manifest.json"), JSON.stringify({ entries, files }));
    filer.__setPorselenDirForTesting(tmp);

    let org = 927200000;
    const add = (navn: string, more: Record<string, unknown> = {}): { id: string; org: string } => {
      const org_nr = String(++org);
      const cols: Record<string, unknown> = { catalog_class: "klinikk", organisasjonsform: "AS", postnummer: "0150", ...more };
      const id = store.createDentalAgent({ navn, org_nr, poststed: "OSLO", fylke: "Oslo", telefon: "22110099" } as any);
      db.prepare(`UPDATE dental_agents SET ${Object.keys(cols).map((c) => `${c} = @${c}`).join(", ")} WHERE id = @id`).run({ ...cols, id });
      return { id, org: org_nr };
    };
    const reset = (): void => {
      __resetDentalSearchGazetteerForTesting(); areaFacts.__resetDentalAreaFactsForTesting(); seo.__resetDentalSitemapCacheForTesting();
      kartService.__resetDentalKartForTesting(); kart.__resetDentalKartPointsForTesting();
    };

    // ── the clinics ──
    const HOME = { lat: 59.98765, lng: 10.65432 };
    const DOOR = [59.9123, 10.7346, 0];
    add("SOLBERG TANNKLINIKK AS", { lat: 59.91234, lng: 10.73456, adresse: "2. etasje, Storgata 5", available_specialties: '["kjeveortopedi"]' });
    add("HJEMME TANN AS", { lat: 59.93, lng: 10.7, adresse: "c/o Per Testmann, Lillegata 3" });
    add("AVVIST TANN AS", { lat: 59.94, lng: 10.71, adresse: "Torggata 9", verification_status: "rejected" });
    add("UTEN PUNKT AS", { adresse: "Kirkegata 2" });
    // Companies the site does not show: their address may be the owner's home, and it is not on the map.
    add("EIERSKAP TANN AS", { lat: 59.94, lng: 10.71, adresse: "Torggata 11", catalog_class: "holding" });
    add("TANNTEKNIKK AS", { lat: 59.94, lng: 10.71, adresse: "Torggata 13", catalog_class: "lab_leverandor" });
    add("NEDLAGT TANN AS", { lat: 59.94, lng: 10.71, adresse: "Torggata 15", is_inactive: 1 });
    add("LEILIGHET TANN AS", { lat: 59.94, lng: 10.71, adresse: "Leilighet 16, Torggata 17" });
    add("NABOBYDEL TANN AS", { lat: 59.95, lng: 10.8, adresse: "Fjellgata 1", postnummer: "0560" });
    const enk = (navn: string, adresse: string, more: Record<string, unknown> = {}) => add(navn, { organisasjonsform: "ENK", ...HOME, adresse, ...more });
    const same = enk("KARI TESTDATTER", "Storgata 5");
    const lower = enk("OLA TESTMANN", "STORGATA 5, 3. etg", { organisasjonsform: " enk " });
    const unknown = enk("TANNLEGE UKJENT FORM", "Storgata 5", { organisasjonsform: null });
    const apart: Array<[string, { org: string }]> = [
      ["another number", enk("ANNET NUMMER", "Storgata 7")], ["another postnummer", enk("ANNET POSTNUMMER", "Storgata 5", { postnummer: "0560" })],
      ["a dwelling's number", enk("BOLIG", "Bruksenhetsnummer H0201, Storgata 5")], ["«c/o» a person", enk("HOS NOEN", "c/o Liv Testdatter, Storgata 5")],
      ["a company at what may be a home", enk("SAMME HJEM", "Lillegata 3")], ["a rejected company", enk("SAMME SOM AVVIST", "Torggata 9")],
      ["a holding company", enk("SAMME SOM EIERSKAP", "Torggata 11")], ["a dental laboratory", enk("SAMME SOM TEKNIKK", "Torggata 13")], ["a company that has closed", enk("SAMME SOM NEDLAGT", "Torggata 15")],
      ["a company in a flat", enk("SAMME SOM LEILIGHET", "Torggata 17")], ["a flat", enk("I LEILIGHET", "Leilighet 16, Storgata 5")], ["with a person's name", enk("HOS NAVN", "Liv Testdatter, Storgata 5")], ["a company without a point", enk("SAMME SOM UTEN PUNKT", "Kirkegata 2")],
      ["a company named only by Google", enk("GOOGLE ADRESSE", "Storgata 5", {
        telefon: "+4722330077", field_provenance: JSON.stringify({ address: [{ source_type: "google_places", value: "Storgata 5", fetched_at: "2026-09-01T10:00:00.000Z" }] }),
      })],
    ];
    enk("TANNREGULERING TESTESEN", "Fjellgata 8", { postnummer: "0560", available_specialties: '["kjeveortopedi"]' });
    for (let i = 1; i <= 3; i++) add(`BERGEN TANN ${i} AS`, { poststed: "BERGEN", fylke: "Vestland", lat: 60.39 + i / 1000, lng: 5.32, postnummer: "5003", adresse: `Strandgaten ${i}` });
    reset();

    const app = express();
    app.set("trust proxy", 1);
    app.use(dentalForhandsvisning);
    app.use(kart.default as any);
    app.use(seo.default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (p: string, cookie = "", host = HOST) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      http.request({ host: "127.0.0.1", port, path: encodeURI(p), agent: false, headers: { "User-Agent": "Mozilla/5.0 Chrome/131.0.0.0", Host: host, Accept: "*/*", ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
      }).on("error", reject).end();
    });

    // ── d ──
    const POINTS = "/api/kart/tannlege", SELECTION = "/api/kart/tannlege/utvalg";
    const all = JSON.parse((await get(POINTS)).body) as any[][];
    const point = (key: string): unknown => all.find((r) => r[4] === key)?.slice(0, 3) ?? null;
    eq(point(same.org), DOOR, "d1: a sole proprietor in a company's doorway stands where the company does, exact");
    eq(point(lower.org), DOOR, "d1: also when the form and the address are written otherwise");
    eq(point(unknown.org), DOOR, "d1: also a clinic whose form is unknown");
    for (const [what, one] of apart) ok((point(one.org) as number[] | null)?.[2] === 1, `d2: ${what}: only about there`, point(one.org));
    const homes = /59\.98|10\.65/;
    const said = [["all points", JSON.stringify(all)], ...(await Promise.all(["/", "/sok", "/sted/oslo", `/klinikk/id/${same.id}`, `/klinikk/id/${unknown.id}`].map(async (p) => [p, (await get(p)).body])))] as Array<[string, string]>;
    for (const [what, text] of said) ok(!homes.test(text), `d3: ${what}: a sole proprietor's own coordinates are not there`, text.match(homes)?.[0]);

    // ── g ──
    const asked: string[] = [];
    const kartverket = (known: Record<string, [number, number]>): typeof fetch => (async (url: string) => {
      const q = new URL(String(url)).searchParams.get("sok")!;
      asked.push(q);
      const hit = Object.entries(known).find(([street]) => q.startsWith(`${street} 0`))?.[1];
      return { ok: true, json: async () => ({ adresser: hit ? [{ representasjonspunkt: { lat: hit[0], lon: hit[1] } }] : [] }) };
    }) as unknown as typeof fetch;
    const known = kartverket({ "Schweigaards gate 6": [59.909, 10.76], "Nygata 4": [59.915, 10.75] });
    const tick = (limit = 50) => geocode.geocodeTick(limit, { fetchImpl: known, sleep: async () => { /* no waiting */ }, pauseBlock: () => null as any });
    const at = (id: string) => db.prepare("SELECT lat, lng, geocode_confidence AS c FROM dental_agents WHERE id = ?").get(id);
    db.prepare("UPDATE dental_agents SET geocode_confidence = 'no_match' WHERE lat IS NULL").run();
    await tick(); // «Kirkegata 2» is given up again, by the same words
    asked.length = 0;
    const floor = add("ETASJE TANN AS", { adresse: "4. etasje, Schweigaards gate 6" });
    const plain = add("NYGATA TANN AS", { adresse: "Nygata 4" });
    const owner = add("EIER TESTMANN", { organisasjonsform: "ENK", adresse: "4. etasje, Schweigaards gate 6" });
    const flat = add("BOLIG TANN AS", { adresse: "Bolignummer 049, Schweigaards gate 6" });
    const guest = add("HOS EIER TANN AS", { adresse: "c/o Per Testmann, Schweigaards gate 6" });
    const given = add("GITT OPP TANN AS", { adresse: "Solsenteret, Nygata 4", geocode_confidence: "no_match" });
    const lost = add("FINNES IKKE TANN AS", { adresse: "Solsenteret, Ukjentveien 4", geocode_confidence: "no_match" });
    await tick(5);
    eq([at(floor.id), at(plain.id)], [{ lat: 59.909, lng: 10.76, c: "medium" }, { lat: 59.915, lng: 10.75, c: "high" }], "g1: a company's street is found without its floor, and an address found at once is as before");
    eq([owner, guest, flat].map((o) => at(o.id)), Array(3).fill({ lat: null, lng: null, c: "no_match" }), "g2: a sole proprietor's street, and one a person lives at, is not looked up alone");
    ok(!asked.some((q) => q.startsWith("Schweigaards") && asked.indexOf(q) !== asked.lastIndexOf(q)), "g2: nor asked for twice", asked);
    eq((at(given.id) as any).c, "no_match", "g3: a full batch leaves those given up earlier alone");
    await tick();
    eq([at(given.id), (at(lost.id) as any).c], [{ lat: 59.915, lng: 10.75, c: "medium" }, "no_match"], "g3: with room in the batch they get one more look, by the street");
    const before = asked.length;
    await tick();
    eq(asked.length, before, "g4: and not another in the same run of the server");
    geocode.__resetDentalGeocodeForTesting();
    reset();

    // ── u ──
    const points = new Set((JSON.parse((await get(POINTS)).body) as any[][]).map((r) => r[4]));
    const selection = async (q: string) => { const r = await get(`${SELECTION}?${q}`); return { status: r.status, ...(r.status === 200 ? JSON.parse(r.body) as { antall: number; nokler: string[] | null } : { antall: -1, nokler: null }) }; };
    const everyone = await selection("");
    ok(everyone.nokler === null && everyone.antall > 20, "u1: without a choice it is everyone, and no list of them", everyone);
    for (const [page, q] of [["/sted/oslo", "sted=oslo"], ["/sted/bergen", "sted=bergen"], ["/fylke/Vestland", "fylke=Vestland"], ["/spesialitet/kjeveortopedi", "spesialitet=kjeveortopedi"], ["/sok?q=solberg", "q=solberg"], ["/sok?q=bergen", "q=bergen"], ["/sok?q=finnesikke", "q=finnesikke"]] as const) {
      const [r, html] = [await selection(q), (await get(page)).body];
      const own = /data-gatekart="([^"]*)"/.exec(html)?.[1]?.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
      const listed = html.split('class="kk" role="listitem"').length - 1;
      const placed = (html.match(/class="kk" role="listitem" data-p=/g) ?? []).length;
      ok(r.status === 200 && r.antall === listed && r.nokler?.length === placed && r.nokler.every((k) => points.has(k)), `u2: ${page}: as many as the page lists, and those the map can place`, { r, listed, placed });
      if (r.antall) eq(own && JSON.parse(own).valg && new URLSearchParams(JSON.parse(own).valg).toString(), new URLSearchParams(q).toString(), `u3: ${page}: its button asks for the same`);
    }
    for (const q of ["sted=finnesikke", "kommune=finnesikke", "fasett=finnesikke&sted=oslo"]) eq((await selection(q)).status, 404, `u4: ${q}: no such page`);
    eq((await get(`${SELECTION}?sted=oslo`, "", "rettfrabonden.com")).status, 404, "u5: only on Finn-tannlege");

    // ── p ──
    const words = Object.values(DENTAL_GATEKART_TEKST).filter((t): t is string => typeof t === "string");
    const line = "Når du åpner det, henter nettleseren din kartbildene rett fra Kartverket.";
    ok(words.some((t) => t.includes(line)), "p0: the line on /personvern is one of the texts");
    const withMap = ["/", "/sok", "/sted/oslo", "/fylke/Oslo", "/spesialitet/kjeveortopedi", `/klinikk/id/${same.id}`];
    for (const p of withMap) {
      const html = (await get(p)).body;
      ok(html.split("data-gatekart=").length === 2 && html.includes(DENTAL_GATEKART_TEKST.apne) && html.split('id="gk-tekst"').length === 2, `p1: ${p}: one button and its words`);
      ok(/<button[^>]*data-gatekart=[^>]* hidden|<button[^>]* hidden[^>]*data-gatekart=/.test(html), `p1: ${p}: hidden until the script can open the map`);
      ok(!/kartverket\.no/.test(html), `p2: ${p}: nothing on it asks Kartverket`);
      const json = /<script type="application\/json" id="gk-tekst">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
      ok(!json.includes("<") && !!JSON.parse(json || "{}").lukk, `p1: ${p}: the words can be read`);
    }
    const privacy = (await get("/personvern")).body;
    ok(privacy.includes(line), "p3: /personvern says what Kartverket gets to know");
    const on = /^\s*DENTAL_GATEKART_ENABLED\s*=\s*['"]1['"]/m.test(fs.readFileSync(path.join(__dirname, "../../fly.toml"), "utf8"));
    ok(!on || /Sist oppdatert: (\S{10})/.exec(privacy)![1]! >= "2026-12-26", "p3: and the day it was turned on is the day /personvern changed");
    for (const [what, flags] of [["off", { DENTAL_GATEKART_ENABLED: null }], ["the new look off", { DENTAL_GATEKART_ENABLED: "1", DENTAL_DESIGN_V2_ENABLED: null }]] as const) {
      set({ DENTAL_DESIGN_V2_ENABLED: "1", DENTAL_FORHANDSVISNING_KEY: "gatekart-nokkel-for-test-0123456789", ...flags });
      reset();
      for (const p of [...withMap, "/personvern"]) {
        const html = (await get(p)).body;
        ok(!/data-gatekart|gk-tekst/.test(html) && !html.includes(line) && !html.includes(DENTAL_GATEKART_TEKST.apne), `p4: ${what}: ${p}: no trace of the street map`);
      }
      eq((await get(`${SELECTION}?sted=oslo`)).status, 404, `p4: ${what}: its address is a 404`);
      const link = await new Promise<string>((resolve, reject) => { http.get({ host: "127.0.0.1", port, path: "/forhandsvisning/gatekart-nokkel-for-test-0123456789", headers: { Host: HOST } }, (res) => { res.resume(); resolve(String(res.headers["set-cookie"] ?? "").split(";")[0]!); }).on("error", reject); });
      ok(link.startsWith(`${DENTAL_PREVIEW_COOKIE}=`) && (await get("/sted/oslo", link)).body.includes("data-gatekart=") && (await get(`${SELECTION}?sted=oslo`, link)).status === 200, `p5: ${what}: with the secret link it is there`, link);
    }
  } catch (err: any) {
    failed++;
    failures.push(`threw: ${err?.stack || err}`);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    filer?.__setPorselenDirForTesting(null);
    for (const [k, v] of Object.entries(prevEnv)) if (v === undefined) delete env[k]; else env[k] = v;
    restoreModules();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runDentalGatekartTests({ log: process.argv.includes("--log") }).then((r) => {
    console.log(`dental gatekart: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed ? 1 : 0);
  });
}
