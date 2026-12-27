/**
 * rfb-veien-felt.test.ts — A2A dev-request 2026-12-25-veien-dit-kart-paa-
 * profilene, slice S3a: «Veien dit» on Rett fra Bonden's new profile page.
 *
 *   f1  the flag off: no trace of it on any look of the profile. On: the old
 *       look and the English page are the same to the last byte, and the new
 *       one differs by the panel, the link and nothing else.
 *   f2  the link without script: the route for a street address, the search
 *       without one. An owner's hidden address is in neither, and that
 *       profile asks nobody where they are.
 *   f3  the panel: what it says, hidden until the script opens it, Mapbox'
 *       credit, nothing loaded from others.
 *   f4  the secret preview: the panel and its two POST addresses, for that
 *       browser only; Opplevagent's address stays closed.
 *   f5  the count: a number per day, profile and kind; robots marked, our own
 *       visits not counted, nothing in contact_clicks, deleted in time.
 *   f6  the privacy page says so only while it is on.
 *   f7  the script asks once, on a press, and stores nothing.
 *   f8  the map (S3b) is told of the road only while the panel is open, gets the line alone, and keeps nothing; the
 *       panel can be closed. How the line is laid out is tried in src/kart3d/kart3d.test.ts (m15).
 *
 * What the panel does in a browser is tried by hand (docs/testmiljo.md).
 * Own :memory: database and loopback server; the router is a stub.
 *
 * Exported runRfbVeienFeltTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-veien-felt.test.ts --log
 */
import Database from "better-sqlite3";
import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { __initSchemaForTesting, __peekDbForTesting, __setDbForTesting } from "../database/init";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const FLAG = "VEIEN_DIT_RFB_ENABLED";
const LOOK = "RFB_PROFIL_V2_ENABLED";
const KEY = "RFB_FORHANDSVISNING_KEY";
const ENV_KEYS = [
  FLAG, LOOK, KEY, "VEIEN_DIT_OPPLEVAGENT_ENABLED", "RFB_KARTKORT_ENABLED", "RFB_SIDER_V2_ENABLED", "RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_LISTER_V2_ENABLED",
  "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "ROUTING_PROVIDER", "OSRM_BASE_URL", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH",
];
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ASK = "/api/marketplace/veien-dit";
const TALL = `${ASK}/tall`;
const POS = { lat: 59.914, lng: 10.752 };

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }

