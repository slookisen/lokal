/**
 * rfb-for-produsenter-v2.test.ts — A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S3: the new top of «For
 * produsenter».
 *
 *   g1  off: the page as before, byte for byte; on: the new top on the
 *       Norwegian page only, and only while «Produsentløftet» is on.
 *   g2  the head, the JSON-LD, the menu, every anchor and every question with
 *       its answer are as before.
 *   g3  everything is in the HTML without script: the check as a form to
 *       /selger, the price, who is behind it, the three cards, the steps, and
 *       «Logg inn» in the menu bar.
 *   g4  the switches of the check and of «La oss lage profilen» decide what
 *       the page offers.
 *   g5  (AK12) every text in the new top comes from the list of new texts, the
 *       approved texts or the site as it is today; none holds a trade word.
 *   g6  not packed: no picture, no script, all the text. Packed: every file
 *       asked for exists. A name with markup is text.
 *   g7  (AK9) the check: when the card opens by itself, when a list is shown,
 *       and when nobody is found, with the real name search.
 *   g8  the card on the page holds every word an assistant is given.
 *
 * Own :memory: database and loopback server. Sets and restores the switches.
 *
 * Exported runRfbForProdusenterV2Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-for-produsenter-v2.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ON = ["FOR_PRODUSENTER_PAGE_ENABLED", "PRODUSENTLOFTET_ENABLED", "RFB_AI_SJEKK_ENABLED", "RFB_PROFILE_REQUESTS_ENABLED"];
const ENV_KEYS = [...ON, "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_FORSIDE_V3_ENABLED", "RFB_FORKLARINGSFILM_ENABLED", "OWNER_FEATURES_ENFORCE", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH"];

const decode = (s: string) => s.replace(/&middot;/g, "·").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&");
const textsOf = (html: string): string[] =>
  html.replace(/<(script|style|svg|noscript)\b[\s\S]*?<\/\1>/g, "").split(/<[^>]+>/).map((s) => decode(s).replace(/\s+/g, " ").trim()).filter(Boolean);
/** The new top: from its first line to the page's own menu. */
const topOf = (html: string): string => /<div class="v3 p2" id="p2">[\s\S]*?(?=<nav class="fp-menu")/.exec(html)?.[0] ?? "";

