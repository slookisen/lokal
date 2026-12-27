/**
 * rfb-forside-v3.test.ts — A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S2: Rett fra Bonden's
 * front page for buyers.
 *
 *   f1  off: today's front page, with nothing of the new one; on: the new page
 *       on «/» only, «/en» untouched.
 *   f2  the head is today's: title, description, canonical, languages, JSON-LD
 *       and the assistants' search tool.
 *   f3  (AK3) everything is in the HTML and visible without script: heading,
 *       search form to /sok, numbers, promise, conversation, the ten kinds of
 *       goods with counts, questions and answers, the footer's links.
 *   f4  (AK8) the conversation: the same all day, another the next; real
 *       producers who list the goods; nothing stored; none when nobody fits.
 *   f5  the sentence over the hits, for every kind of answer.
 *   f6  (AK12) every text a visitor sees comes from the list of new texts or
 *       from the site as it is today, and none holds a trade word.
 *   f7  not packed: no picture, no script, all the text.
 *   f8  a name with markup in it is text, in the page and in its data.
 *   f9  the files the page asks for exist, and nothing comes from another site.
 *   f10 (A2A dev-request 2026-12-24-rfb-nye-undersider-kart-og-profiler, AK1 and
 *       AK2) the cards on the map: off, the page is as it was; on, only the
 *       button, the styles and the script's own words are added.
 *
 * Own :memory: database and loopback server. Sets and restores the switches.
 *
 * Exported runRfbForsideV3Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-forside-v3.test.ts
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
const ENV_KEYS = [
  "RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_FORKLARINGSFILM_ENABLED", "RFB_KARTKORT_ENABLED", "RFB_FORSIDE_V2_ENABLED", "RFB_WEBMCP_ENABLED", "FOR_PRODUSENTER_PAGE_ENABLED",
  "PRODUSENTLOFTET_ENABLED", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH",
];
const DAY = 86_400_000;
/** Noon in Norway, 22 December 2026. */
const NOON = Date.UTC(2026, 11, 22, 11);

const decode = (s: string) => s.replace(/&middot;/g, "·").replace(/&rarr;/g, "→").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&");
/** The texts between the tags, without scripts, styles and icons. */
const textsOf = (html: string): string[] =>
  html.replace(/<(script|style|svg|noscript)\b[\s\S]*?<\/\1>/g, "").split(/<[^>]+>/).map((s) => decode(s).replace(/\s+/g, " ").trim()).filter(Boolean);
const mainOf = (html: string): string => /<main class="v3"[\s\S]*?<\/main>/.exec(html)?.[0] ?? "";
const section = (html: string, name: string): string => new RegExp(`<section[^>]*data-v3="${name}"[\\s\\S]*?</section>`).exec(html)?.[0] ?? "";