export async function runRfbVeienFeltTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (opts.log) console.info(`  ✓ ${label}`); return; }
    failed++;
    failures.push(`✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`);
    if (opts.log) console.info(`  ${failures[failures.length - 1]}`);
  };
  const same = (a: unknown, b: unknown, label: string): void => ok(JSON.stringify(a) === JSON.stringify(b), label, { a, b });

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const prevDb = __peekDbForTesting();
  const prevLog = console.log;
  const db = new Database(":memory:");
  const files = require("../services/rfb-kart-filer") as typeof import("../services/rfb-kart-filer");
  const enforce = require("../owner-features/enforce") as typeof import("../owner-features/enforce");
  const geocoding = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const service = require("../services/veien-dit-service") as typeof import("../services/veien-dit-service");
  const kart = require("../services/rfb-kart") as typeof import("../services/rfb-kart");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "rfb-veien-"));
  let server: http.Server | null = null;
  try {
    for (const k of ENV_KEYS) setEnv(k, null);
    env.DENTAL_DB_PATH = prevEnv.DENTAL_DB_PATH ?? ":memory:";
    env.EXPERIENCES_DB_PATH = prevEnv.EXPERIENCES_DB_PATH ?? ":memory:";
    __setDbForTesting(db as any);
    if (!opts.log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    kart.__resetMapPointsForTesting();
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    geocoding.__setGeocodingFetchForTesting((async () => new Response('{"navn":[],"kommuner":[],"adresser":[]}', { status: 200, headers: { "content-type": "application/json" } })) as any);
    const routed: string[] = [];
    service.__setVeienDitRouterForTesting((async (url: any) => {
      routed.push(String(url));
      return Response.json({ routes: [{ distance: 127_000, duration: 5160, geometry: { coordinates: [[10.752, 59.914], [11.07, 60.79]] }, legs: [{ steps: [{ mode: "driving" }] }] }] });
    }) as any);
    env.ROUTING_PROVIDER = "osrm";
    env.OSRM_BASE_URL = "http://osrm.example.invalid";
    const packed = (entries: Record<string, string>): void => {
      const dir = fs.mkdtempSync(path.join(temp, "ut-"));
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ entries, files: {} }));
      files.__setKart3dDirForTesting(dir);
    };
    const SCRIPTS = { profil: "profil-AAAA1111.js", veien: "veien-BBBB2222.js" };
    packed(SCRIPTS);

    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const mk = (name: string, knowledge: Record<string, unknown>): string => {
      const a = (marketplaceRegistry as any).register({
        name, description: `${name} selger mat fra egen gård.`, provider: name, contactEmail: "x@example.invalid", url: "https://x.example.invalid", role: "producer",
        location: { lat: 60.794512, lng: 11.067891, city: "Hamar" }, categories: ["dairy"], tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      db.prepare("UPDATE agents SET geo_precision = 'address' WHERE id = ?").run(a.id);
      knowledgeService.upsertKnowledge(a.id, knowledge as any);
      return a.id;
    };
    const farm = mk("Storgården & sønn", { address: "Gardsvegen 12", postalCode: "2317", phone: "+47 912 34 567" });
    mk("Uten gate", { address: "2317 Hamar", phone: "912 00 001" });
    (marketplaceRegistry as any).invalidateCache?.();
    const [PAGE, NO_STREET] = ["/produsent/storgarden-sonn", "/produsent/uten-gate"];

    const { rfbForhandsvisning, RFB_PREVIEW_POSTS } = require("../middleware/rfb-forhandsvisning") as typeof import("../middleware/rfb-forhandsvisning");
    const api = require("./veien-dit-api") as typeof import("./veien-dit-api");
    const { KART_TEKST, PROFIL_TEKST, VEIEN_TEKST: V } = require("./rfb-undersider-tekster") as typeof import("./rfb-undersider-tekster");
    const { googleRouteUrl } = require("./rfb-veien-felt") as typeof import("./rfb-veien-felt");
    const app = express();
    app.set("trust proxy", true);
    app.use(express.json()); // as in src/index.ts: before the preview
    app.use(rfbForhandsvisning);
    app.use((req: any, _res, next) => {
      req.lang = /^\/en(\/|$)/.test(req.path) ? "en" : "no";
      if (req.lang === "en") req.url = req.url.replace(/^\/en\/?/, "/");
      next();
    });
    api.mountVeienDit(app);
    app.use((require("./seo") as typeof import("./seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const ask = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}, raw?: string) => new Promise<Answer>((resolve, reject) => {
      http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { "User-Agent": CHROME, Host: "rettfrabonden.com", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      }).on("error", reject).end(body === undefined ? raw : JSON.stringify(body));
    });
    const page = async (p: string, headers?: Record<string, string>) => (await ask("GET", p, undefined, headers)).body;
    /** The address of «Veien dit» at the top of the page. */
    const way = (html: string) => new RegExp(`<a class="pf2-knapp[^"]*"[^>]*href="([^"]+)"[^>]*>${PROFIL_TEKST.veien}</a>`).exec(html)?.[1].replace(/&amp;/g, "&") ?? "";

    // ── f1: off, and what it changes ──
    const all = () => Promise.all([PAGE, NO_STREET, `/en${PAGE}`].map((p) => page(p)));
    const oldLook = await all();
    setEnv(LOOK, "1");
    const off = await all();
    ok(off[0].includes('class="v3 pf2"') && [...oldLook, ...off].every((h) => h.length > 5000 && !/pf2-veien|veien-BBBB|maps\/dir|Mapbox/.test(h)), "f1a: off: no trace of it, in either look or language");
    const SEARCH = `https://www.google.com/maps/search/${encodeURIComponent("Storgården & sønn, Gardsvegen 12, Hamar, Norge")}`;
    ok(way(off[0]) === SEARCH, "f1b: off: the button is the search, as before", way(off[0]));
    setEnv(FLAG, "1");
    const on = await all();
    same(on[2] === off[2], true, "f1c: on: the English page is the same to the last byte");
    const without = on[0].replace(/\n {8}<div class="pf2-glass pf2-veien"[\s\S]*?<script type="module" src="\/kart3d\/veien-BBBB2222\.js"><\/script>/, "")
      .replace(/ id="pf2-veien-lenke" href="[^"]+"/, ` href="${SEARCH.replace(/&/g, "&amp;")}"`);
    ok(without !== on[0] && without === off[0], "f1d: on: the new look differs by the panel and the link, and nothing else", without.length - off[0].length);
    setEnv(LOOK, null);
    same((await all()).map((h, i) => h === oldLook[i]), [true, true, true], "f1e: on: the old look is the same to the last byte");
    setEnv(LOOK, "1");

    // ── f2: the link ──
    const ROUTE = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent("Storgården & sønn, Gardsvegen 12, Hamar, Norge")}`;
    ok(way(on[0]) === ROUTE && googleRouteUrl("Å & Ø") === "https://www.google.com/maps/dir/?api=1&destination=%C3%85%20%26%20%C3%98", "f2a: a street address: the route there", way(on[0]));
    ok(way(on[1]).startsWith("https://www.google.com/maps/search/") && !on[1].includes("maps/dir"), "f2b: none: the search, on the page and in the panel", way(on[1]));
    ok(!on[1].includes(V.aapne) && on[1].includes(">Vis på Google Maps</a>"), "f2c: and the panel does not call it a route");
    packed({ profil: SCRIPTS.profil });
    const linkOnly = await page(PAGE);
    ok(way(linkOnly) === ROUTE && !linkOnly.includes("pf2-veien"), "f2d: a server without the script: the link alone");
    packed(SCRIPTS);
    {
      const { OWNER_FEATURE_REGISTRY } = require("../owner-features/registry") as typeof import("../owner-features/registry");
      const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
      const live = OWNER_FEATURE_REGISTRY.map((e) => (e.key === "contact.address" ? { ...e, status: "live" as const } : e));
      setEnv("OWNER_FEATURES_ENFORCE", "1");
      setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", `rfb:${farm}`);
      enforce.__setEnforceRegistryForTesting(live);
      try {
        setOwnerFeatureValue("rfb", farm, "contact.address", "place", { actor: "owner" }, { db, registry: live });
        kart.__resetMapPointsForTesting();
        const hidden = await page(PAGE);
        ok(!/Gardsvegen|60\.79|11\.06/.test(decodeURIComponent(way(hidden))) && !hidden.includes("Gardsvegen") && way(hidden).startsWith("https://www.google.com/maps/search/"), "f2e: «Bare sted»: the address is in no link", way(hidden));
        ok(!hidden.includes("pf2-veien"), "f2f: and nobody is asked where they are for an answer that will not come");
      } finally {
        enforce.__setEnforceRegistryForTesting(null);
        setEnv("OWNER_FEATURES_ENFORCE", null);
        setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", null);
        db.prepare("DELETE FROM owner_feature_settings").run();
        kart.__resetMapPointsForTesting();
      }
    }

    // ── f3: the panel ──
    const panel = /<div class="pf2-glass pf2-veien"[\s\S]*?<script type="application\/json" id="pf2-veien-data">/.exec(on[0])![0];
    ok(/^<div class="pf2-glass pf2-veien" id="pf2-veien" role="group" aria-label="Veien dit" hidden>/.test(panel), "f3a: closed until the script opens it, and has a name", panel.slice(0, 120));
    ok(panel.indexOf(V.sporsmaal) > 0 && panel.indexOf(V.sporsmaal) < panel.indexOf(`>${V.ja}</button>`) && /<p class="pf2-veien-svar" role="status"><\/p>/.test(panel), "f3b: what the position is for, then the button, then the place for the answer");
    ok(panel.includes(`href="${ROUTE.replace(/&/g, "&amp;")}" target="_blank" rel="noopener">${V.aapne}</a>`), "f3c: the way on to Google Maps");
    ok(/<div data-veien="kilde" hidden><div class="mbx">/.test(panel) && panel.includes('alt="Mapbox"') && panel.includes("Bilkjøring kan være farlig."), "f3d: Mapbox' credit and notice, hidden until there is a route");
    ok(!/ (?:src|srcset)="(?!data:)/.test(panel) && !/ on\w+="/.test(panel), "f3e: nothing in it is loaded, and there is no code in the tags");
    const data = JSON.parse(/id="pf2-veien-data">([\s\S]*?)<\/script>/.exec(on[0])![1]);
    same([data.id, data.svar, data.tall, Object.keys(data).length], [farm, ASK, TALL, 4], "f3f: the script is told the profile and the two addresses, no place");
    same(Object.keys(data.tekst).filter((k) => /personvern/.test(k)), [], "f3g: and not the words of the privacy page");

    // ── f5: the count ──
    const rows = () => db.prepare("SELECT agent_id, kind, is_bot, n FROM rfb_veien_dit_daily ORDER BY kind, is_bot").all() as any[];
    const clicks = () => (db.prepare("SELECT COUNT(*) AS n FROM contact_clicks").get() as { n: number }).n;
    const good = { id: farm, kind: "aapnet" };
    const before = clicks();
    const counted = await ask("POST", TALL, good);
    same([counted.status, counted.body, counted.headers["cache-control"], counted.headers["set-cookie"]], [204, "", "no-store", undefined], "f5a: an empty answer");
    await ask("POST", TALL, good);
    await ask("POST", TALL, { id: farm, kind: "google_maps" });
    await ask("POST", TALL, good, { "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" });
    const counts = [{ agent_id: farm, kind: "aapnet", is_bot: 0, n: 2 }, { agent_id: farm, kind: "aapnet", is_bot: 1, n: 1 }, { agent_id: farm, kind: "google_maps", is_bot: 0, n: 1 }];
    same(rows(), counts, "f5b: a number per profile and kind, robots marked");
    for (const bad of [{}, [], { id: farm }, { id: farm, kind: "email" }, { id: 1, kind: "aapnet" }, { id: "a b", kind: "aapnet" }, { ...good, lat: 60.1, lng: 11 }]) ok((await ask("POST", TALL, bad)).status === 400, `f5c: ${JSON.stringify(bad)} is refused`);
    same([(await ask("POST", TALL, { ...good, id: "finnes-ikke" })).status, (await ask("POST", TALL, good, { Cookie: "_rfb_owner=1" })).status], [204, 204], "f5d: a made-up profile and we ourselves get the same answer");
    ok((await ask("POST", TALL, good, { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" })).status === 403 && (await ask("GET", TALL)).status === 404, "f5e: not from another site, and nothing to read there");
    same(rows(), counts, "f5f: none of them was counted");
    ok(clicks() === before, "f5g: contact_clicks is not touched");
    same((db.prepare("PRAGMA table_info(rfb_veien_dit_daily)").all() as any[]).map((c) => c.name), ["day", "agent_id", "kind", "is_bot", "n"], "f5h: there is no column for a position, a visit or an address");
    const tall = require("../services/rfb-veien-tall") as typeof import("../services/rfb-veien-tall");
    same(tall.summarizeVeien(db, "2000-01-01", "2999-01-01"), { aapnet: 2, google_maps: 1, profiler: [{ id: farm, aapnet: 2, google_maps: 1 }] }, "f5i: the sums are people's");
    const old = () => db.prepare("INSERT OR REPLACE INTO rfb_veien_dit_daily VALUES ('2020-01-01', 'x', 'aapnet', 0, 1)").run();
    const { analyticsService } = require("../services/analytics-service") as typeof import("../services/analytics-service");
    old();
    await analyticsService.runAutoPruneAsync({ daysToKeep: 60 });
    const nightly = rows();
    old();
    analyticsService.runAutoPrune({ daysToKeep: 60 });
    same([nightly, rows()], [counts, counts], "f5j: old numbers are deleted by the nightly job, and by the one started by hand");
    ok(V.personvern.includes(`etter ${tall.VEIEN_TALL_KEEP_DAYS} dager`), "f5k: after as many days as the privacy page says");

    // ── f6: the privacy page ──
    const plain = (html: string) => html.replace(/<[^>]+>/g, "");
    const [saysNo, saysEn] = [await page("/personvern"), await page("/en/personvern")];
    ok([`${PROFIL_TEKST.veien}: ${V.personvern}`, V.personvernMottaker, V.personvernUtenfor].every((t) => plain(saysNo).includes(t)), "f6a: on: what is sent, to whom and where");
    setEnv(FLAG, null);
    const [offNo, offEn] = [await page("/personvern"), await page("/en/personvern")];
    // Mapbox is also asked by the route search, which has no switch, so its name stays when «Veien dit» is off.
    ok(!offNo.includes("Veien dit") && [V.personvern, V.personvernMottaker, V.personvernUtenfor].every((t) => !plain(offNo).includes(t)) && !/Mapbox[^<]*posisjonen din/.test(plain(offNo).split("Kartverket og Mapbox.")[0]!) && offEn === saysEn, "f6b: off: not a word about «Veien dit»");
    ok([saysNo, offNo].every((h) => plain(h).includes("Når du søker langs en reiserute, kan Kartverket få stedsnavnene du skriver, og Mapbox (USA) får koordinatene til stedene for å regne ut kjøreruta.")), "f6d: the route search is described with the switch on and off");
    const cut = [`\n    <p><strong>${PROFIL_TEKST.veien}:</strong> ${V.personvern}</p>`, `\n      <li>${V.personvernMottaker.replace("Mapbox", "<strong>Mapbox</strong>")}</li>`, `\n      <li>${V.personvernUtenfor}</li>`]
      .reduce((html, part) => html.replace(part, ""), saysNo);
    const [dated, undated] = ["Sist oppdatert: 27. desember 2026", "Sist oppdatert: 26. desember 2026"];
    ok(saysNo.split(dated).length === 2 && !saysNo.includes(undated) && offNo.split(undated).length === 2, "f6e: the page is dated the day it began to say so, and the day before with the switch off");
    ok(cut.replace(dated, undated) === offNo, "f6c: and the page is otherwise the same to the last byte");

    // ── f4: the secret preview, with the flag off ──
    same((await Promise.all([ASK, TALL].map((p) => ask("POST", p, p === ASK ? { id: farm, ...POS } : good)))).map((r) => [r.status, r.body]), [[404, "not found"], [404, "not found"]], "f4a: off: both addresses are 404");
    const secret = "test-".repeat(8);
    setEnv(KEY, secret);
    setEnv(LOOK, null);
    const cookie = String((await ask("GET", `/forhandsvisning/${secret}`)).headers["set-cookie"]?.[0]).split(";")[0];
    ok((await page(PAGE, { Cookie: cookie })).includes('id="pf2-veien"') && plain(await page("/personvern", { Cookie: cookie })).includes(V.personvern), "f4b: the panel, and what the privacy page says");
    routed.length = 0;
    const mine = await ask("POST", ASK, { id: farm, ...POS }, { Cookie: cookie });
    ok(mine.status === 200 && JSON.parse(mine.body).resultat === "rute" && /no-store/.test(String(mine.headers["cache-control"])) && routed.length === 1, "f4c: the question is answered", mine);
    same([(await ask("POST", TALL, good, { Cookie: cookie })).status, rows()], [204, counts], "f4d: and the visit is not counted: it is ours");
    for (const [label, headers] of [["another browser", {}], ["a made-up cookie", { Cookie: "rfb_forhandsvisning=1" }]] as Array<[string, Record<string, string>]>) {
      same((await Promise.all([ASK, TALL].map((p) => ask("POST", p, good, headers)))).map((r) => r.status), [404, 404], `f4e: ${label}: 404 at the same time`);
    }
    same([(await ask("POST", api.VEIEN_DIT_PATHS.opplevagent, { id: farm, ...POS }, { Cookie: cookie })).status, (await ask("POST", api.VEIEN_DIT_PATHS.opplevagent, { id: farm, ...POS }, { Cookie: cookie, Host: "opplevagent.no" })).status, (await ask("POST", ASK, { id: farm, ...POS }, { Cookie: cookie, Host: "opplevagent.no" })).status],
      [404, 404, 404], "f4f: Opplevagent's address stays closed, and nothing is previewed on its site");
    same(RFB_PREVIEW_POSTS, [api.VEIEN_DIT_PATHS.rfb, api.VEIEN_DIT_TALL_PATH], "f4g: these two are the only writes that are previewed");
    ok(routed.length === 1, "f4h: nothing else reached the router", routed.length);
    // A body that is not JSON fails before the preview is looked at: the same short answer there, and nothing of it elsewhere.
    const broken = (p: string, headers: Record<string, string> = {}) => ask("POST", p, undefined, { "Content-Type": "application/json", "Content-Length": "2", ...headers }, "{,");
    same((await Promise.all([ASK, TALL].map((p) => broken(p, { Cookie: cookie })))).map((r) => [r.status, r.body]), [[400, '{"feil":"ugyldig"}'], [400, '{"feil":"ugyldig"}']], "f4i: broken JSON in the preview");
    ok((await Promise.all([ASK, TALL].map((p) => broken(p)))).every((r) => r.status === 400 && !r.body.includes("ugyldig")), "f4j: and off, no trace of the two addresses");

    // ── f7: the script ──
    const code = fs.readFileSync(path.join(__dirname, "../kart3d/veien.js"), "utf8");
    ok((code.match(/getCurrentPosition/g) ?? []).length === 1 && !/watchPosition|Storage|document\.cookie|indexedDB|history\.|\blocation\.|console\.|https?:|import\b/.test(code), "f7: it asks in one place, and neither stores, logs nor loads anything");

    // ── f8: the panel and the map ──
    ok(new RegExp(`<button type="button" class="pf2-veien-lukk" aria-label="${KART_TEKST.lukk}"></button>`).test(panel), "f8a: the panel has a way out with a name");
    const profil = fs.readFileSync(path.join(__dirname, "../kart3d/profil.js"), "utf8");
    ok(/addEventListener\("veien-dit", \(\{ detail \}\) => \{\s+const now = detail\?\.linje \?\? null;\s+if \(now !== way\) \{ way = now; map\.home\(\); \}\s+\}\);/.test(profil) && !/Storage|console\.|document\.cookie|history\.|fetch\(/.test(profil), "f8b: the map takes the line alone, and keeps and sends nothing");
    ok((code.match(/tellMap\(/g) ?? []).length === 2 && /tellMap\(on \? answer : null\)/.test(code) && /if \(!panel\.hidden\) tellMap\(answer\);/.test(code), "f8c: it is told when there is an answer in an open panel, and when the panel opens and closes");
  } catch (e) {
    ok(false, "the tests threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    files.__setKart3dDirForTesting(null);
    service.__setVeienDitRouterForTesting();
    enforce.__setEnforceRegistryForTesting(null);
    geocoding.__setGeocodingFetchForTesting();
    geocoding.__clearGeocodeCacheForTesting();
    kart.__resetMapPointsForTesting();
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    __setDbForTesting(prevDb as any);
    (require("../services/marketplace-registry") as any).marketplaceRegistry.invalidateCache?.();
    db.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbVeienFeltTests({ log: process.argv.includes("--log") }).then((r) => {
    for (const f of r.failures) console.info(f);
    console.info(`rfb-veien-felt: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