export async function runRfbForProdusenterV2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 900)}`}`;
      failures.push(msg);
      if (log) console.info(`  ${msg}`);
    }
  };
  const same = (got: unknown, want: unknown, label: string): void => ok(JSON.stringify(got) === JSON.stringify(want), label, { got, want });

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  const prevLog = console.log;
  const files = require("../services/rfb-kart-filer") as typeof import("../services/rfb-kart-filer");
  const samtale = require("../services/rfb-samtale") as typeof import("../services/rfb-samtale");
  const { PRODUSENT_TEKST: B, KJOPER_TEKST, I_DRIFT } = require("./rfb-nye-forsider-tekster") as typeof import("./rfb-nye-forsider-tekster");
  const { loftetTopText, rfbPriceAnswer } = require("../services/produsentloftet") as typeof import("../services/produsentloftet");
  const sjekk = require("./rfb-ai-sjekk") as typeof import("./rfb-ai-sjekk");
  const { hasTradeWords } = require("./rfb-forside-v2") as typeof import("./rfb-forside-v2");
  const { FOR_PRODUSENTER_ANCHORS } = require("./rfb-for-produsenter") as typeof import("./rfb-for-produsenter");
  const { choose } = require("../kart3d/navn.js");
  const { readCard, readLine } = require("../kart3d/kortet.js");
  let server: http.Server | null = null;
  const built = fs.mkdtempSync(path.join(os.tmpdir(), "rfb-for-produsenter-v2-"));
  try {
    if (!env.DENTAL_DB_PATH) env.DENTAL_DB_PATH = ":memory:";
    if (!env.EXPERIENCES_DB_PATH) env.EXPERIENCES_DB_PATH = ":memory:";
    for (const k of ["OWNER_FEATURES_ENFORCE", "RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_FORKLARINGSFILM_ENABLED"]) setEnv(k, null);
    for (const k of ON) setEnv(k, "1");
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    samtale.__resetConversationForTesting();
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }

    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const ids = new Map<string, string>();
    const mk = (name: string, city: string, products: string[] = [], categories = ["dairy"]): void => {
      const slug = `g${ids.size}`;
      const a = (marketplaceRegistry as any).register({
        name, description: `Mat fra egen gård i ${city}. Se [nettsiden](https://${slug}.example.invalid/om).`, provider: name, contactEmail: `${slug}@example.invalid`,
        url: `https://${slug}.example.invalid`, role: "producer", location: { lat: 63.43, lng: 10.39, city }, categories, tags: [],
        skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      knowledgeService.upsertKnowledge(a.id, { products: products.map((p) => ({ name: p, category: categories[0] })), address: "Testveien 1", openingHours: [{ day: "Lør", open: "10:00", close: "14:00" }] } as any);
      ids.set(name, a.id);
    };
    mk("Kandal Ysteri", "Kandal", ["Brunost"]);
    mk("Kandal Kjøtt", "Sandane");
    mk("Tessas Eplegård", "Kvam", ["Eplemost"], ["fruit"]);
    mk("Tirslaugtrøa Bigård — Melhus", "Melhus", ["Honning"], ["honey"]);
    mk("Livet på Fidsel", "Flekkefjord");
    mk("Jens Hansen Bær og Urter — Hemnes", "Hemnes");
    mk("Hansen Lokalmat — Hurdal", "Hurdal");
    mk("Ystegarden", "Trondheim", ["Ost på glass"]);
    (marketplaceRegistry as any).invalidateCache?.();

    const app = express();
    app.use((req: any, _res, next) => {
      req.lang = req.path.startsWith("/en/") ? "en" : "no";
      if (req.lang === "en") req.url = req.url.replace(/^\/en\//, "/");
      next();
    });
    app.use("/api/marketplace", sjekk.default);
    app.use("/api/marketplace", (require("./marketplace") as typeof import("./marketplace")).default as any);
    app.use((require("./rfb-kart") as typeof import("./rfb-kart")).default as any);
    app.use((require("./seo") as typeof import("./seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (p: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: p, agent: false, headers: { "User-Agent": CHROME, Host: "rettfrabonden.com", Accept: "*/*" } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
      }).on("error", reject);
    });
    const page = async (p = "/for-produsenter") => (await get(p)).body;

    // The files as the build step leaves them (built for real in kart3d.test.ts).
    const entries: Record<string, string> = {
      forside: "forside-AAAA1111.js", produsenter: "produsenter-AAAA1112.js", tre: "tre-AAAA1113.js", "familjen.woff2": "familjen-aaaa1114.woff2",
      "aker-bred.webp": "aker-bred-aaaa1115.webp", "aker-hoy.webp": "aker-hoy-aaaa1116.webp",
    };
    for (const f of Object.values(entries)) fs.writeFileSync(path.join(built, f), "x");
    fs.writeFileSync(path.join(built, "manifest.json"), JSON.stringify({ entries, files: Object.fromEntries(Object.values(entries).map((f) => [f, { type: "text/plain", bytes: 1 }])) }));
    files.__setKart3dDirForTesting(built);

    // ── g1: the switch ──
    const off = await page();
    const offEn = await page("/en/for-produsenter");
    setEnv("PRODUSENTLOFTET_ENABLED", null);
    const offPlain = await page();
    setEnv("PRODUSENTLOFTET_ENABLED", "1");
    ok(off.includes('data-loftet="topp"') && !/v3-|p2-|\/kart3d\/|Familjen|nav-login/.test(off + offEn + offPlain), "g1a: off: nothing of the new top, in either language");
    setEnv("RFB_FOR_PRODUSENTER_V2_ENABLED", "1");
    const html = await page();
    const top = topOf(html);
    ok(top.length > 3000 && html.includes('class="p2-side"'), "g1b: on: the page has the new top", top.length);
    ok(await page("/en/for-produsenter") === offEn, "g1c: on: the English page is as before, byte for byte");
    setEnv("PRODUSENTLOFTET_ENABLED", null);
    ok(await page() === offPlain, "g1d: «Produsentløftet» off: as before, byte for byte, for the new top says what it promises");
    setEnv("PRODUSENTLOFTET_ENABLED", "1");
    setEnv("RFB_FOR_PRODUSENTER_V2_ENABLED", "0");
    ok(await page() === off, "g1e: «0» gives the page as before, byte for byte");
    setEnv("RFB_FOR_PRODUSENTER_V2_ENABLED", "1");

    // ── g2: what must not change ──
    const headOf = (s: string) => {
      const head = s.slice(0, s.indexOf("</head>"));
      return {
        title: /<title>[\s\S]*?<\/title>/.exec(head)?.[0], tags: [...head.matchAll(/<(?:meta|link)\b[^>]*>/g)].map((m) => m[0]).filter((x) => !/rel="preload"/.test(x)),
        ld: [...s.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => m[1]),
      };
    };
    same(headOf(html), headOf(off), "g2a: title, description, canonical, languages and JSON-LD as before");
    ok(headOf(html).ld.some((x) => x.includes("FAQPage")), "g2b: the questions are among them");
    const menu = (s: string) => /<nav class="fp-menu"[\s\S]*?<\/nav>/.exec(s)?.[0];
    ok(!!menu(html) && menu(html) === menu(off), "g2c: the same menu");
    const section = (s: string, id: string) => new RegExp(`<section class="fp-sec" id="${id}"[\\s\\S]*?</section>`).exec(s)?.[0] ?? "";
    const others = FOR_PRODUSENTER_ANCHORS.filter((a) => a !== "oversikt");
    ok(others.length === 10 && others.every((a) => section(html, a).length > 100 && section(html, a) === section(off, a)), "g2d: every section but «Oversikt» is as before", others.filter((a) => section(html, a) !== section(off, a)));
    const questions = (s: string) => [...section(s, "oversikt").matchAll(/<details[\s\S]*?<\/details>/g)].map((m) => m[0]);
    ok(questions(html).length > 0 && JSON.stringify(questions(html)) === JSON.stringify(questions(off)), "g2e: «Oversikt» keeps its questions and answers", questions(html).length);
    const closing = (s: string) => /<aside class="fp-closing"[\s\S]*?<\/aside>/.exec(s)?.[0];
    ok(!!closing(html) && closing(html) === closing(off) && html.includes("pl-hilsen"), "g2f: the closing box and the greeting are there");
    const idsOf = (s: string) => [...s.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    ok(new Set(idsOf(html)).size === idsOf(html).length, "g2g: no id is used twice", idsOf(html).filter((x, i, all) => all.indexOf(x) !== i));

    // ── g3: without script ──
    const T = loftetTopText("rfb", "no");
    ok((html.match(/<h1/g) ?? []).length === 1 && top.includes(`<h1>${B.B1}</h1>`), "g3a: one h1");
    ok((html.match(/<main/g) ?? []).length === 1 && html.indexOf("<main") < html.indexOf("<h1>"), "g3b: one <main>, and it holds the heading");
    ok(/<form[^>]*action="\/selger"[^>]*method="GET"/.test(top) && /<label for="p2-q">/.test(top) && /<input id="p2-q"[^>]*name="agent"/.test(top) && /<button type="submit">/.test(top), "g3c: the check is a form to /selger, with a label");
    for (const [label, text] of [["the price", T.price], ["who is behind", B.B12.svar], ["where it is from", B.B13.svar], ["what a price is", rfbPriceAnswer("no")]]) ok(textsOf(top).includes(text), `g3d: ${label} is on the page`, text);
    ok(top.includes('<a href="/kontakt">Kontakt oss</a>, så sletter vi profilen.'), "g3e: the way to be taken off the site");
    same([...top.matchAll(/<h2>([^<]+)<\/h2>/g)].map((m) => m[1]), [...T.steps.map((s) => s.title), "0 kr"], "g3f: Synlig, Riktig, Solgt and the price");
    ok(/Hvem selger ost nær Trondheim\?/.test(top) && (top.match(/<a href="\/produsent\/[a-z0-9-]+"><b /g) ?? []).length === 2 && textsOf(top).includes("Samtalen er en illustrasjon. Treffene er ekte og hentet " + (await samtale.conversationOfTheDay())!.date + "."), "g3g: the example is the day's own, with real producers", textsOf(top));
    same([...section(html, "oversikt").matchAll(/<li><strong>([^<]+)<\/strong>/g)].map((m) => m[1]), B.steg.map((s) => s.tittel), "g3h: the three steps to take over a profile");
    const bar = (s: string) => /<nav class="nav"[\s\S]*?<\/nav>/.exec(s)?.[0] ?? "";
    ok(bar(html).includes('<a href="/selger#loginBanner" class="nav-login">Logg inn</a>') && !bar(off).includes("nav-login") && !bar(await page("/kontakt")).includes("nav-login"), "g3i: «Logg inn» is in the menu bar of this page only");
    const hiddenParts = [...top.matchAll(/<(\w+)[^>]*\sid="(p2-(?:valg|kort|ingen|stans|navn))"[^>]*>/g)];
    ok(hiddenParts.length === 5 && hiddenParts.every((m) => /\shidden>/.test(m[0])), "g3j: what needs an answer is hidden until there is one", hiddenParts.map((m) => m[0]));

    // ── g4: the other switches ──
    const dataOf = (s: string) => JSON.parse(/<script type="application\/json" id="p2-tekst">([\s\S]*?)<\/script>/.exec(s)![1]);
    same(dataOf(html).adresser, { finn: "/api/marketplace/find-match", sjekk: "/api/marketplace/agents/{id}/ai-sjekk", punkter: "/api/kart/rfb", tredje: true, maaling: null }, "g4a: the addresses the script is given");
    ok(top.includes('<a href="/lag-profilen" data-lag>'), "g4b: «La oss lage profilen for deg» is offered");
    setEnv("RFB_AI_SJEKK_ENABLED", null);
    setEnv("RFB_PROFILE_REQUESTS_ENABLED", null);
    const fewer = await page();
    ok(dataOf(fewer).adresser.sjekk === null && !fewer.includes("/lag-profilen") && /<form[^>]*action="\/selger"/.test(topOf(fewer)), "g4c: both off: the form goes to /selger, and the page offers neither");
    setEnv("RFB_AI_SJEKK_ENABLED", "1");
    setEnv("RFB_PROFILE_REQUESTS_ENABLED", "1");

    // ── g5: where the texts come from ──
    const S = sjekk.SELGER_AI_SJEKK_TEXTS;
    const flat = (value: unknown): string[] => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(flat) : []);
    const isNew = [...flat(B), ...flat(KJOPER_TEKST), ...flat(I_DRIFT)];
    const isApproved = [T.body, T.price, T.loginButton, ...flat(T.steps), rfbPriceAnswer("no"), ...flat(S), ...flat(sjekk.SELGER_PROFILE_REQUEST_TEXTS)];
    const producers = [...ids.keys()];
    const patterns = [...isNew, ...isApproved, ...producers].map((s) => s.replace(/\s+/g, " ").trim()).filter((s) => s.length > 1).map((s) => new RegExp(`^${s.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{\w+\}/g, ".+?")}$`));
    const lines = [...top.matchAll(/<\/b><span>([^<]*)<\/span>/g)].map((m) => decode(m[1]));
    const credit = /<p class="p2-bildene">[\s\S]*?<\/p>/.exec(html)?.[0] ?? "";
    const changed = top + section(html, "oversikt") + credit;
    const before = [...textsOf(section(off, "oversikt")), `${KJOPER_TEKST.K19} ${KJOPER_TEKST.K25}.`];
    same(textsOf(changed).filter((s) => !patterns.some((p) => p.test(s)) && !lines.includes(s) && !before.includes(s)), [], "g5a: every text in the new top, «Oversikt» and the last line is on the list, approved, or on the site today");
    const labels = [...changed.matchAll(/\s(?:aria-label|placeholder|title|alt)="([^"]+)"/g)].map((m) => decode(m[1]));
    same(labels.filter((s) => !patterns.some((p) => p.test(s))), [], "g5a: so are the labels for screen readers");
    ok(lines.length === 2 && lines.every((s) => /^[\p{L} ,]*ost[\p{L} ,]* · (Trondheim|Kandal)$/iu.test(s)), "g5b: the line under a name is its goods and its place", lines);
    same(flat(dataOf(html).tekst).filter((s) => !isNew.includes(s) && !isApproved.includes(s)), [], "g5c: so are the texts handed to the script");
    same([...textsOf(top), ...flat(dataOf(html).tekst)].filter(hasTradeWords), [], "g5d: no trade words");
    ok(!/undefined|null|NaN|\{\w+\}/.test(textsOf(top).join("\n")), "g5e: nothing is left unfilled");
    ok(credit.includes(KJOPER_TEKST.K19) && credit.includes(KJOPER_TEKST.K25), "g5f: what the pictures are, and whose heights they are drawn from");

    // ── g6: the files, and markup in a name ──
    const asked = [...new Set([...html.matchAll(/\/kart3d\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]))].sort();
    same(asked, Object.values(entries).filter((f) => !/^(tre|forside)-/.test(f)).sort(), "g6a: the page asks for its script, two pictures and the typeface, and for no file that is not there");
    ok(!/<(?:script|img|source)[^>]*(?:src|srcset)="https?:/.test(top), "g6b: nothing in the new top comes from another site");
    const { renderForProdusenterV2Top } = require("./rfb-for-produsenter-v2") as typeof import("./rfb-for-produsenter-v2");
    const evil = `<b onclick="x">«Ku»</b></script>`;
    const drawn = renderForProdusenterV2Top({ aiSjekk: true, profileRequests: true, contactHref: `/k"x`, conversation: { goods: evil, place: evil, date: evil, hits: [{ id: "x", name: evil, path: `/produsent/x"y`, products: [evil], place: evil }] } as any });
    ok(!/<b onclick|x"y|k"x/.test(drawn) && (drawn.match(/&lt;b onclick=&quot;x&quot;&gt;/g) ?? []).length === 6 && (drawn.match(/<\/script>/g) ?? []).length === (drawn.match(/<script/g) ?? []).length, "g6c: a name with markup is shown as text");
    ok(!/p2-sporsmal|p2-treff|p2-merknad/.test(renderForProdusenterV2Top({ aiSjekk: true, profileRequests: true, contactHref: "/kontakt", conversation: null })), "g6f: nobody fits the day's example: no example, and nothing invented");
    fs.mkdirSync(path.join(built, "tom"));
    files.__setKart3dDirForTesting(path.join(built, "tom"));
    const bare = await page();
    ok(!/\/kart3d\/|<img|<picture/.test(topOf(bare)) && !/<script type="module"/.test(bare) && dataOf(bare).adresser.tredje === false, "g6d: not packed: no picture and no script is asked for");
    same(textsOf(topOf(bare)), textsOf(top), "g6e: and every text is there");
    files.__setKart3dDirForTesting(built);

    // ── g7: which farm was meant ──
    const find = async (name: string) => {
      const answer = JSON.parse((await get(`/api/marketplace/find-match?${new URLSearchParams({ name })}`)).body);
      const { one, same: sameName, list } = choose(answer.matches, name);
      return one ? [sameName ? "card" : "card, another name", one.name] : ["list", ...list.map((m: any) => m.name)];
    };
    same(await find("Kandal"), ["list", "Kandal Ysteri", "Kandal Kjøtt"], "g7a: «Kandal» gives a list, not a card");
    same(await find("kandal ysteri"), ["card", "Kandal Ysteri"], "g7b: the whole name gives the card");
    same(await find("Tirslaugtrøa Bigård"), ["card", "Tirslaugtrøa Bigård — Melhus"], "g7c: the place after the dash need not be written");
    same(await find("Tesas eplegard"), ["card, another name", "Tessas Eplegård"], "g7d: a single hit with a slip of the pen gives the card, and the card offers the way on");
    same(await find("Gården min på månen"), ["list"], "g7e: «på» and «gården» make nobody a match");
    same((await find("Hansens gård")).slice(0, 1).concat((await find("Hansens gård")).slice(1).sort()), ["list", "Hansen Lokalmat — Hurdal", "Jens Hansen Bær og Urter — Hemnes"], "g7f: a name that resembles gives a list");
    const many = Array.from({ length: 12 }, (_, i) => ({ id: String(i), name: `Berg ${i}`, similarity: 85 }));
    ok(choose(many, "Berg").list.length === 6 && choose([], "x").list.length === 0, "g7g: at most six names");
    const twins = [{ id: "a", name: "Haugen", similarity: 100 }, { id: "b", name: "Haugen — Ål", similarity: 100 }, { id: "c", name: "Haugen Mat", similarity: 85 }];
    same(choose(twins, "Haugen").list.map((m: any) => m.id), ["a", "b"], "g7h: two with the same name give a list of the two");

    const single = (name: string, written: string) => { const r = choose([{ id: "a", name, similarity: 85 }], written); return r.one ? "card" : `list of ${r.list.length}`; };
    same([["Nesseby Gartneri", "Ness gård"], ["Tangent Håndverksbakeri — Tønsberg", "Tangen gård"], ["Lillelunden Gårdskjøkken — Stjørdal", "Lunden gård"], ["Nordre Bergan Gård — Sandefjord", "Nordre Berg gård"], ["Nordre Berge Gård", "Nordre Berg gård"]]
      .map(([name, written]) => single(name, written)), Array(5).fill("list of 1"), "g7i: letters inside a longer word are another farm: the visitor is asked, also when there is one");
    same([["Livet på Fidsel", "Fidsel"], ["Tessas Eplegård", "Tesas eplegard"], ["Nordre Berg Gård — Hamar", "nordre berg"]].map(([name, written]) => single(name, written)), Array(3).fill("card"), "g7j: whole words of the name give the card");

    // ── g8: the card ──
    await (require("../middleware/security") as typeof import("../middleware/security")).aiSjekkLimiter.resetKey("127.0.0.1"); // an hour's worth is used up by the suite
    const answer = JSON.parse((await get(`/api/marketplace/agents/${ids.get("Kandal Ysteri")}/ai-sjekk`)).body);
    const words = (s: string) => s.match(/[\p{L}\p{N}]+/gu) ?? [];
    const read = readCard(answer.card) as Array<{ kind: string; parts: Array<{ text: string; href?: string }> }>;
    const shown = read.flatMap((l) => l.parts.flatMap((p) => [p.text, p.href ? ` ${p.href} ` : ""])).join(" ");
    ok(read.length > 4 && read[0].kind === "title" && read[0].parts[0].text === "Kandal Ysteri" && read.some((l) => l.kind === "heading"), "g8a: the card's marks become a title, headings and lines", read.map((l) => l.kind));
    same(words(shown), words(answer.card), "g8b: every word an assistant is given is on the page, in the same order");
    ok(!/[#*_]{2}|\]\(|^#/.test(read.flatMap((l) => l.parts.map((p) => p.text)).join("\n")), "g8c: and none of the marks");
    same(readLine("Se [kart](https://x.example/a) og **åpent** nå"), [{ text: "Se " }, { text: "kart", href: "https://x.example/a" }, { text: " og " }, { text: "åpent", strong: true }, { text: " nå" }], "g8d: a link and a strong word");
    same(readLine("[x](javascript:alert(1))"), [{ text: "[x](javascript:alert(1))" }], "g8e: only web addresses become links");
    same(readCard("- en\n---\n_to_\n\n## tre").map((l: any) => [l.kind, l.parts[0].text]), [["item", "en"], ["note", "to"], ["heading", "tre"]], "g8f: an item, the last note and a heading");
    const missing = Object.keys(dataOf(html).tekst.missing);
    ok(answer.missing.every((k: string) => missing.includes(k)), "g8g: every thing that can be missing has a word on the page", { answer: answer.missing, missing });

    // ── g9: an error in the new top ──
    const prepare = db.prepare, prevError = console.error, told: string[] = [];
    setEnv("RFB_FOR_PRODUSENTER_V2_ENABLED", "0");
    const asBefore = (await get("/for-produsenter")).body;
    setEnv("RFB_FOR_PRODUSENTER_V2_ENABLED", "1");
    ok(!!(await samtale.conversationOfTheDay()) && !/id="p2-form"/.test(asBefore), "g9a: the conversation is there, and the page as it was is known");
    try {
      console.error = (...x: unknown[]) => { told.push(String(x[0])); };
      (db as any).prepare = function (sql: string) { if (/COUNT\(\*\) AS n FROM agents WHERE id IN/.test(sql)) throw new Error("the disk is gone"); return prepare.call(this, sql); };
      const instead = await get("/for-produsenter");
      ok(instead.status === 200 && instead.body === asBefore && told.some((m) => m.startsWith("[for-produsenter]")),
        "g9b: when the new top fails, the page as it was is shown, and the log says so", { status: instead.status, told });
    } finally { (db as any).prepare = prepare; console.error = prevError; }
    ok(/id="p2-form"/.test((await get("/for-produsenter")).body), "g9c: and the new top is back when the error is gone");
  } catch (e) {
    ok(false, "the producers' page tests threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    files.__setKart3dDirForTesting(null);
    samtale.__resetConversationForTesting();
    __setDbForTesting(prevDb as any);
    db.close();
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    fs.rmSync(built, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbForProdusenterV2Tests({ log: true }).then((r) => {
    console.log(`\nrfb-for-produsenter-v2: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
