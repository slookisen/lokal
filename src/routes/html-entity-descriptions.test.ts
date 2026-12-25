/**
 * html-entity-descriptions.test.ts — HTML codes («G&#229;rd») in producer
 * descriptions. On 2026-12-22 GET /api/marketplace/agents gave them raw for 39
 * of 1721 producers (Hevd Håndverksbakeri, Hammer Gård, Koseverden, Noraker
 * Gård …), while the profile page showed the same texts right.
 *
 *   u   the pure functions in services/description-quality.ts, on the codes
 *       that were live (decimal, hex, named, icon-font glyphs, codes for tags)
 *   e   the homepage reader (services/search-enrich.ts) knows the same letters
 *   w   the write doors store decoded text: register(), updateAgent(),
 *       upsertKnowledge(), PUT /admin/knowledge, POST /admin/agents/register;
 *       a stored text is not rewritten by a write that does not touch it
 *   r   every public reader decodes a row that still has the codes: the
 *       /agents list, /search, /discover, /find-match, /umbrellas, /info,
 *       /card, A2A, agent.json, llms-full.txt, page cards, the profile page
 *   x   decoded text never becomes markup on a page
 *   c   page code in a description (the other half of the same scrape error,
 *       17 rows live on 2026-12-22): CSS, scripts and unfilled templates are
 *       a code artifact, hidden by readers and refused by the write doors; a
 *       tag cut off at the end is taken away and the text before it is kept
 *
 * Own :memory: database (__setDbForTesting) and loopback server. No network.
 *
 * Exported runHtmlEntityDescriptionsTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/html-entity-descriptions.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { decodeHtmlEntities, hasHtmlEntity, isJunkDescription, looksLikeCodeArtifact, normalizeProse, readableProse, storableProse, stripHtmlTags } from "../services/description-quality";
import { decodeHtmlEntities as decodeHomepageText } from "../services/search-enrich";
import { slugify } from "../utils/slug";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/** A code a reader would see: «&#229;», «&#xE5;», «&oslash;», «&amp;». */
const VISIBLE_CODE = /&(?:#[xX]?[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]{1,31});/;

// Texts as they were stored in production.
const HEVD = "Hos Hevd bakeri p&#229; Torget finner du det beste av nordisk og italiensk bakerh&#229;ndverk.";
const HEVD_PLAIN = "Hos Hevd bakeri på Torget finner du det beste av nordisk og italiensk bakerhåndverk.";
const HAMMER_ABOUT = "Overnatting og opplevelser p&#xE5; g&#xE5;rd &#8211; tett p&aring; dyr og natur ved Hammervatnet i Levanger.";
const HAMMER_ABOUT_PLAIN = "Overnatting og opplevelser på gård – tett på dyr og natur ved Hammervatnet i Levanger.";
/** Codes that spell markup, and one («<o&k>») that is no tag to the tag rule but is to a browser. */
const HOSTILE = "Vi selger lam &lt;img src=x onerror=alert(2)&gt; og &lt;o&amp;k&gt; &lt;svg/onload=alert(3)&gt; honning fra egen g&#229;rd.";
/** Codes that spell a script. Its tags must not be taken away, or the script is left as prose. */
const HOSTILE_SCRIPT = "Vi selger lam &lt;script&gt;alert(1)&lt;/script&gt; fra egen g&#229;rd.";
/** A real script tag next to a code: the shape a scrape of a page title and its first script gives. */
const SCRIPT_AND_CODE = "Pikselgård &#8211; egg og honning fra gården <script>fbq('init','1234567890');fbq('track','PageView')</script>";
/** A producer's own words with a code, a stray «<» and a name in angle brackets. */
const OWN_WORDS = "Vi selger egg &amp; honning.\n\nInngang: barn <b år gratis. Åpent hver lørdag, ring <Kari Hansen> først.";
const OWN_WORDS_PLAIN = "Vi selger egg & honning.\n\nInngang: barn <b år gratis. Åpent hver lørdag, ring <Kari Hansen> først.";

/** Page code as it was stored: what the scrape found after the page title. */
const FOKHOL = "Fokhol Gård &#8211; Biologisk Dynamisk Jordbruk :root{--wp--preset--aspect-ratio--square";
const FINDAL = "Findal Gård | Et godt sted å være <link rel='stylesheet' id='wp-mediaelement-css' href='https://findal.test/wp-includes/js/mediaelement/wp-mediaelement.min.css";
const FINDAL_PLAIN = "Findal Gård | Et godt sted å være";
const PAGE_CODE: Array<[string, string]> = [
  ["Fokhol", FOKHOL],
  ["Hemlaga på Næs", "Hemlaga på Næs – Historiske Hadeland @font-face {font-family: 'entypo-fontello'; font-weight: normal; font-style: normal; src: url('https://x.test/entypo-fontello.eot'); src:"],
  ["Jæder", "Forside - Jæder :root {--min-viewport: 360;--max-viewport: 1600;--base-font: 10;}.hero-section {min-height: 640px; height: 85vh"],
  ["Litlvea", "Litlvea Gård .textnormal{font-family: \"Crete Round\", \"Open Sans\", \"sans-serif\"; font-style: normal; font-size: 16px"],
  ["Småbruket", "Livet på et sjøbruk i havgapet utenfor Mandal .wp-block-cover,.wp-block-cover-image{align-items:center;background-position:50%;box-sizing:"],
  ["Christensen", "Kaker Brød Lunsj Vår café-meny KONTAKT OSS 0}\"> 0\" v-cloak> {{product.name}} 0 NETTBUTIKK"],
  ["Nøring", "Nøring – Hugleik frå Hardanger \"use strict\";var avia_is_mobile=!1;/Android|webOS/i.test(navigator.userAgent)"],
  ["Spesialgrossisten", "Sør – Godt Lokalt function setREVStartSize(e){ //window.requestAnimationFrame(function() { window.RSIW = window.RSIW===undefined ?"],
];
/** Ordinary text that uses the same signs or words. */
const NOT_PAGE_CODE = [
  "Vi baker cookies, kjeks og granola etter sesong.", "Åpent man-fre {etter avtale}. Følg oss på @media-huset.",
  "Egg: 40 kr; honning: 120 kr; kort: ja.", "Priser {egg: 40 kr} finner du i boden.", "Funksjon (e) og root: hagen er åpen hele året.",
  "Vi bruker moderne teknologi og JavaScript-baserte verktøy i gårdsdriften vår.",
  "Åpningstider {man: 10-16; tir: 10-16}.", "Bestilling {min: 10; maks: 40} egg.", "Levering {order: 3 dager før; pris: 50}.", "Prøv {text: gaver; list: bær}.", "Følg @media (Instagram) for nyheter.",
];

export async function runHtmlEntityDescriptionsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) process.stdout.write(`  ✓ ${label}\n`); return; }
    failed++;
    const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 500)}`}`;
    failures.push(msg);
    if (log) process.stdout.write(`  ${msg}\n`);
  };
  const eq = (actual: unknown, expected: unknown, label: string): void =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), label, { expected, actual });

  // ── u: the pure functions ─────────────────────────────────────────────────
  eq(readableProse(HEVD), HEVD_PLAIN, "u01: decimal codes (Hevd Håndverksbakeri)");
  eq(readableProse(HAMMER_ABOUT), HAMMER_ABOUT_PLAIN, "u02: hex, decimal dash and named codes in one text (Hammer Gård)");
  eq(readableProse("Kaf&eacute; Athena&acute;s &hellip; 10&#x20AC;"), "Kafé Athena´s … 10€", "u03: named letters and signs");
  eq(readableProse("&#xE145; Ring oss &#xE15B; 911 14 477"), "Ring oss 911 14 477", "u04: icon-font glyphs are dropped, without a double space");
  eq(readableProse("a&#160;b&nbsp;c"), "a b c", "u05: non-breaking spaces, numeric and named, become plain spaces");
  eq(readableProse("G&amp;#229;rd &amp;amp; sj&#38;oslash;"), "Gård & sjø", "u06: codes that were encoded twice are fully decoded");
  eq(readableProse("&lt;p&gt;Liamyrane 6&lt;br /&gt;5132 Nyborg&lt;/p&gt;"), "Liamyrane 6\n5132 Nyborg", "u07: tags written as codes are removed (Bakst & Brygghuset)");
  eq(readableProse("a &unknownthing; b & c &copy"), "a &unknownthing; b & c &copy", "u08: unknown names and a bare & are left alone");
  eq([readableProse(null), readableProse(undefined), readableProse("")], [null, undefined, ""], "u09: null, undefined and '' come back as they are");
  const plain = "Vi  selger egg & honning.\n\nÅpent <3 dager> i uka ";
  ok(readableProse(plain) === plain && storableProse(plain) === plain, "u10: text without a code is returned exactly as given, spacing and «<» included");
  eq(storableProse("Skriv til &lt;post@gard.no&gt; for bestilling"), "Skriv til &lt;post@gard.no> for bestilling", "u11: storableProse keeps a «<» that could open a tag as a code");
  eq(readableProse(storableProse("Skriv til &lt;post@gard.no&gt; for bestilling")), "Skriv til <post@gard.no> for bestilling", "u12: … and readers show it as «<»");
  eq(storableProse("Under 5 &lt; 10 kg"), "Under 5 < 10 kg", "u13: a «<» that opens nothing is decoded");
  for (const [i, t] of [HEVD, HAMMER_ABOUT, HOSTILE, "&amp;lt;b&amp;gt;fet&amp;lt;/b&amp;gt;", "&lt;scr&lt;b&gt;ipt&gt;x", "&#xE145;", "&amp;amp;amp;amp;amp;amp; x"].entries()) {
    const s = storableProse(t) as string;
    eq(storableProse(s), s, `u14.${i}: storableProse is idempotent`);
    ok(!/<[a-zA-Z/!?]/.test(s), `u15.${i}: storableProse never gives a «<» that opens a tag`, s);
    eq(readableProse(s), readableProse(t), `u16.${i}: a reader gets the same text before and after the cleanup`);
  }
  eq([hasHtmlEntity("g&#229;rd"), hasHtmlEntity("&#xE145;"), hasHtmlEntity("gård & sjø"), hasHtmlEntity("&unknownthing;"), hasHtmlEntity(null)], [true, true, false, false, false], "u17: hasHtmlEntity");
  eq(decodeHtmlEntities("x&#0;y&#127;z&#150;w&#xD800;"), "xyzw", "u18: control characters and lone surrogates are never emitted");
  eq(decodeHtmlEntities("&constructor; &toString;"), "&constructor; &toString;", "u19: names of object members are not codes");
  eq(normalizeProse("G&amp;#229;rd. Kontakt ikke verifisert — verifisering pågår."), "Gård.", "u20: normalizeProse decodes fully before it takes internal notes out");
  eq(stripHtmlTags("a < b og <3 <b>fet</b> <div data-x"), "a < b og <3 fet", "u21: stripHtmlTags takes only what is shaped as a tag");
  ok(isJunkDescription(readableProse(HEVD) as string) === isJunkDescription(HEVD), "u22: decoding does not change the junk verdict of an ordinary text");
  // Linear time on hostile input: 200 kB of each worst case.
  const t0 = Date.now();
  for (const unit of ["&amp;", "&lt;", "&lt;a ", "&#60;&#47;", "&amp;amp;#60;"]) readableProse(unit.repeat(Math.ceil(200_000 / unit.length)));
  ok(Date.now() - t0 < 4000, "u23: 200 kB of codes is read in well under a second each", Date.now() - t0);

  // ── c: page code, the pure functions ──────────────────────────────────────
  for (const [name, t] of PAGE_CODE) ok(looksLikeCodeArtifact(t) && isJunkDescription(readableProse(t) as string), `c01: page code is a code artifact, before and after decoding (${name})`);
  for (const t of NOT_PAGE_CODE) ok(!looksLikeCodeArtifact(t) && readableProse(t) === t, `c02: ordinary text is not («${t.slice(0, 40)}»)`);
  eq([readableProse(FINDAL), storableProse(FINDAL), looksLikeCodeArtifact(FINDAL)], [FINDAL_PLAIN, FINDAL_PLAIN, false], "c03: a tag cut off at the end is taken away, the text before it is kept");
  eq(readableProse("Skreppa – Heimebakst frå Morgedal <svg xmlns=\"http://www.w3.org/2000/svg\" style=\"visibility: hidden; overfl"), "Skreppa – Heimebakst frå Morgedal", "c04: … also with a CSS value inside the tag");
  for (const [i, t] of [HOSTILE_SCRIPT, SCRIPT_AND_CODE, "Gård &#8211; <style>.a{color:red}</style>"].entries())
    eq([looksLikeCodeArtifact(t), isJunkDescription(readableProse(t) as string), looksLikeCodeArtifact(storableProse(t) as string), readableProse(t) === t, storableProse(t) === t], [true, true, true, true, true], `c07.${i}: a script or style next to a code is still page code after reading and storing`);
  ok(looksLikeCodeArtifact("Gård &#123;font-size: 16px; color: red&#125;") && looksLikeCodeArtifact("&#123;&#123;product.name&#125;&#125;"), "c08: page code written as codes is page code");
  eq([readableProse(OWN_WORDS), readableProse(storableProse(OWN_WORDS))], [OWN_WORDS_PLAIN, OWN_WORDS_PLAIN], "c09: a person's «<b år gratis» and «<Kari Hansen>» are kept, before and after storing");
  for (const t of ["Pris <kr 100 per kilo", "Under 5 <a b> eller mer", "x <p", "<b>Egg</b> og honning"]) ok(readableProse(t) === t && storableProse(t) === t, `c05: not a cut-off tag, left exactly as given («${t}»)`);
  const t1 = Date.now();
  for (const unit of ["{a:", "{color:", "<a b=", "@media ", "function a(", "!function(", "(function(", "(function(a,", "{{a", "{a-", "<a b", "<b "]) { const t = unit.repeat(Math.ceil(200_000 / unit.length)); looksLikeCodeArtifact(t); readableProse(t); }
  // … and one long run of spaces inside each pattern, where a quadratic one shows.
  for (const head of ["@media", "@media screen", "{", "{color", "{color:", ":root", "@font-face", "{{a", "{{a|", "'use strict'", "function", "function a", "function a(", "!function(", "(function(", "(function(a", "!", "(", "<a", "<a b", "<br", "</p", "<b"]) { const t = `&#229; ${head}${" ".repeat(200_000)}x`; looksLikeCodeArtifact(t); readableProse(t); }
  ok(Date.now() - t1 < 4000, "c06: 200 kB of each worst case is read in well under a second", Date.now() - t1);
  // «function(» was quadratic before: 800 kB took half a minute, and takes a few milliseconds now.
  const t2 = Date.now();
  for (const unit of ["!function(", "(function("]) looksLikeCodeArtifact(unit.repeat(80_000));
  ok(Date.now() - t2 < 4000, "c06b: 800 kB of «function(» is read in well under a second", Date.now() - t2);

  // ── e: the homepage reader stores the same letters ────────────────────────
  eq(decodeHomepageText("Caf&eacute; &laquo;S&oslash;r&raquo; Athena&acute;s"), "Café «Sør» Athena´s", "e1: search-enrich decodes the names it used to leave as codes");
  eq(decodeHomepageText("&#xE145;Ring").trim(), "Ring", "e2: … and drops icon-font glyphs");
  eq(decodeHomepageText("&lt;b&gt; &copy;"), "&lt;b&gt; &copy;", "e3: «<», «>» and unknown names are still left as codes there");

  // ── w, r, x: own database and server ──────────────────────────────────────
  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  const prevEnv: Record<string, string | undefined> = {};
  const setEnv = (k: string, v: string) => { if (!(k in prevEnv)) prevEnv[k] = process.env[k]; process.env[k] = v; };
  const prevLog = console.log;
  let server: http.Server | null = null;
  try {
    __setDbForTesting(db as any);
    if (!process.env.DENTAL_DB_PATH) setEnv("DENTAL_DB_PATH", ":memory:");
    if (!process.env.EXPERIENCES_DB_PATH) setEnv("EXPERIENCES_DB_PATH", ":memory:");
    if (!process.env.ADMIN_KEY) setEnv("ADMIN_KEY", "html-entity-test-key");
    const adminKey = process.env.ADMIN_KEY as string;
    console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    const cfgMod = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { cfgMod.loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const registry = marketplaceRegistry as any;

    const stored = (id: string) => db.prepare(
      "SELECT a.name AS name, a.description AS description, k.about AS about FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.id = ?",
    ).get(id) as { name: string; description: string; about: string | null };
    const mk = (name: string, description: string, extra: Record<string, unknown> = {}): string => registry.register({
      name, description, provider: name, contactEmail: "post@example.invalid", url: "https://example.invalid", role: "producer",
      location: { lat: 58.97, lng: 5.73, city: "Stavanger", radiusKm: 10 }, categories: ["bread"], tags: [],
      skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }], ...extra,
    }).id;

    // ── w: write doors ──
    const w1 = mk("Selma Kafe &amp; Konditori", HEVD);
    eq([stored(w1).name, stored(w1).description], ["Selma Kafe & Konditori", HEVD_PLAIN], "w1: register() stores name and description decoded");
    registry.updateAgent(w1, { description: "Bakst p&aring; bestilling, hver dag.", name: "Selma Kaf&eacute;" });
    eq([stored(w1).name, stored(w1).description], ["Selma Kafé", "Bakst på bestilling, hver dag."], "w2: updateAgent() stores them decoded");
    eq(registry.resolveAgentSlugAlias(slugify("Selma Kafe & Konditori"))?.id, w1, "w3: … and the old address still finds the renamed profile");
    knowledgeService.upsertKnowledge(w1, { about: HAMMER_ABOUT });
    eq(stored(w1).about, HAMMER_ABOUT_PLAIN, "w4: upsertKnowledge() stores a new about decoded");
    db.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run(HAMMER_ABOUT, w1);
    knowledgeService.upsertKnowledge(w1, { postalCode: "4005" });
    eq(stored(w1).about, HAMMER_ABOUT, "w5: a write of another field leaves the stored about exactly as it is");
    eq(knowledgeService.getKnowledge(w1)?.about, HAMMER_ABOUT_PLAIN, "w6: getKnowledge() reads it decoded");

    // Rows with the codes still in them, as in production (written past the doors).
    const raw = (name: string, description: string, about: string | null): string => {
      const id = mk(name, "Midlertidig tekst til testen.");
      db.prepare("UPDATE agents SET description = ? WHERE id = ?").run(description, id);
      if (about !== null) {
        knowledgeService.upsertKnowledge(id, { postalCode: "4005" });
        db.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run(about, id);
      }
      return id;
    };
    const hevd = raw("Hevd Håndverksbakeri", HEVD, HAMMER_ABOUT);
    const hostile = raw("Fiendtlig Gård", HOSTILE, HOSTILE);
    const umbrella = raw("Bakernes Paraply", HEVD, null);
    const fokhol = raw("Fokhol Gård", FOKHOL, null);
    const findal = raw("Findal Gård", FINDAL, FINDAL);
    const scripted = raw("Pikselgård", SCRIPT_AND_CODE, SCRIPT_AND_CODE);
    const coded = raw("Kodegård", HOSTILE_SCRIPT, HOSTILE_SCRIPT);
    const noted = raw("Notert Sjokolade", "Oppdaget via lokal-agent-discovery", "Håndlaget konfekt og sjokolade fra eget verksted midt i byen. Selges i butikken og i nettbutikken. Verkstedet har åpne kurs om vinteren, og leverer også til restauranter og hoteller i hele fylket når noen spør om det.");
    raw("Notert Uten Tekst", "Oppdaget via Brreg NACE-søk", null);
    db.prepare("UPDATE agents SET umbrella_type = 'market_network' WHERE id = ?").run(umbrella);
    registry.invalidateCache?.();

    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => { req.lang = "no"; next(); });
    app.use("/admin/knowledge", (require("./admin-knowledge") as any).default);
    const correction = require("./admin-agents-content-correction") as any;
    correction.__setContentCorrectionDbForTesting(db as any);
    app.use("/admin/agents/content-correction", correction.default);
    app.use("/admin/agents", (require("./admin-agents") as any).default);
    app.use("/api/marketplace", (require("./marketplace") as any).default);
    app.use("/", (require("./a2a") as any).default);
    app.use("/", (require("./discovery") as any).default);
    app.use("/", (require("./seo") as any).default);
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; text: string; json: any }>((resolve) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request({
          host: "127.0.0.1", port, path, method,
          headers: { Host: "rettfrabonden.com", Accept: "application/json, text/html", "User-Agent": "Mozilla/5.0 Chrome/131.0.0.0", ...(payload ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}), ...headers },
        }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c) => { text += c; });
          res.on("end", () => { let json: any = null; try { json = JSON.parse(text); } catch { /* a page */ } resolve({ status: res.statusCode || 0, text, json }); });
        });
        req.on("error", (e) => resolve({ status: 0, text: String(e), json: null }));
        if (payload) req.write(payload);
        req.end();
      });

    // ── w: the two admin doors, over HTTP ──
    const put = await call("PUT", "/admin/knowledge", { agent_id: w1, description: HEVD, about: "Vi baker br&oslash;d &#8211; hver dag, i vedfyrt ovn ved sj&oslash;en." }, { "X-Admin-Key": adminKey });
    eq([put.status, stored(w1).description, stored(w1).about], [200, HEVD_PLAIN, "Vi baker brød – hver dag, i vedfyrt ovn ved sjøen."], "w7: PUT /admin/knowledge stores description and about decoded");
    const note = await call("PUT", "/admin/knowledge", { agent_id: w1, about: "God mat. Kontakt ikke verifisert &#8212; verifisering p&#229;g&#229;r." }, { "X-Admin-Key": adminKey });
    eq([note.status, stored(w1).about], [400, "Vi baker brød – hver dag, i vedfyrt ovn ved sjøen."], "w8: … and its text gates judge the decoded text");
    const reg = await call("POST", "/admin/agents/register", { name: "Sm&aring;bruket &amp; Sj&oslash;en", url: "https://smabruket.test", city: "Mandal", vertical_id: "rfb", description: "Et lite sm&aring;bruk i havgapet utenfor Mandal." }, { "X-Admin-Key": adminKey });
    const regRow = db.prepare("SELECT name, description FROM agents WHERE city = 'Mandal'").get() as any;
    eq([reg.status < 300, regRow?.name, regRow?.description], [true, "Småbruket & Sjøen", "Et lite småbruk i havgapet utenfor Mandal."], "w9: POST /admin/agents/register stores name and description decoded");
    if (reg.json?.slug !== undefined) eq(reg.json.slug, slugify("Småbruket & Sjøen"), "w10: … and gives the slug of the name it stored");

    // ── r: every public reader, on the rows that still have the codes ──
    eq(stored(hevd).description, HEVD, "r00: the stored row still has the codes (the readers below decode it)");
    const list = await call("GET", "/api/marketplace/agents?limit=50");
    const inList = list.json?.agents?.find((a: any) => a.id === hevd);
    eq(inList?.description, HEVD_PLAIN, "r01: GET /agents");
    ok(list.json?.agents?.length >= 4 && list.json.agents.every((a: any) => !VISIBLE_CODE.test(a.description)), "r02: … no description in the list has a code");
    const fromResults = (j: any) => (j?.results ?? j?.data ?? j?.agents ?? []).map((r: any) => r.agent ?? r).find((a: any) => a.id === hevd)?.description;
    const search = await call("GET", `/api/marketplace/search?q=${encodeURIComponent("Hevd Håndverksbakeri")}`);
    eq(fromResults(search.json), HEVD_PLAIN, "r03: GET /search");
    const discover = await call("POST", "/api/marketplace/discover", { categories: ["bread"], limit: 20 });
    eq(fromResults(discover.json), HEVD_PLAIN, "r04: POST /discover");
    const match = await call("GET", `/api/marketplace/find-match?name=${encodeURIComponent("Hevd Håndverksbakeri")}`);
    eq((match.json?.matches ?? match.json?.data ?? []).find((m: any) => m.id === hevd)?.description, HEVD_PLAIN.substring(0, 120), "r05: GET /find-match");
    const umbrellas = await call("GET", "/api/marketplace/umbrellas");
    eq(umbrellas.json?.umbrellas?.find((u: any) => u.id === umbrella)?.description, HEVD_PLAIN, "r06: GET /umbrellas");
    for (const [n, path] of [["r07", `/api/marketplace/agents/${hevd}/info`], ["r08", `/api/marketplace/agents/${hevd}/card`]] as const) {
      const r = await call("GET", path);
      ok(r.status === 200 && r.text.includes(HAMMER_ABOUT_PLAIN) && !VISIBLE_CODE.test(r.text), `${n}: ${path.replace(hevd, ":id")} has the decoded about and no code`, { status: r.status, text: r.text.slice(0, 300) });
    }
    const a2a = await call("POST", "/a2a", { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", messageId: "m1", parts: [{ kind: "text", text: "brød i Stavanger" }] } } });
    ok(a2a.status === 200 && a2a.text.includes(HEVD_PLAIN) && !VISIBLE_CODE.test(a2a.text), "r10: A2A message/send", a2a.text.slice(0, 300));
    const llms = await call("GET", "/llms-full.txt");
    ok(llms.text.includes(HAMMER_ABOUT_PLAIN.substring(0, 60)) && !VISIBLE_CODE.test(llms.text), "r11: llms-full.txt", llms.text.match(VISIBLE_CODE)?.[0]);

    // On a page the text is escaped once: «&amp;#229;» is a code the visitor sees.
    const DOUBLE = /&amp;(?:#[xX]?[0-9a-fA-F]+|aring|oslash|eacute|lt|gt|amp|ndash|hellip);/;
    const pages: Array<[string, string]> = [["profile", `/produsent/${slugify("Hevd Håndverksbakeri")}`], ["search", `/sok?q=${encodeURIComponent("brød i Stavanger")}`], ["city", "/stavanger"], ["front", "/"]];
    for (const [i, [label, path]] of pages.entries()) {
      const p = await call("GET", path);
      ok(p.status === 200 && !DOUBLE.test(p.text), `r12.${i}: the ${label} page shows no code`, { status: p.status, hit: p.text.match(new RegExp(`.{0,60}${DOUBLE.source}.{0,20}`))?.[0] });
      if (label !== "front") ok(p.text.includes("bakerhåndverk") || p.text.includes("tett på dyr og natur"), `r13.${i}: … and does show Hevd's text`);
    }

    // ── x: decoded text is never markup ──
    const hostilePlain = readableProse(HOSTILE) as string;
    eq(hostilePlain, "Vi selger lam og <o&k> <svg/onload=alert(3)> honning fra egen gård.", "x0: the hostile text, as readers get it");
    for (const [i, path] of [`/produsent/${slugify("Fiendtlig Gård")}`, "/stavanger", "/sok?q=" + encodeURIComponent("lam i Stavanger"), "/", `/produsent/${slugify("Hevd Håndverksbakeri")}`].entries()) {
      const p = await call("GET", path);
      ok(p.status === 200 && !/<svg\/onload/i.test(p.text) && !/<img src=x/i.test(p.text) && !/onerror=alert/i.test(p.text), `x1.${i}: no markup from the text on ${path.slice(0, 30)}`);
      // «<o&k>» raw in the HTML would be an element. JSON-LD writes «<» as \u003c.
      ok(!p.text.includes("<o&k>") && !p.text.includes("<o&amp;k>"), `x2.${i}: a «<» in the text is escaped there`, p.text.match(/.{0,60}<o&.{0,20}/)?.[0]);
      if (i === 0) ok(p.text.includes("&lt;o&amp;k&gt;"), "x3: the profile page shows it as text", p.status);
    }
    eq(stored(hostile).description, HOSTILE, "x4: reading changed nothing in the database");

    // ── c: page code, the readers and the write doors ──
    const CODE_SEEN = /--wp--preset|wp-mediaelement|fbq\(|alert\(1\)/;
    const descOf = (id: string) => list.json?.agents?.find((a: any) => a.id === id)?.description;
    eq([descOf(fokhol), descOf(findal), descOf(scripted), descOf(coded)], ["", FINDAL_PLAIN, "", ""], "c10: GET /agents hides the CSS and script rows and keeps the text before the cut-off tag");
    // With and without the new front page's cards (RFB_FORSIDE_V2_ENABLED, on
    // in production), which read `about` straight from the table.
    for (const flag of ["0", "1"]) {
      setEnv("RFB_FORSIDE_V2_ENABLED", flag);
      const paths = ["/llms-full.txt", "/", "/stavanger", `/sok?q=${encodeURIComponent("brød i Stavanger")}`, `/api/marketplace/search?q=${encodeURIComponent("Fokhol Gård")}`];
      for (const name of ["Fokhol Gård", "Findal Gård", "Pikselgård", "Kodegård"]) paths.push(`/produsent/${slugify(name)}`, `/sok?q=${encodeURIComponent(name)}`);
      for (const id of [fokhol, findal, scripted, coded]) paths.push(`/api/marketplace/agents/${id}/info`, `/api/marketplace/agents/${id}/card`);
      const pages = await Promise.all(paths.map(async (path) => [path, await call("GET", path)] as const));
      const bad = pages.filter(([, r]) => r.status !== 200 || CODE_SEEN.test(r.text)).map(([path, r]) => ({ path: decodeURIComponent(path), status: r.status, hit: r.text.match(/.{0,60}(?:--wp--preset|wp-mediaelement|fbq\(|alert\(1\)).{0,20}/)?.[0] }));
      eq(bad, [], `c11.${flag}: no page code on ${pages.length} pages and answers (new front page ${flag === "1" ? "on" : "off"})`);
      if (flag === "1") ok(pages.some(([path, r]) => path === "/stavanger" && r.text.includes(FINDAL_PLAIN)), "c11b: … and the card does show the text before the cut-off tag");
    }
    const a2aHits = [];
    for (const name of ["Fokhol Gård", "Findal Gård", "Pikselgård", "Kodegård"]) {
      const r = await call("POST", "/a2a", { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", messageId: `m-${slugify(name)}`, parts: [{ kind: "text", text: name }] } } });
      a2aHits.push([r.text.includes(name), CODE_SEEN.test(r.text)]);
    }
    eq(a2aHits, [[true, false], [true, false], [true, false], [true, false]], "c11c: A2A message/send finds the four and shows no page code");
    const patched = await call("PATCH", `/api/marketplace/agents/${w1}`, { description: FOKHOL }, { "X-Admin-Key": adminKey });
    const putCode = await call("PUT", "/admin/knowledge", { agent_id: w1, about: PAGE_CODE[2][1] }, { "X-Admin-Key": adminKey });
    eq([patched.status, putCode.status, stored(w1).description, stored(w1).about], [400, 400, HEVD_PLAIN, "Vi baker brød – hver dag, i vedfyrt ovn ved sjøen."], "c12: PATCH and PUT refuse page code, nothing is written");

    // ── g: every door judges the text it stores ──
    setEnv("RFB_ORGANIC_CLAIM_GATE", "1");
    const admin = { "X-Admin-Key": adminKey };
    const NOTE = "Bakst hver dag i byen. Kontakt &#105;kke ver&#105;fisert &#8212; ver&#105;fiser&#105;ng p&#229;g&#229;r.";
    const ORGANIC = "Vi selger &#248;kologiske gr&#248;nnsaker og br&#248;d fra egen g&#229;rd.";
    const CSS = "Bakst hver dag &#123;font-size: 16px; color: red;&#125;";
    const before = JSON.stringify(stored(w1));
    const doors: Array<[string, (t: string) => Promise<{ status: number; json: any }>, string[]]> = [
      ["PATCH /agents/:id", (t) => call("PATCH", `/api/marketplace/agents/${w1}`, { description: t }, admin), [NOTE, ORGANIC, CSS, SCRIPT_AND_CODE]],
      ["PUT /agents/:id/knowledge", (t) => call("PUT", `/api/marketplace/agents/${w1}/knowledge`, { about: t }, admin), [NOTE, ORGANIC, CSS, SCRIPT_AND_CODE]],
      ["PUT /agents/:id/description", (t) => call("PUT", `/api/marketplace/agents/${w1}/description`, { description: t }, admin), [NOTE, ORGANIC, CSS, SCRIPT_AND_CODE]],
      ["PUT /admin/knowledge", (t) => call("PUT", "/admin/knowledge", { agent_id: w1, about: t }, admin), [NOTE, ORGANIC, CSS, SCRIPT_AND_CODE]],
      ["POST /admin/register", (t) => call("POST", "/api/marketplace/admin/register", { name: "Dørprøve A", description: t, city: "Mandal" }, admin), [NOTE, ORGANIC, CSS, SCRIPT_AND_CODE]],
      ["POST /register", (t) => call("POST", "/api/marketplace/register", { name: "Dørprøve B", description: t, provider: "Dørprøve", contactEmail: "post@doerproeve.test", url: "https://doerproeve.test", role: "producer", categories: ["bread"], tags: [], skills: [{ id: "s", name: "Selger", description: "Selger brød", tags: [] }], location: { lat: 58.97, lng: 5.73, city: "Stavanger" } }), [NOTE, CSS, SCRIPT_AND_CODE]],
    ];
    for (const [door, send, texts] of doors) {
      const answers = [];
      for (const t of texts) { const r = await send(t); answers.push([r.status, /artifact|internal pipeline note|organic claim/.test(JSON.stringify(r.json))]); }
      eq(answers, texts.map(() => [400, true]), `g1: ${door} refuses an internal note, an organic claim and page code written with codes`);
    }
    for (const t of [ORGANIC, CSS, SCRIPT_AND_CODE]) await call("POST", "/api/marketplace/admin/bulk-enrich", { agents: [{ agentId: w1, about: t }] }, admin);
    eq([JSON.stringify(stored(w1)) === before, (db.prepare("SELECT COUNT(*) AS n FROM agents WHERE name LIKE 'Dørprøve%'").get() as any).n], [true, 0], "g2: … nor does bulk-enrich: nothing was written and no profile was made");
    const correct = async (field: string, text: string) => {
      const r = await call("POST", "/admin/agents/content-correction", { apply: true, reason: "test", batch_tag: "test", items: [{ agent_id: w1, field, text }] }, admin);
      return (r.json?.items ?? r.json?.results ?? [])[0]?.outcome ?? r.text.slice(0, 200);
    };
    const refusals = [];
    for (const field of ["description", "about"]) for (const t of [NOTE, ORGANIC, CSS, SCRIPT_AND_CODE]) refusals.push(await correct(field, t));
    eq([refusals, JSON.stringify(stored(w1)) === before], [Array(2).fill(["refused_junk_text", "refused_organic_claim_unverified", "refused_junk_text", "refused_junk_text"]).flat(), true], "g5: content-correction refuses the same four, in description and about");
    eq([await correct("about", "Vi baker br&oslash;d hver dag."), stored(w1).about], ["written", "Vi baker brød hver dag."], "g6: … and stores an ordinary text decoded");
    const mkUmbrella = (extra: object) => call("POST", "/api/marketplace/admin/umbrellas", { umbrella_type: "venue", contact_email: "post@paraply.test", url: "https://paraply.test", ...extra }, admin);
    const uBad = await mkUmbrella({ name: "Dørprøve C", description: CSS });
    const uOk = await mkUmbrella({ name: "Mathall N&#248;rd", description: "Mathall med br&oslash;d og ost." });
    const uId = (db.prepare("SELECT id FROM agents WHERE name = 'Mathall Nørd'").get() as any)?.id;
    const uStored = stored(uId).description;
    const uPatchBad = await call("PATCH", `/api/marketplace/admin/agents/${uId}/umbrella-meta`, { description: CSS }, admin);
    const uPatchOk = await call("PATCH", `/api/marketplace/admin/agents/${uId}/umbrella-meta`, { description: "Mathall med k&aring;l." }, admin);
    eq([uBad.status, uOk.status < 300, uStored, uPatchBad.status, uPatchOk.status, stored(uId).description], [400, true, "Mathall med brød og ost.", 400, 200, "Mathall med kål."], "g7: the umbrella doors refuse coded page code and store an ordinary text decoded");
    // A producer who opted out does not come back under the coded name.
    (require("../services/blocklist-service") as typeof import("../services/blocklist-service")).addManualEntry({ identifierType: "name_normalized", identifierValue: "Bjørkås Småbruk", reason: "test" });
    const optedOut = "Bj&#248;rk&#229;s Sm&#229;bruk";
    const outPublic = await call("POST", "/api/marketplace/register", { name: optedOut, description: "Vi baker brød hver dag.", provider: "x", contactEmail: "ny@ny.test", url: "https://ny.test", role: "producer", categories: ["bread"], tags: [], skills: [{ id: "s", name: "Selger", description: "Selger brød", tags: [] }], location: { lat: 58.97, lng: 5.73, city: "Stavanger" } });
    const outAdmin = await call("POST", "/api/marketplace/admin/register", { name: optedOut, description: "Vi baker brød hver dag.", city: "Mandal" }, admin);
    eq([outPublic.status, outAdmin.status], [403, 409], "g8: both register routes look the decoded name up in the blocklist");
    const icon = await call("PATCH", `/api/marketplace/agents/${w1}`, { name: "&#xE145;&#xE146;" }, admin);
    ok(icon.status === 200 && stored(w1).name.length > 0, "g9: a name of only icon codes is never stored empty", stored(w1).name);
    // An owner's own organic claim is held back the same way with codes as without.
    setEnv("RFB_ORGANIC_OWNER_GATE", "1");
    db.prepare("UPDATE agent_knowledge SET curated_fields = ? WHERE agent_id = ?").run(JSON.stringify({ about: { locked_at: "2026-01-01", by: "owner" } }), w1);
    const { publicOwnerAboutText } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    eq([publicOwnerAboutText(w1, `${ORGANIC} Vi har &#229;pent.`), publicOwnerAboutText(w1, "Vi selger &#248;l.")].map((t) => /økologisk/i.test(readableProse(t) as string)), [false, false], "g10: an owner's organic claim written with codes is held back too");
    db.prepare("UPDATE agent_knowledge SET curated_fields = '{}' WHERE agent_id = ?").run(w1);
    const okBulk = await call("POST", "/api/marketplace/admin/bulk-enrich", { agents: [{ agentId: w1, about: "Vi baker br&oslash;d og kaker p&aring; bestilling hver dag." }] }, admin);
    eq([okBulk.status, stored(w1).about], [200, "Vi baker brød og kaker på bestilling hver dag."], "g3: bulk-enrich stores an ordinary text decoded");
    const own = await call("PUT", `/api/marketplace/agents/${w1}/description`, { description: OWN_WORDS }, admin);
    eq([own.status, readableProse(stored(w1).description)], [200, OWN_WORDS_PLAIN], "g4: a person's own words come through a door whole");

    // ── n: how we found a producer is not shown as its description ─────────
    const FOUND_VIA = /oppdaget via/i;
    const noteMeta = (t: string) => /<meta name="description" content="([^"]*)"/.exec(t)?.[1];
    const notedPage = await call("GET", "/produsent/notert-sjokolade");
    eq([notedPage.status, FOUND_VIA.test(notedPage.text), noteMeta(notedPage.text)],
      [200, false, "Notert Sjokolade i Stavanger. Håndlaget konfekt og sjokolade fra eget verksted midt i byen. Selges i butikken og i nettbutikken."],
      "n1: the page has no such note, and its description is the start of the longer text, in whole sentences");
    const barePage = await call("GET", "/produsent/notert-uten-tekst");
    eq([barePage.status, FOUND_VIA.test(barePage.text), noteMeta(barePage.text)], [200, false, "Notert Uten Tekst i Stavanger. Lokalprodusert mat i Norge."], "n2: without a longer text either, the general line");
    const notedInfo = await call("GET", `/api/marketplace/agents/${noted}/info`);
    const notedSearch = await call("GET", "/api/marketplace/search?q=Notert%20Sjokolade");
    const notedList = await call("GET", "/api/marketplace/agents?limit=100");
    eq([notedInfo, notedSearch, notedList].map((r) => [r.status, r.text.includes("Notert Sjokolade"), FOUND_VIA.test(r.text)]), [1, 2, 3].map(() => [200, true, false]), "n3: nor do the profile, search and list answers");
    const noteWrite = await call("PUT", "/admin/knowledge", { agent_id: noted, description: "Oppdaget via lokal-agent-discovery" }, { "X-Admin-Key": adminKey });
    eq(noteWrite.status, 400, "n4: and it cannot be written as one");
  } catch (e) {
    ok(false, "w/r/x: threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    __setDbForTesting(prevDb as any);
    db.close();
  }

  return { passed, failed, failures };
}

// Standalone runner: `npx tsx src/routes/html-entity-descriptions.test.ts`
if (require.main === module) {
  runHtmlEntityDescriptionsTests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