export async function runRfbForsideV3Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const { conversationService } = require("../services/conversation-service") as typeof import("../services/conversation-service");
  const geocoding = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const files = require("../services/rfb-kart-filer") as typeof import("../services/rfb-kart-filer");
  const samtale = require("../services/rfb-samtale") as typeof import("../services/rfb-samtale");
  const { CONVERSATION_EXAMPLES } = require("../config/rfb-samtale-eksempler") as typeof import("../config/rfb-samtale-eksempler");
  const { KJOPER_TEKST, I_DRIFT } = require("./rfb-nye-forsider-tekster") as typeof import("./rfb-nye-forsider-tekster");
  const { rfbForsideV2Text, hasTradeWords } = require("./rfb-forside-v2") as typeof import("./rfb-forside-v2");
  const { t } = require("../i18n/t") as typeof import("../i18n/t");
  const origStart = conversationService.startConversation;
  let conversations = 0;
  let server: http.Server | null = null;
  const built = fs.mkdtempSync(path.join(os.tmpdir(), "rfb-forside-v3-"));
  // The ground close to the farms may lie on this machine; here it does not, except where f10h brings one.
  const ground = require("../services/rfb-terreng") as typeof import("../services/rfb-terreng");
  ground.__setGroundDirForTesting(path.join(built, "uten-bakke"));
  try {
    if (!env.DENTAL_DB_PATH) env.DENTAL_DB_PATH = ":memory:";
    if (!env.EXPERIENCES_DB_PATH) env.EXPERIENCES_DB_PATH = ":memory:";
    for (const k of ["OWNER_FEATURES_ENFORCE", "RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_FORKLARINGSFILM_ENABLED", "RFB_KARTKORT_ENABLED"]) setEnv(k, null);
    for (const k of ["RFB_FORSIDE_V2_ENABLED", "RFB_WEBMCP_ENABLED", "FOR_PRODUSENTER_PAGE_ENABLED", "PRODUSENTLOFTET_ENABLED"]) setEnv(k, "1");
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    samtale.__resetConversationForTesting();
    const cfgMod = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { cfgMod.loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    geocoding.__clearGeocodeCacheForTesting();
    geocoding.__setGeocodingFetchForTesting((async () => new Response('{"navn":[],"kommuner":[],"adresser":[]}', { status: 200, headers: { "content-type": "application/json" } })) as any);
    (conversationService as any).startConversation = (...args: unknown[]) => { conversations++; return (origStart as any).apply(conversationService, args); };

    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const ids = new Map<string, string>();
    const mk = (name: string, city: string, lat: number, lng: number, categories: string[], products: string[], verified = false): void => {
      const slug = name.replace(/[^a-zA-Z]/g, "").toLowerCase();
      const a = (marketplaceRegistry as any).register({
        name, description: `${city}: mat fra egen gård.`, provider: name, contactEmail: `${slug}@example.invalid`,
        url: `https://${slug}.example.invalid`, role: "producer", location: { lat, lng, city }, categories, tags: [],
        skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      db.prepare("UPDATE agents SET geo_precision = 'address', is_verified = ? WHERE id = ?").run(verified ? 1 : 0, a.id);
      knowledgeService.upsertKnowledge(a.id, { products: products.map((p) => ({ name: p, category: categories[0] })) } as any);
      ids.set(name, a.id);
    };
    // Four who list honey near Hamar, one who only keeps the category, one far away. Cheese near Trondheim: three.
    mk("Lyngbigården", "Hamar", 60.795, 11.068, ["honey"], ["Lynghonning", "Bivoks"], true);
    mk("Søtgården", "Elverum", 60.881, 11.562, ["honey", "vegetables"], ["Sommerhonning 500 g", "Gulrøtter"], true);
    mk("Bredgården", "Gjøvik", 60.796, 10.691, ["honey", "meat"], ["Urtehonning", "Lammekjøtt"], true);
    mk("Bikuben", "Løten", 60.82, 11.34, ["honey"], ["Skoghonning"], true);
    mk("Voksloftet", "Stange", 60.72, 11.19, ["honey"], ["Bivokslys"], true);
    mk("Langtvekk", "Bodø", 67.28, 14.4, ["honey"], ["Honning"], true);
    mk("Ystegarden", "Trondheim", 63.43, 10.39, ["dairy"], ["Brunost"]);
    mk("Nedre ysteri", "Melhus", 63.28, 10.28, ["dairy"], ["Ost på glass"]);
    mk(`Fjøset <b onclick="x">&amp; "Ku"</b></script>`, "Stjørdal", 63.47, 10.92, ["dairy"], ["Hvit ost"], true);
    // Near the cheese, in the same category, with goods that only sound like it.
    mk("Mosteriet", "Trondheim", 63.42, 10.41, ["dairy", "fruit"], ["Eplemost", "Rabarbramost"], true);
    mk("Rostehuset", "Trondheim", 63.44, 10.42, ["dairy", "meat"], ["Rostbiff", "Kostholdskurs", "Ostekurs"], true);
    mk("Bare kategorien", "Hamar", 60.79, 11.07, ["honey"], ["Honning"], true); // the category's name: a guess, not a product
    // As many as there are questions: the window must still move between them.
    const south = CONVERSATION_EXAMPLES.map((_, i) => `Bigård ${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i]}`);
    for (const [i, name] of south.entries()) mk(name, "Kristiansand", 58.1 + i / 100, 8, ["honey"], ["Kysthonning"]);
    mk("Skjult ysteri", "Trondheim", 63.42, 10.4, ["dairy"], ["Ost"]);
    db.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id = ?").run(ids.get("Skjult ysteri"));
    (marketplaceRegistry as any).invalidateCache?.();

    const app = express();
    app.use((req: any, res, next) => {
      req.lang = req.path === "/en" || req.path.startsWith("/en/") ? "en" : "no";
      if (req.lang === "en") req.url = req.url.replace(/^\/en\/?/, "/");
      next();
    });
    app.use((require("./rfb-kart") as typeof import("./rfb-kart")).default as any);
    app.use((require("./seo") as typeof import("./seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (p: string) => new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: p, agent: false, headers: { "User-Agent": CHROME, Host: "rettfrabonden.com", Accept: "text/html" } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, type: String(res.headers["content-type"]), body: Buffer.concat(chunks).toString("utf8") }));
      }).on("error", reject);
    });

    // The files as the build step leaves them (built for real in kart3d.test.ts).
    const entries: Record<string, string> = {
      forside: "forside-AAAA1111.js", tre: "tre-AAAA1112.js", "norge-bred.webp": "norge-bred-aaaa1113.webp", "norge-hoy.webp": "norge-hoy-aaaa1114.webp",
      "bord-bred.webp": "bord-bred-aaaa1115.webp", "bord-hoy.webp": "bord-hoy-aaaa1116.webp", "familjen.woff2": "familjen-aaaa1117.woff2",
    };
    for (const f of Object.values(entries)) fs.writeFileSync(path.join(built, f), "x");
    fs.writeFileSync(path.join(built, "manifest.json"), JSON.stringify({ entries, files: Object.fromEntries(Object.values(entries).map((f) => [f, { type: "text/plain", bytes: 1 }])) }));
    files.__setKart3dDirForTesting(built);

    // ── f1: the switch ──
    const offNo = (await get("/")).body;
    const offEn = (await get("/en")).body;
    ok(!/v3-|\/kart3d\/|Familjen/.test(offNo + offEn), "f1a: off: nothing of the new page on «/» or «/en»");
    setEnv("RFB_FORSIDE_V3_ENABLED", "1");
    const page = await get("/");
    const html = page.body;
    const main = mainOf(html);
    ok(page.status === 200 && page.type.startsWith("text/html") && main.length > 3000, "f1b: on: «/» is the new page", { status: page.status, type: page.type, length: main.length });
    const nonces = (s: string) => s.replace(/\d{2}:\d{2}:\d{2}/g, "");
    ok(nonces((await get("/en")).body) === nonces(offEn), "f1c: on: «/en» is as before, byte for byte");
    setEnv("RFB_FORSIDE_V3_ENABLED", "0");
    ok(nonces((await get("/")).body) === nonces(offNo), "f1d: «0» gives today's page again");
    setEnv("RFB_FORSIDE_V3_ENABLED", "1");

    // ── f2: the head ──
    const headOf = (s: string) => {
      const head = s.slice(0, s.indexOf("</head>"));
      return {
        title: /<title>[\s\S]*?<\/title>/.exec(head)?.[0], tags: [...head.matchAll(/<(?:meta|link)\b[^>]*>/g)].map((m) => m[0]).filter((x) => !/rel="preload"/.test(x)),
        ld: [...s.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => m[1]),
      };
    };
    const [before, now] = [headOf(offNo), headOf(html)];
    same(now.title, before.title, "f2a: the same title");
    same(now.tags, before.tags, "f2b: the same description, canonical, languages and sharing tags");
    ok(now.ld.length >= 2 && JSON.stringify(now.ld) === JSON.stringify(before.ld), "f2c: the same JSON-LD", { now: now.ld.length, before: before.ld.length });
    const tool = (s: string) => /<script[^>]*src="([^"]*webmcp[^"]*)"/.exec(s)?.[1];
    ok(!!tool(offNo) && tool(html) === tool(offNo), "f2d: the assistants' search tool is on the page, as before", [tool(offNo), tool(html)]);

    // ── f3: without script ──
    const search = section(main, "sok");
    ok((main.match(/<h1/g) ?? []).length === 1 && search.includes(`<h1>${t("no", "home.hero_title")}</h1>`), "f3a: one h1, today's heading");
    ok(/<form[^>]*action="\/sok"[^>]*method="GET"/.test(search) && /<input[^>]*name="q"/.test(search) && /<button type="submit">/.test(search), "f3b: the search is a form to /sok");
    ok(/<strong>23 produsenter<\/strong> &middot; \d+ steder/.test(section(main, "sok")), "f3c: the number line counts the producers of the open lists", textsOf(search));
    const promise = section(main, "loftet");
    ok(promise.includes("Ingen kan betale for å komme foran.") && promise.includes('href="/slik-rangerer-vi"'), "f3d: the promise, with the way to «Slik rangerer vi»");
    const goods = [...section(main, "kategorier").matchAll(/<a href="\/sok\?q=([^"]+)" data-sok="([^"]+)"><span>([^<]+) <small>\((\d+)\)<\/small>/g)].map((m) => ({ q: decodeURIComponent(m[1]), sok: decode(m[2]), label: m[3], n: Number(m[4]) }));
    ok(goods.length === 10 && goods.every((g) => g.q === g.sok), "f3e: ten kinds of goods, each a link to its search", goods);
    same([goods.find((g) => g.label === "Honning")?.n, goods.find((g) => g.label === "Meieri")?.n], [18, 5], "f3f: with the number of producers on the open lists");
    // The labels on the table, drawn as boxes with three-digit numbers: none on another, on the heading or the row below, or outside the window.
    const spots = [...section(main, "kategorier").matchAll(/<li style="([^"]+)"><a [^>]+><span>([^<]+) </g)].map((m) => ({ name: decode(m[2]), at: Object.fromEntries(m[1].split(";").map((d) => [d.slice(2, 4), Number(d.slice(5))])) as Record<string, number> }));
    same(spots.length, 7, "f3f1: seven of the ten lie on the table");
    // The rules the boxes below are drawn from. Whoever changes one of them changes the drawing too.
    const drawnFrom = [
      ".v3-bord { position: relative; height: 100vh; height: 100svh; min-height: 540px; max-height: 1180px; overflow: hidden; container-type: size;", ".v3-bord { min-height: max(416px + 64vw, 110px + 102vw); }",
      ".v3-bilde { position: absolute; left: 50%; top: 50%; translate: -50% -50%; width: max(100vw, 177.78vh); width: max(100cqw, 177.78cqh); aspect-ratio: 16 / 9; }",
      ".v3-bilde { width: max(100vw, 46.15vh); width: max(100cqw, 46.15cqh); aspect-ratio: 6 / 13; }",
      "left: min(var(--bx) * 100%, 50% + 50vw - 38px); top: calc(var(--by) * 100%); }", ".v3-bilde li { --a: var(--ha); --o: var(--ho); left: calc(var(--hx) * 100%); top: calc(var(--hy) * 100%); }",
      "top: clamp(76px, 10vh, 120px); max-width: 13em; font-size: clamp(34px, min(4.6vw, 9vh), 72px);", ".v3-bord h2 { top: 64px; font-size: 28px; }",
      "@media (min-width: 900px), (min-aspect-ratio: 1/1) { .v3-bord h2 { max-width: none; } }", "@media (max-width: 899px) and (min-aspect-ratio: 1/1) { .v3-bord h2 { top: 64px; } }",
      "@media (min-width: 900px) and (max-height: 760px) { .v3-bord h2 { top: 64px; font-size: min(4.6vw, 8vh); } }", "@media (min-width: 900px) and (min-aspect-ratio: 21/10) { .v3-bord h2 { top: 64px; font-size: min(3.6vw, 50px); } }",
      ".v3-bord { view-timeline: --v3-bord; }", ".v3-bilde { animation: v3-naermere linear both; animation-timeline: --v3-bord; }", "@keyframes v3-naermere { from { transform: scale(1.12); } 45%, to { transform: none; } }",
    ];
    same(drawnFrom.filter((rule) => !html.includes(rule)), [], "f3f2: the table is laid out by the rules the test draws from");
    // On a phone the box round «Bær», which nobody sees, lay over the middle of «Grønnsaker» and took the tap.
    const style = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
    ok(style.includes(".v3-bord h2, .v3-ved-siden, .v3-bilde li { pointer-events: none; }") && style.includes(".v3-bord a { pointer-events: auto; }") && (style.match(/\.v3-(?:bord|bilde|ved-siden)[^{}]*\{[^}]*pointer-events: auto/g) ?? []).length === 1, "f3f4: only the labels take a tap, not the heading, the row or the boxes round the labels");
    ok(/@media \(min-width: 769px\) and \(max-width: 820px\) \{\s*\.nav-logo \{ font-size: 1rem; \} \.nav-links \{ gap: 8px; \} \.nav-links > a \{ font-size: \.75rem; \}/.test(style), "f3f5: the menu is tighter on a narrow tablet, where it used to be wider than the window");
    ok(/\n  \.ft \{ position: relative;/.test(style), "f3f6: the footer lies over the picture behind the page, which covered its first links on short pages");
    const crossing: string[] = [];
    const windows = [[1920, 1080], [1440, 900], [1280, 720], [1024, 768], [844, 390], [768, 1024], [2560, 940], [1920, 915], [1920, 914], [1920, 800], [1536, 761], [1536, 730], [1440, 700], [1366, 650], [1280, 632], [1280, 600], [1024, 600], [932, 430], [900, 414], [896, 414], [812, 375], [667, 375], [568, 320], [1440, 2560], [1200, 1800], [1200, 1500], [1080, 1920], [900, 1200], [540, 701], [430, 932], [412, 600], [390, 844], [390, 664], [375, 667], [375, 553], [360, 640], [344, 882], [320, 900], [320, 568], [320, 454], [280, 653]];
    for (const [w, vh] of windows) {
      const tall = w / vh <= 0.8, h = Math.max(tall ? Math.max(416 + 0.64 * w, 110 + 1.02 * w) : 540, Math.min(1180, Math.max(540, vh))), pw = Math.max(w, tall ? h * 6 / 13 : h * 16 / 9), ph = tall ? pw * 13 / 6 : pw * 9 / 16, k = tall ? "h" : "b";
      const width = (name: string) => (tall ? 62 + name.length * 7.6 : 73 + name.length * 8.3);
      const boxes = spots.map(({ name, at }) => {
        const x = (w - pw) / 2 + (tall ? at.hx * pw : Math.min(at.bx * pw, pw / 2 + w / 2 - 38)), y = (h - ph) / 2 + at[k + "y"] * ph, l = x - at[k + "a"] * width(name), t = at[k + "o"] ? y - 58 : y + 14;
        return { name, l, r: l + width(name), t, b: t + 44 };
      });
      const edge = w < 900 ? 20 : Math.max(24, (w - 1280) / 2);
      // The heading: 12.9 em on one line, else 7.5 em over 5.3 em. In a window wider than it is high, the English one: 15.1 em on one line.
      const short = w < 900 && vh <= 700 && w <= vh, low = w >= 900 && vh <= 760, wide = w >= 900 && w / vh >= 2.1, one = w >= 900 || w >= vh;
      const size = wide ? Math.min(0.036 * w, 50) : low ? Math.min(0.046 * w, 0.08 * vh) : short ? 28 : Math.min(72, Math.max(34, Math.min(0.046 * w, 0.09 * vh)));
      const top = short || low || wide || (w < 900 && w >= vh) ? 64 : Math.min(120, Math.max(76, vh / 10));
      (one ? [15.1] : w - edge - 24 >= 12.9 * size ? [12.9] : [7.5, 5.3]).forEach((em, n) => boxes.push({ name: "the heading", l: edge, r: edge + em * size, t: top + n * 1.05 * size, b: top + (n + 1) * 1.05 * size }));
      // The row below wraps, and stands on the bottom.
      const rows: Array<typeof boxes> = [[]];
      let left = edge;
      for (const name of goods.map((g) => g.label).filter((n) => !spots.some((q) => q.name === n))) {
        if (left + width(name) > w - 20 && left > edge) { rows.push([]); left = edge; }
        rows[rows.length - 1].push({ name, l: left, r: left + width(name), t: 0, b: 0 }); left += width(name) + 8;
      }
      rows.reverse().forEach((row, n) => row.forEach((q) => { q.b = h - (w < 900 ? 22 : 28) - n * 52; q.t = q.b - 44; boxes.push(q); }));
      boxes.forEach((a, n) => {
        if (a.l < 0 || a.r > w || a.t < 56 || a.b > h) crossing.push(`${w}x${vh}: ${a.name} outside`);
        for (const c of boxes.slice(n + 1)) if (a.name !== c.name && a.l < c.r && c.l < a.r && a.t < c.b && c.t < a.b) crossing.push(`${w}x${vh}: ${a.name} on ${c.name}`);
      });
    }
    same(crossing, [], "f3f3: and no label lies on another, on the heading or outside, from 280 to 2560 pixels, also standing on end and in low windows");
    const faq = (s: string) => /<section class="sec fq-sec"[\s\S]*?<\/section>/.exec(s)?.[0] ?? "";
    ok(faq(main).includes('id="sporsmal-og-svar"') && faq(main) === faq(offNo), "f3g: the questions and answers, as today");
    const links = (s: string) => [...s.slice(s.indexOf('<footer class="ft">')).matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    ok(links(html).length > 10 && JSON.stringify(links(html)) === JSON.stringify(links(offNo)), "f3h: the footer's links, as today");
    const hidden = [...main.matchAll(/<(\w+)[^>]*\shidden(?:\s|>)[^>]*/g)].map((m) => /id="([^"]+)"/.exec(m[0])?.[1] ?? m[1]);
    same(hidden, ["canvas", "v3-svar", "v3-stans"], "f3i: only the map, the answer box and the stop button are hidden until a script shows them");
    ok(/<noscript><style>\.v3-naer\{display:none!important\}<\/style><\/noscript>/.test(html), "f3j: «Finn i nærheten» needs a script, so it is not shown without one");
    const css = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
    const faded = [...css.matchAll(/([^{}]+)\{[^{}]*(?:opacity:\s*0[;\s}]|visibility:\s*hidden)/g)].map((m) => m[1].trim()).filter((s) => /v3-/.test(s) && !/^#v3-merker b$|canvas$|^\.v3-3d picture$|\.v3-spiller/.test(s));
    same(faded, [], "f3k: no text waits for a script to become visible");
    const featured = [...section(main, "produsenter").matchAll(/<li><a href="(\/produsent\/[^"]+)">/g)].map((m) => m[1]);
    ok(featured.length > 0 && featured.length <= 6 && new Set(featured).size === featured.length, "f3l: up to six producers, each with a link to its profile", featured);

    // ── f4: the conversation ──
    const at = async (ms: number) => { samtale.__resetConversationForTesting(); return samtale.conversationOfTheDay(ms); };
    const today = await at(NOON);
    ok(!!today && today.hits.length === 2 && today.date === "22. desember 2026", "f4a: two hits, dated today", today);
    same(await at(NOON + 9 * 3600_000), today, "f4b: the same conversation all day");
    const days = [];
    for (let i = 0; i < 11 * 12; i++) days.push(await at(NOON + i * DAY));
    ok(days.every((d, i) => i === 0 || JSON.stringify([d!.goods, d!.hits.map((h) => h.id)]) !== JSON.stringify([days[i - 1]!.goods, days[i - 1]!.hits.map((h) => h.id)])),
      "f4c: another question or other producers every day", days.map((d) => [d!.goods, d!.place, d!.hits.map((h) => h.name)]));
    const named = new Set(days.flatMap((d) => d!.hits.map((h) => h.name)));
    ok(["Lyngbigården", "Søtgården", "Bredgården", "Bikuben", "Ystegarden", "Nedre ysteri", ...south].every((n) => named.has(n)), "f4d: everybody who fits has a turn", [...named]);
    const { osloDayIndex } = require("./rfb-forside-v2") as typeof import("./rfb-forside-v2");
    const n = CONVERSATION_EXAMPLES.length;
    const its = CONVERSATION_EXAMPLES.findIndex((e) => e.id === "honning-kristiansand");
    const first = NOON + ((its - osloDayIndex(NOON) % n + n) % n) * DAY;
    const south11 = new Set<string>();
    for (let i = 0; i < 6; i++) for (const h of (await at(first + i * n * DAY))!.hits) south11.add(h.name);
    ok(south11.size === 11 && south.every((name) => south11.has(name)), "f4d2: as many producers as questions: six times the same question shows them all", [...south11]);
    ok(!named.has("Voksloftet") && !named.has("Langtvekk") && !named.has("Skjult ysteri") && !named.has("Bare kategorien") && !named.has("Mosteriet") && !named.has("Rostehuset"), "f4e: nobody who does not list the goods (or lists only the category, or what only sounds like it), is far away, or is hidden", [...named]);
    ok(days.every((d) => d!.hits.every((h) => h.products.length > 0 && h.products.every((p) => samtale.namesGoods(p, d!.goods)) && /^\/produsent\/[a-z0-9-]+$/.test(h.path))), "f4f: each hit shows the products that answer, and links to the profile");
    samtale.__resetConversationForTesting();
    const talk = section((await get("/")).body, "samtale");
    const shown = (await samtale.conversationOfTheDay())!;
    ok(talk.includes(`Hvem lager ${shown.goods} nær ${shown.place}?`) && shown.hits.every((h) => talk.includes(`<a href="${h.path}">`)) && talk.includes(`hentet ${shown.date}.`), "f4g: the page shows today's conversation", textsOf(talk));
    ok(conversations === 0 && (db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n === 0, "f4h: no conversation is stored");
    ok(new Set(CONVERSATION_EXAMPLES.map((e) => e.id)).size === CONVERSATION_EXAMPLES.length && CONVERSATION_EXAMPLES.every((e) => e.lat > 57.9 && e.lat < 71.3 && e.lng > 4.4 && e.lng < 31.2 && !hasTradeWords(e.goods + e.place)), "f4i: the questions have their own names and places in Norway");

    const goodsRule = (goods: string, yes: string[], no: string[]) => [...yes.filter((p) => !samtale.namesGoods(p, goods)), ...no.filter((p) => samtale.namesGoods(p, goods))];
    same(goodsRule("ost", ["Ost", "Brunost", "Hvit ost, 500 g", "Geitost (kvit)", "Kremost", "Gammelost", "Ost på glass", "Osten vår", "Oster", "Gulost", "Ferskost", "Geitemelkost", "Røykost", "Klosterost", "Skjørost", "Grillost", "Blåskimmelost", "Brimost", "Fetaost"],
      ["Eplemost", "Most", "Rostbiff", "Rost", "Kostholdskurs", "Frokost", "Ostekurs", "Ostehøvel", "Posten", "Kompost", "Husmannskost", "Kjøttrost", "Lammerost", "Lysrost", "Helsekost", "Hverdagskost", "Vegetarkost", "Frosten blomkål"]), [], "f4k: what is cheese, and what only sounds like it");
    same(goodsRule("honning", ["Lynghonning", "Honning 500 g", "HONNING"], ["Honningkake", "Honningmelon"]).concat(goodsRule("eplemost", ["Eplemost", "Klar eplemost"], ["Eplemostglass", "Eple"]), goodsRule("brød", ["Surdeigsbrød", "Brødet"], ["Brødkniv"])), [],
      "f4l: the last part of a word says what the thing is");
    const day9 = NOON + ((CONVERSATION_EXAMPLES.findIndex((e) => e.id === "ost-trondheim") - osloDayIndex(NOON) % n + n) % n) * DAY;
    const counted = () => (db.prepare("SELECT COALESCE(SUM(discovery_count), 0) AS n FROM agents").get() as { n: number }).n;
    const countedBefore = counted();
    const cheese = (await at(day9))!;
    ok(cheese.goods === "ost" && counted() === countedBefore, "f4m: the page's own search raises nobody's count of times found", { goods: cheese.goods, counted: counted() - countedBefore });
    ok((await samtale.conversationOfTheDay(day9 + 1000)) === cheese, "f4n: kept for some minutes");
    const { runAsPublicView } = require("../services/agent-visibility") as typeof import("../services/agent-visibility");
    const seenByAdmin = await runAsPublicView(() => samtale.conversationOfTheDay(day9 + 1000));
    ok(seenByAdmin !== cheese && (await samtale.conversationOfTheDay(day9 + 1000)) === cheese, "f4o: the admin's «as public» view neither uses nor replaces it");
    db.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id = ?").run(cheese.hits[0].id);
    const without = await samtale.conversationOfTheDay(day9 + 2000);
    ok(!!without && !without.hits.some((h) => h.id === cheese.hits[0].id), "f4p: a producer who is hidden is gone from it at once", without?.hits);
    db.prepare("UPDATE agents SET catalog_hidden = 0 WHERE id = ?").run(cheese.hits[0].id);
    // The owner's «not to AI assistants»: the page shows what an assistant answers, so nobody who said no is in it.
    const kept = [cheese.hits[0].id, ids.get("Lyngbigården")!];
    setEnv("OWNER_FEATURES_ENFORCE", "1");
    setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", kept.map((id) => `rfb:${id}`).join(","));
    const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
    const choose = (on: boolean) => kept.map((id) => (setOwnerFeatureValue as any)("rfb", id, "visibility.ai_assistants", on, { actor: "owner" }, { db }).kind);
    ok((await at(day9))!.hits.some((h) => h.id === kept[0]), "f4r: with the enforcement on and no choice made, the producer is in it");
    choose(false);
    const refused = await samtale.conversationOfTheDay(day9 + 3000);
    ok(!!refused && !refused.hits.some((h) => kept.includes(h.id)), "f4s: a producer whose owner says no to AI assistants is gone from it at once", refused?.hits);
    const later = [];
    for (let i = 0; i < 2 * n; i++) later.push(await at(NOON + i * DAY));
    ok(later.every((d) => !!d && !d.hits.some((h) => kept.includes(h.id))), "f4t: and is not in any other day's either", later.map((d) => d?.hits.map((h) => h.name)));
    choose(true);
    ok((await at(day9))!.hits.some((h) => h.id === kept[0]), "f4u: a yes brings the producer back");
    setEnv("OWNER_FEATURES_ENFORCE", null);
    setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", null);
    const { renderRfbForsideV3 } = require("./rfb-forside-v3") as typeof import("./rfb-forside-v3");
    const marked = section(renderRfbForsideV3({
      heroTitleHtml: "", heroSub: "", searchAction: "/sok", searchAria: "", searchButton: "", producers: 1, places: 1, ai: null, slikTellerViHref: "/", slikRangererViHref: "/",
      conversation: { ...cheese, hits: cheese.hits.map((h) => ({ ...h, name: "<i>navn</i>", place: "<i>sted</i>", products: ["<i>vare</i>"] })) },
      samtalerHref: "/", chatgptUrl: "/", claudeUrl: "/", goods: [], featured: [], verifiedHref: "/", selgerHref: "/", faqHtml: "",
    } as any), "samtale");
    ok(["navn", "sted", "vare"].every((w) => marked.includes(`&lt;i&gt;${w}&lt;/i&gt;`) && !marked.includes(`<i>${w}`)), "f4q: a name, a place and goods with markup are text", textsOf(marked));
    samtale.__resetConversationForTesting();

    // ── f5: the sentence over the hits ──
    const { sentenceFor, goodsIn } = require("../kart3d/ord.js") as { sentenceFor: (a: any, T: any, o?: any) => string; goodsIn: (q: string, place?: string) => string };
    const data = JSON.parse(/<script type="application\/json" id="v3-tekst">([\s\S]*?)<\/script>/.exec(html)![1]);
    const T = data.tekst;
    const answer = (o: object) => ({ query: "", place: null, radius_km: null, widened: false, needs_position: false, outside_norway: null, unmatched_terms: [], count: 5, total: 5, total_is_minimum: false, ...o });
    const hamar = { name: "Hamar", lat: 60.79, lng: 11.07 };
    const cases: Array<[object, object | undefined, string]> = [
      [{ query: "honning nær Hamar", place: hamar, radius_km: 30 }, undefined, "5 treff på honning innen 30 km fra Hamar."],
      [{ query: "Hamar", place: hamar, radius_km: 30 }, undefined, "5 treff innen 30 km fra Hamar."],
      [{ query: "2317 egg", place: { ...hamar, name: "Hamar (2317)" }, radius_km: 50, count: 1, total: 1 }, undefined, "1 treff på egg innen 50 km fra Hamar (2317)."],
      [{ query: "honning", total: 100, total_is_minimum: true }, undefined, "100+ treff på honning."],
      [{ query: "honning", radius_km: 30 }, { near: true }, "5 treff på honning innen 30 km fra deg."],
      [{ query: "", radius_km: 10 }, { near: true }, "5 treff innen 10 km fra deg."],
      [{ query: "geitost i Hamar", place: hamar, widened: true }, undefined, "Få treff nær Hamar. Viser hele Norge."],
      [{ query: "honning i Vestfold", place: { name: "Vestfold", lat: 59.3, lng: 10.2 } }, undefined, "5 treff på honning i Vestfold."],
      [{ query: "honning i Vestfold?", place: { name: "Vestfold", lat: 59.3, lng: 10.2 } }, undefined, "5 treff på honning i Vestfold."],
      [{ query: "egg nær meg", needs_position: true }, undefined, I_DRIFT.trengerPosisjon],
      [{ query: "ost i Stockholm", outside_norway: "Stockholm", count: 0, total: 0 }, undefined, "Rett fra Bonden dekker bare småskala matprodusenter i Norge, og «Stockholm» ligger utenfor. Ingen produsenter foreslås."],
      [{ query: "smør", count: 0, total: 0 }, undefined, "Ingen resultater for «smør»"],
    ];
    for (const [a, o, want] of cases) same(sentenceFor(answer(a), T, o), want, `f5a: «${want}»`);
    ok(sentenceFor(answer({ query: "drage", unmatched_terms: ["drage"], count: 0, total: 0 }), T).includes("«drage»"), "f5b: an unknown word is named");
    same([goodsIn("egg og grønnsaker nær Hamar", "Hamar"), goodsIn("ost i Voss!", "Voss"), goodsIn("ost nær meg"), goodsIn("Hamarost", "Hamar"), goodsIn("potet i ås", "Ås"), goodsIn("honey near me"), goodsIn("cheese around Hamar", "Hamar"), goodsIn("eggs nearby")], ["egg og grønnsaker", "ost", "ost", "Hamarost", "potet", "honey", "cheese", "eggs"], "f5c: the goods without the place, in either language");

    // ── f5e: the numbered pins never cover each other ──
    const { spread } = require("../kart3d/naaler.js") as { spread: (p: Array<{ x: number; y: number }>, room: number) => Array<{ x: number; y: number }> };
    const apart = (pins: Array<{ x: number; y: number }>) => Math.min(...pins.flatMap((a, i) => pins.slice(i + 1).map((b) => Math.hypot(a.x - b.x, a.y - b.y))));
    const close = [[{ x: 100, y: 100 }, { x: 100, y: 100 }, { x: 101, y: 98 }], [{ x: 10, y: 50 }, { x: 14, y: 60 }, { x: 30, y: 52 }]];
    ok(close.every((c) => apart(spread(c, 31)) > 30.5 && Math.abs(spread(c, 31).reduce((n, p) => n + p.x, 0) - c.reduce((n, p) => n + p.x, 0)) < 0.01), "f5e: pins on top of each other move apart, evenly to both sides", close.map((c) => spread(c, 31)));
    const wide = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 5, y: 80 }];
    same([spread(wide, 31), spread([], 31)], [wide, []], "f5f: pins with room enough stay where they are");

    // ── f5g: where the camera goes ──
    const { areaOf, areaShot, countryShot } = require("../kart3d/omraade.js") as { areaOf: (a: any, numbered: any[], own?: any) => any; areaShot: (area: any, gap: number | null) => any; countryShot: (gap: number | null) => any };
    const hit = (lat: number | null, lng = 6.4, distance_km: number | null = null) => ({ position: lat === null ? null : { lat, lng }, distance_km });
    const numbered = (hits: any[]) => hits.filter((h) => h.position).slice(0, 3);
    const area = (o: any, own?: object) => areaOf(answer(o), numbered(o.producers), own);
    const voss = { name: "Voss", lat: 60.6, lng: 6.4 };
    const around = [hit(60.4), hit(null), hit(60.2), hit(60.3), hit(62)];
    same(area({ place: voss, radius_km: 30, producers: around }), { lat: 60.6, lng: 6.4, km: 30, aim: { lat: 60.6, lng: 6.4 } }, "f5g: hits within the radius asked for: to the place");
    const grown = area({ place: voss, radius_km: 50, widened: true, producers: around });
    ok(grown?.lat === 60.6 && grown.km === 50 && Math.abs(grown.aim.lat - 60.375) < 1e-9 && Math.abs(grown.aim.lng - 6.4) < 1e-9,
      "f5h: the area grew («ost i Voss», 50 km): still there, in the middle of the place and the numbered hits", grown);
    same([
      area({ place: voss, radius_km: null, widened: true, producers: around }),
      area({ producers: around }),
      area({ place: voss, radius_km: 50, widened: true, producers: [hit(null)] }),
      area({ place: voss, radius_km: 30, producers: [] }),
    ], [null, null, null, null], "f5i: the place was given up, no place, no light or no hits: no area");
    const north = area({ place: { name: "Nord-Norge", lat: 68, lng: 20 }, radius_km: null, producers: [hit(69, 18), hit(null), hit(67, 14)] });
    ok(north?.lat === 68 && north.aim.lat === 68 && north.aim.lng === 16 && Math.round(north.km) === 111, "f5i2: a part of the country has no radius: to where its hits are", north);
    const near3 = [hit(59.9, 10.7, 3), hit(59.95, 10.7, 8), hit(null, 0, 5)];
    same([area({ radius_km: 10, producers: near3 }, { lat: 59.9, lng: 10.7 })?.km, area({ radius_km: 50, widened: true, producers: near3 }, { lat: 59.9, lng: 10.7 })?.km], [8, 50],
      "f5j: from the visitor's own position: as far as the hits reach; in a grown area some may be further away than those that say how far");

    // ── f5k: the numbered hits are in view ──
    const { PerspectiveCamera, Vector3 } = require("../kart3d/tre.js");
    const { CURVE } = require("../kart3d/norge.js");
    const { toPlane, toScene } = require("../kart3d/projeksjon.js");
    /** Where on a w × h picture lights at these places are, as toScreen() in norge.js has it. */
    const onPicture = (shot: any, w: number, h: number, spots: number[][]) => {
      const camera = new PerspectiveCamera(shot.f, w / h, 0.02, 90);
      camera.position.set(...shot.p);
      camera.lookAt(...shot.l);
      camera.setViewOffset(w, h, shot.o[0] * w, shot.o[1] * h, w, h);
      camera.updateMatrixWorld();
      return spots.map(([lat, lng]) => {
        const { u, v } = toPlane(lat, lng);
        const p = new Vector3(...toScene(u, v, 60));
        p.y -= ((p.x - shot.p[0]) ** 2 + (p.z - shot.p[2]) ** 2) * CURVE;
        p.project(camera);
        return { x: Math.round((p.x + 1) * w / 2), y: Math.round((1 - p.y) * h / 2) };
      });
    };
    const PIN = 40; // the number stands over its light
    // Upright: the bottom of the field, and the list a third of the height below it. Beside the list: its right edge.
    const phones = [[390, 844], [390, 664], [360, 640], [768, 1024]].map(([w, h]) => ({ w, h, top: 198, bottom: 198 + h * 0.32 }));
    const wides = [[1440, 900, 640], [1024, 700, 583], [1920, 1080, 880], [844, 390, 500]].map(([w, h, left]) => ({ w, h, left }));
    const unseen = (shot: (gap: number | null) => any, spots: number[][]) => [
      ...phones.flatMap(({ w, h, top, bottom }) => onPicture(shot((top + (bottom - top) * 0.62) / h), w, h, spots).filter((p) => p.x < 14 || p.x > w - 14 || p.y < top + PIN || p.y > bottom).map((p) => ({ w, h, ...p }))),
      ...wides.flatMap(({ w, h, left }) => onPicture(shot(null), w, h, spots).filter((p) => p.x < left + 14 || p.x > w - 14 || p.y < 56 + PIN || p.y > h - 4).map((p) => ({ w, h, ...p }))),
    ];
    // Mandal, Varhaug, Halden, Solund, Trysil, Røst, Tromsø, Lakselv, Honningsvåg, Vardø, Kirkenes: the corners of the country.
    const corners = [[58.03, 7.45], [58.61, 5.65], [59.13, 11.39], [61.07, 4.85], [61.31, 12.26], [67.52, 12.1], [69.65, 18.96], [70.05, 24.97], [70.98, 25.97], [70.37, 31.11], [69.73, 30.05]];
    same(unseen(countryShot, corners), [], "f5k: hits from the whole country: every corner of it is in view, on phones and beside the list");
    // «egg i Mosjøen»: 200 km, and the hits about 170 km to the south-west.
    const farSouth = [[64.47, 11.5], [64.46, 11.52], [64.47, 11.45]];
    const mosjoen = area({ place: { name: "Mosjøen", lat: 65.84, lng: 13.19 }, radius_km: 200, widened: true, producers: farSouth.map(([lat, lng]) => hit(lat, lng)) });
    same(unseen((gap) => areaShot(mosjoen, gap), farSouth), [], "f5l: hits at the southern edge of a grown area are over the list, not behind it");

    // ── f6: where the texts come from ──
    const V2 = rfbForsideV2Text("no");
    const known: string[] = [
      ...Object.values(KJOPER_TEKST), ...Object.values(I_DRIFT),
      ...Object.values(V2).filter((v): v is string => typeof v === "string"),
      V2.bandWithNumber("{x}", "{x}"), V2.numbersProducers("{x}"), V2.numbersPlaces("{x}"), V2.numbersAi("{x}", "{x}"),
      ...textsOf(t("no", "home.hero_title")), t("no", "home.hero_sub"), t("no", "home.search_btn"), "ChatGPT", "Claude", "·", "{x} km", "({x})",
      ...textsOf(faq(offNo)), ...goods.map((g) => g.label), `${KJOPER_TEKST.K19} ${KJOPER_TEKST.K25}.`,
      ...marketplaceRegistry.getActiveAgents().flatMap((a: any) => [a.name, a.location?.city ?? ""]).filter(Boolean),
    ].map((s) => s.replace(/\s+/g, " ").trim());
    const patterns = known.map((s) => new RegExp(`^·? ?${s.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{\w+\}/g, ".+?")} ?·?$`));
    const cityLine = /^[\p{L} ,]+( · [\p{L} ,]+)?$/u;
    const inLists = [talk, section(main, "produsenter")].flatMap((s) => [...s.matchAll(/<\/b><span>([^<]*)<\/span>/g)].map((m) => decode(m[1])));
    const stray = textsOf(main).filter((s) => !patterns.some((p) => p.test(s)) && !inLists.includes(s));
    same(stray, [], "f6a: every text on the page is on the list of new texts, or on the site today");
    ok(inLists.length > 0 && inLists.every((s) => cityLine.test(s) || /Honning|onning|ost/.test(s) || Object.values(KJOPER_TEKST).includes(s as any)), "f6b: the line under a name is its goods and its place", inLists);
    const attributes = [...main.matchAll(/\s(?:aria-label|placeholder|title|alt)="([^"]+)"/g)].map((m) => decode(m[1]));
    const fromToday = [t("no", "home.search_aria"), V2.radiusAria, V2.categoriesLabel, KJOPER_TEKST.K2] as string[];
    same(attributes.filter((a) => !fromToday.includes(a)), [], "f6c: so are the labels for screen readers");
    const everything = [...textsOf(main), ...attributes, ...Object.values(T as Record<string, string>)];
    same(everything.filter(hasTradeWords), [], "f6d: no trade words");
    ok(!/undefined|null|NaN|\{\w+\}/.test(textsOf(main).join("\n")), "f6e: nothing is left unfilled");
    const handed = Object.values(T as Record<string, string>).filter((s) => !known.includes(s.replace(/\s+/g, " ").trim()) && !/^Rett fra Bonden dekker bare|i produktlista/.test(s));
    same(handed, [], "f6f: the texts handed to the script come from the same places");

    // ── f10: the cards on the map ──
    {
      const { KART_TEKST, PROFIL_TEKST } = require("./rfb-undersider-tekster") as typeof import("./rfb-undersider-tekster");
      ok(!/kl-|v3-utforsk|kortet/.test(html), "f10a: off: nothing of the cards on the page");
      setEnv("RFB_KARTKORT_ENABLED", "1");
      const with3 = (await get("/")).body;
      setEnv("RFB_KARTKORT_ENABLED", null);
      const button = /<button type="button" class="kl-knapp" id="v3-utforsk" hidden>[^<]*<\/button>\s*/;
      const styles = /\n  \.kl-lag \{ --papir[\s\S]*?(?=<\/style>)/;
      const words = JSON.parse(/<script type="application\/json" id="v3-tekst">([\s\S]*?)<\/script>/.exec(with3)![1]).kortet;
      const plain = (s: string) => nonces(s).replace(/<script type="application\/json" id="v3-tekst">[\s\S]*?<\/script>/, "").replace(/\s+/g, " ");
      ok(button.test(with3) && styles.test(with3) && plain(with3.replace(button, "").replace(styles, "")) === plain(html), "f10b: on: the button and the styles are all that is added to the page a visitor or a machine reads");
      same(words.adresse, "/api/kart/rfb/kort/", "f10c: the script is told where a card's goods are");
      const { kategorier, ...rest } = words.tekst;
      same(rest, { ...KART_TEKST, verifisert: I_DRIFT.verifisertAvEier, sok: t("no", "home.search_btn") }, "f10d: and handed the listed words and today's words");
      const kinds = new Set(marketplaceRegistry.getActiveAgents().flatMap((a: any) => a.categories ?? []));
      ok(JSON.stringify(Object.values(kategorier).sort()) === JSON.stringify(goods.map((g) => g.label).sort()) && Object.keys(kategorier).some((k) => kinds.has(k)), "f10g: the kinds of goods on the map are the ten the page lists, under the names the lights carry", kategorier);
      same([...textsOf(button.exec(with3)![0]), ...Object.values(KART_TEKST)].filter(hasTradeWords), [], "f10e: no trade words");
      const [folder, head] = [path.join(built, "bakke"), Buffer.from('{"v":1,"tiles":{}}')];
      const length = Buffer.alloc(4);
      length.writeUInt32LE(head.length);
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "terreng.pak"), Buffer.concat([length, head]));
      fs.writeFileSync(path.join(folder, "terreng.json"), JSON.stringify({ bytes: 4 + head.length, sha256: "ab12cd34" }));
      ground.__setGroundDirForTesting(folder);
      setEnv("RFB_KARTKORT_ENABLED", "1");
      const near = (await get("/")).body;
      setEnv("RFB_KARTKORT_ENABLED", null);
      const without = (await get("/")).body;
      ground.__setGroundDirForTesting(path.join(built, "uten-bakke"));
      const credit = ` ${PROFIL_TEKST.bakken}.`;
      ok(near.includes(credit) && plain(near.replace(credit, "")) === plain(with3) && near.includes('"bakke":"/kart3d/bakke/ab12cd34/"') && !with3.includes('"bakke"') && nonces(without) === nonces(html),
        "f10h: with the ground close to the farms: who made it stands with the map's other sources, and only while the cards are on");
      const used = [...styles.exec(with3)![0].matchAll(/\.(kl-[a-z-]+)/g)].map((m) => m[1]);
      const code = ["kartlag.js", "utforsk.js"].map((f) => fs.readFileSync(path.join(__dirname, "../kart3d", f), "utf8")).join("\n") + with3.replace(styles, "");
      same([...new Set(used)].filter((c) => !new RegExp(`${c}(?![a-z-])`).test(code)), [], "f10f: every style is for something the script or the page makes");
      const css = styles.exec(with3)![0];
      ok(/#finn, \[data-kart\] \{ touch-action: manipulation;/.test(css) && /\.kl-utforsk > \.kl-flate \{ inset: 0; touch-action: none; \}/.test(css) && /\.kl-utforsk > \* \{[^}]*touch-action: pinch-zoom/.test(css) && (css.match(/touch-action: auto/g) ?? []).length === 1,
        "f10i: a finger on the map, or on a button over it, does not move the page behind");
      // What lies round the card has a say too: with «none» on the whole, two fingers on the card would do nothing.
      ok(/\.kl-utforsk \{[^}]*touch-action: pinch-zoom/.test(css) && !/touch-action: pan-[xy];/.test(css) && /\.kl-storre, \.kl-storre > \*, \.kl-uten-kart \{ touch-action: auto !important;/.test(css) && code.includes('"kl-storre"'),
        "f10k: two fingers on the card, or on a button, make it larger, and then the fingers move the window");
      ok((css.match(/--mest:/g) ?? []).length === 3 && !/\.kl-kort \{[^}]*max-height: (?!var\(--mest\))/.test(css) && /min-height: min\(var\(--kh, 0px\), var\(--mest\)\)/.test(css) && code.includes('setProperty("--kh"'),
        "f10l: the card stands still, and is never taller than there is room for");
      ok(/\.kl-kort \{ position: fixed;[^}]*bottom: var\(--ky, 20%\)/.test(css) && !/\.kl-kort \{[^}]*top: var\(/.test(css) && /\.kl-uten-kart \{[^}]*top: 88px; bottom: auto;/.test(css), "f10m: it stands on its foot on a computer too: a longer text does not move the buttons");
      ok(/\.kl-bla button \{[^}]*flex: 1;[^}]*min-height: 50px/.test(css), "f10j: «Forrige» and «Neste» are buttons a thumb can hit");
    }

    // ── f8: markup in a name ──
    const evil = await (async () => {
      for (let i = 0; i < 40; i++) {
        const d = await at(NOON + i * DAY);
        if (d!.hits.some((h) => h.name.includes("onclick"))) return d;
      }
      return null;
    })();
    const v3 = require("./rfb-forside-v3") as typeof import("./rfb-forside-v3");
    const drawn = v3.renderRfbForsideV3({
      heroTitleHtml: "x", heroSub: "x", searchAction: "/sok", searchAria: "x", searchButton: "x", producers: 1, places: 1, ai: null, slikTellerViHref: "/a", slikRangererViHref: "/b",
      conversation: evil && { ...evil, goods: `ost</script><img src=x>` }, samtalerHref: "/c", chatgptUrl: "https://a.example/", claudeUrl: "https://b.example/", goods: [],
      featured: [{ name: `<i>"x"</i>`, href: `/produsent/x"y`, city: "<u>", categoryLabel: "&" } as any], verifiedHref: "/d", selgerHref: "/e", faqHtml: "",
    });
    ok(!!evil && !/<b onclick|<img src=x|<i>"x"|<u>|x"y/.test(drawn) && drawn.includes("&lt;b onclick=&quot;x&quot;&gt;"), "f8a: a name with markup is shown as text");
    ok((drawn.match(/<\/script>/g) ?? []).length === (drawn.match(/<script/g) ?? []).length, "f8b: nothing ends the page's data early");

    // ── f9: the files ──
    const asked = [...html.matchAll(/\/kart3d\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]);
    same([...new Set(asked)].sort(), Object.values(entries).filter((f) => !f.startsWith("tre-")).sort(), "f9a: the page asks for its script, four pictures and the typeface, and for no file that is not there");
    ok(!/<(?:script|img|source|link rel="(?:stylesheet|preload)")[^>]*(?:src|srcset|href)="https?:/.test(main) && !/url\((?!\/kart3d\/|"data:image\/svg)/.test(css.slice(css.indexOf("Familjen"))), "f9b: nothing on the page comes from another site");
    ok(data.adresser.kart === true && (await get(data.adresser.punkter)).status === 200 && (await get(`${data.adresser.sok}?q=honning`)).status === 200, "f9c: the map's addresses answer", data.adresser);
    same(data.samtale && data.samtale.ids.length, 2, "f9d: the map knows the two producers of the conversation");

    // ── f7: not packed ──
    fs.mkdirSync(path.join(built, "tom"));
    // ── f1 again: an error in the new page ──
    const prepare = db.prepare, prevError = console.error, told: string[] = [];
    setEnv("RFB_FORSIDE_V3_ENABLED", "0");
    const asBefore = nonces((await get("/")).body);
    setEnv("RFB_FORSIDE_V3_ENABLED", "1");
    await samtale.conversationOfTheDay();
    try {
      console.error = (...a: unknown[]) => { told.push(String(a[0])); };
      (db as any).prepare = function (sql: string) { if (/COUNT\(\*\) AS n FROM agents WHERE id IN/.test(sql)) throw new Error("the disk is gone"); return prepare.call(this, sql); };
      const instead = await get("/");
      ok(instead.status === 200 && nonces(instead.body) === asBefore && told.some((m) => m.startsWith("[forside]")),
        "f1h: when the new page fails, the front page before it is shown, and the log says so", { status: instead.status, told });
    } finally { (db as any).prepare = prepare; console.error = prevError; }
    ok(/id="v3-form"/.test((await get("/")).body), "f1i: and the new page is back when the error is gone");

    files.__setKart3dDirForTesting(path.join(built, "tom"));
    const bare = (await get("/")).body;
    ok(!/\/kart3d\/|<img|<picture/.test(mainOf(bare)) && !/<script type="module"/.test(bare), "f7a: not packed: no picture and no script is asked for");
    same(textsOf(mainOf(bare)), textsOf(mainOf((await get("/")).body)), "f7b: twice the same");
    same(textsOf(mainOf(bare)), textsOf(main), "f7c: and every text is there");

    // ── f4 again: nobody to show ──
    db.prepare("UPDATE agents SET catalog_hidden = 1").run();
    (marketplaceRegistry as any).invalidateCache?.();
    samtale.__resetConversationForTesting();
    const empty = await get("/");
    const quiet = section(empty.body, "samtale");
    ok(empty.status === 200 && quiet.includes(KJOPER_TEKST.K6) && !/v3-boble["\s]/.test(quiet) && quiet.includes('href="/samtaler"'), "f4j: nobody fits: the heading and the links, no invented conversation", textsOf(quiet));
  } catch (e) {
    ok(false, "the front page tests threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    (conversationService as any).startConversation = origStart;
    geocoding.__setGeocodingFetchForTesting(null as any);
    geocoding.__clearGeocodeCacheForTesting();
    files.__setKart3dDirForTesting(null);
    ground.__setGroundDirForTesting(null);
    samtale.__resetConversationForTesting();
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    __setDbForTesting(prevDb as any);
    fs.rmSync(built, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbForsideV3Tests({ log: process.argv.includes("--log") }).then((r) => {
    for (const f of r.failures) console.log(f);
    console.log(`rfb-forside-v3: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
