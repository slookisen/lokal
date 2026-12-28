/**
 * rfb-sider-v2.test.ts — A2A dev-request
 * 2026-12-24-rfb-nye-undersider-kart-og-profiler, S5: the pages one reads, the
 * forms, «Langs veien», the market networks, the conversations, /selger, and
 * the pages for what is not there, in the look of the new pages.
 *
 *   s1  switch off: every page as before; /en and /sv the same with it on.
 *   s2  switch on: title, description, addresses, robots and structured data are the same.
 *   s3  every sentence, link and field of the page is still in the HTML, once, without script.
 *   s4  the list of a page's parts leads to them.
 *   s5  what is not there: says so, has the search, and suggests the same producers; a pause keeps its own words.
 *   s6  «Langs veien»: the stops in the order one passes them, and no distance for those known by town only.
 *   s7  the conversations: the same questions, answers and links; personal details stay out; each look has its own copy.
 *   s8  /selger: the file itself, with the land behind it. Only a farm on the map is told to the script.
 *   s9  no code in the tags; what others have written is text, never markup.
 *
 * Exported runRfbSiderV2Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sider-v2.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { afresh, glued } from "./rfb-lister-v2.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const ENV_KEYS = [
  "RFB_FORSIDE_V2_ENABLED", "RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_KARTKORT_ENABLED", "RFB_PROFIL_V2_ENABLED", "RFB_LISTER_V2_ENABLED", "RFB_SIDER_V2_ENABLED",
  "RFB_AI_SJEKK_ENABLED", "RFB_PROFILE_REQUESTS_ENABLED", "OWNER_PAUSE_ENABLED", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "EMAIL_REVEAL_GUARD_RFB",
  "ADMIN_KEY", "RFB_FORHANDSVISNING_KEY", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH", "ROUTING_FALLBACK", "ROUTING_PROVIDER", "MAPBOX_ACCESS_TOKEN",
];
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
interface Answer { status: number; html: string }

const LETTERS: Record<string, string> = { middot: "·", rarr: "→", larr: "←", harr: "↔", lt: "<", gt: ">", quot: '"', nbsp: " ", oslash: "ø", Oslash: "Ø", aring: "å", Aring: "Å", aelig: "æ", AElig: "Æ", eacute: "é", laquo: "«", raquo: "»", mdash: "—", ndash: "–", hellip: "…", copy: "©", amp: "&" };
const letters = (s: string): string => s.replace(/&#(x?)([\da-f]+);/gi, (_, x, n) => String.fromCodePoint(parseInt(n, x ? 16 : 10))).replace(/&(\w+);/g, (m, k) => LETTERS[k] ?? m);
/** A text without the small pictures, one space between words. */
const read = (s: string): string => letters(s).replace(/(?![©®™↔])[\p{Extended_Pictographic}\uFE0F✓]/gu, "").replace(/\s+/g, " ").trim();
/** What is between the menu and the foot of the page. */
const middle = (h: string): string => h.replace(/<head[\s\S]*?<\/head>|<nav class="nav"[\s\S]*?<\/nav>|<div class="topbar">[\s\S]*?<\/div>\s*<\/div>|<footer[\s\S]*<\/footer>|<div class="ft">[\s\S]*$|<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/g, " ");
const words = (h: string): string => read(middle(h).replace(/<[^>]+>/g, " "));
const sentences = (h: string): string[] => middle(h).split(/<[^>]+>/).map(read).filter((s) => s && s !== "/" && s !== "›");
const links = (h: string): string[] => [...middle(h).matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => letters(m[1]));
const fields = (h: string): string[] => [...middle(h).matchAll(/<(input|select|textarea)\b[^>]*>/g)].map((m) => m[1] + ["name", "type", "value", "required", "maxlength"].map((k) => new RegExp(`\\b${k}(?:="([^"]*)")?`).exec(m[0])?.slice(0, 2).join("=") ?? "").join("|")).sort();
/** The parts of the page machines read: title, description, addresses, robots and the structured data. */
const forMachines = (h: string): string[] => h.match(/<title>[\s\S]*?<\/title>|<meta [^>]*>|<link rel="(?:canonical|alternate)"[^>]*>|<script type="application\/ld\+json">[\s\S]*?<\/script>/g) ?? [];

export async function runRfbSiderV2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const look = (on: boolean) => setEnv("RFB_SIDER_V2_ENABLED", on ? "1" : null);
  const prevDb = __peekDbForTesting();
  const [prevLog, prevError] = [console.log, console.error];
  const db = new Database(":memory:");
  const kart = require("../services/rfb-kart") as typeof import("../services/rfb-kart");
  const geocoding = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const corridor = require("../services/route-corridor-service") as typeof import("../services/route-corridor-service");
  const enforce = require("../owner-features/enforce") as typeof import("../owner-features/enforce");
  const { SIDE_TEKST } = require("./rfb-undersider-tekster") as typeof import("./rfb-undersider-tekster");
  let server: http.Server | null = null;
  try {
    for (const k of ENV_KEYS) setEnv(k, null);
    env.DENTAL_DB_PATH = prevEnv.DENTAL_DB_PATH ?? ":memory:";
    env.EXPERIENCES_DB_PATH = prevEnv.EXPERIENCES_DB_PATH ?? ":memory:";
    env.RFB_FORSIDE_V2_ENABLED = "1"; // as in production
    env.ROUTING_FALLBACK = "straight_line";
    env.RFB_PROFILE_REQUESTS_ENABLED = "1";
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    kart.__resetMapPointsForTesting();
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    geocoding.__clearGeocodeCacheForTesting();
    corridor.__clearRouteCacheForTesting();
    geocoding.__setGeocodingFetchForTesting((async () => new Response('{"navn":[],"kommuner":[],"adresser":[]}', { status: 200, headers: { "content-type": "application/json" } })) as any);

    // ── The producers ──
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const { conversationService } = require("../services/conversation-service") as typeof import("../services/conversation-service");
    const ids: Record<string, string> = {};
    const mk = (name: string, city: string, at: [number, number] | null, categories: string[], precision = "address"): string => {
      const a = (marketplaceRegistry as any).register({
        name, description: `${name} selger mat fra egen gård.`, provider: name, contactEmail: "x@example.invalid", url: "https://x.example.invalid", role: "producer",
        location: { lat: at?.[0] ?? 60, lng: at?.[1] ?? 10, city }, categories, tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      db.prepare("UPDATE agents SET trust_score = 0.6, geo_precision = ? WHERE id = ?").run(precision, a.id);
      if (!at) db.prepare("UPDATE agents SET lat = NULL, lng = NULL WHERE id = ?").run(a.id);
      knowledgeService.upsertKnowledge(a.id, { email: "post@garden.example", phone: "99 88 77 66", address: "Hemmeligvegen 7" } as any);
      return (ids[name] = a.id);
    };
    mk("Mjøsa Gårdsutsalg", "Ringsaker", [60.6, 10.9], ["vegetables", "eggs"]);
    mk("Gudbrandsdal Gårdsost", "Ringebu", [61.53, 10.15], ["dairy"]);
    mk("Bygda Bær", "Lillehammer", [61.11, 10.47], ["berries"], "kommune");
    mk('Ost & <b>Venner</b> "AS"', "Hamar", [60.8, 11.07], ["dairy"]);
    mk("Uten Lys", "Hamar", null, ["honey"]);
    mk("På Pause", "Hamar", [60.79, 11.05], ["meat"]);
    db.prepare("INSERT INTO owner_profile_pause (agent_id, paused_at, pause_until) VALUES (?, '2026-10-26T00:00:00Z', NULL)").run(ids["På Pause"]);
    const network = mk("Mjøsmat", "Hamar", [60.79, 11.06], []);
    db.prepare("UPDATE agents SET umbrella_type = 'rfb_network', umbrella_member_count = 2 WHERE id = ?").run(network);
    for (const name of ["Mjøsa Gårdsutsalg", "Uten Lys"]) db.prepare("INSERT INTO agent_affiliations (producer_id, umbrella_id, status, source, labels, created_at) VALUES (?, ?, 'active', 'admin', '[]', datetime('now'))").run(ids[name], network);
    (marketplaceRegistry as any).invalidateCache?.();

    // ── The conversations ──
    const talks = [["egg i ringsaker", "Mjøsa Gårdsutsalg", "a2a"], ["egg i ringsaker", "Gudbrandsdal Gårdsost", "a2a"], ['ost </script><b>x</b> ring 48 22 11 00 eller kari.nordmann@example.org', 'Ost & <b>Venner</b> "AS"', "mcp"], ["honning", "Uten Lys", "web"]]
      .map(([queryText, name, source]) => (conversationService as any).startConversation({ sellerAgentId: ids[name], queryText, source, clientIdentity: source === "mcp" ? "Claude-User/1.0" : undefined }));

    const { runNyeForsiderPreview } = require("../services/rfb-nye-forsider-flags") as typeof import("../services/rfb-nye-forsider-flags");
    const { HTML_CACHE_APP_KEY, STRIP_READER_APP_KEY, createHtmlCache } = require("../services/samtaler-strip") as typeof import("../services/samtaler-strip");
    const app = express();
    app.set(HTML_CACHE_APP_KEY, createHtmlCache(60_000)); // its own: nothing of an earlier test
    app.set(STRIP_READER_APP_KEY, { read: async () => ({ ok: true, ageMs: 0, offThread: false, value: [{ sourceKey: "google", sourceLabel: "Google", visitCount: 7, topProducers: [{ name: "Mjøsa Gårdsutsalg" }], otherProducerCount: 2 }] }) });
    app.use((req, _res, next) => { if (req.headers["x-forhandsvisning"]) runNyeForsiderPreview(() => next()); else next(); });
    app.use((req: any, _res, next) => {
      const lang = /^\/(en|sv)(?=\/)/.exec(req.url);
      req.lang = lang?.[1] ?? "no";
      if (lang) req.url = req.url.slice(3);
      next();
    });
    app.get(["/selger", "/selger.html"], (require("./rfb-ai-sjekk") as typeof import("./rfb-ai-sjekk")).serveSelgerWithFlags);
    app.use(express.static(path.join(__dirname, "..", "public"), { extensions: ["html"], redirect: false }));
    app.use((require("./rfb-kart") as typeof import("./rfb-kart")).default as any);
    app.use((require("./profile-requests") as typeof import("./profile-requests")).createProfileRequestsRouter("rfb", (require("./seo") as typeof import("./seo")).rfbProfileRequestPage) as any);
    app.use((require("./conversation-ui") as typeof import("./conversation-ui")).default as any);
    app.use((require("./seo") as typeof import("./seo")).default as any);
    app.use((require("./seo") as typeof import("./seo")).siteNotFound);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (p: string, more: Record<string, string> = {}) => new Promise<Answer>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: p, agent: false, headers: { "User-Agent": CHROME, Host: "rettfrabonden.com", ...more } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, html: String(Buffer.concat(chunks)) }));
      }).on("error", reject);
    });

    const READ = ["/om", "/teknologi", "/personvern", "/kjopsvilkar", "/hvordan-det-fungerer"];
    const FORMS = ["/kontakt", "/tips-oss", "/lag-profilen"];
    const WAY = ["/reise", "/reise?from=Oslo&to=Trondheim&detour=60", "/reise?from=Oslo&to=Xyqzwv"];
    const NETS = ["/markedsnettverk", "/produsent/mjosmat"];
    const GONE = ["/xyqzwvby", "/produsent/mjosa-gard", "/kategori/xyqzwv"];
    const PAGES = [...READ, ...FORMS, ...WAY, ...NETS, ...GONE];
    const TALKS = ["/samtaler", "/samtaler?kilde=mcp", "/samtaler?kilde=api", ...talks.map((c: any) => `/samtale/${c.id}`), "/samtale/finnes-ikke"];
    const all = async (paths: string[], lang = ""): Promise<Record<string, Answer>> => Object.fromEntries(await Promise.all(paths.map(async (p) => [p, await get(lang + p)])));
    const ALL = [...PAGES, ...TALKS, "/selger"];
    const off = await all(ALL);
    const TRANSLATED = PAGES.filter((p) => !["/tips-oss", "/lag-profilen"].includes(p)); // those two are Norwegian only
    const other = [await all(TRANSLATED, "/en"), await all(TRANSLATED, "/sv")];
    const enTip = await get("/en/tips-oss"); // the one of the two that has English words
    look(true);
    const on = await all(ALL);
    const otherOn = [await all(TRANSLATED, "/en"), await all(TRANSLATED, "/sv")];

    // ── s1 ──
    ok(ALL.every((p) => on[p].status === off[p].status) && [...READ, ...FORMS, ...WAY, ...NETS, "/samtaler", "/selger"].every((p) => off[p].status === 200) && [...GONE, "/samtale/finnes-ikke"].every((p) => off[p].status === 404), "s1a: every page answers as before", ALL.map((p) => [p, off[p].status, on[p].status]));
    ok(ALL.every((p) => !/id="v3"|kart3d|sd2-|sm2-|sg2/.test(off[p].html)), "s1b: off: nothing of the new look", ALL.filter((p) => /id="v3"|kart3d|sd2-|sm2-|sg2/.test(off[p].html)));
    ok(ALL.every((p) => (on[p].html.match(/id="v3"/g) ?? []).length === 1), "s1c: on: the new look on every one of them", ALL.filter((p) => !on[p].html.includes('id="v3"')));
    ok([0, 1].every((l) => TRANSLATED.every((p) => other[l][p].html === otherOn[l][p].html)), "s1d: English and Swedish are the same with the switch on", TRANSLATED.filter((p) => [0, 1].some((l) => other[l][p].html !== otherOn[l][p].html)));

    ok(enTip.status === 200 && (await get("/en/tips-oss")).html === enTip.html, "s1e: and so is the English form for a tip");

    // ── s2 ──
    const head = (h: string): string => JSON.stringify(forMachines(h));
    ok([...PAGES, "/selger"].every((p) => head(on[p].html) === head(off[p].html) && forMachines(on[p].html).length > 6), "s2a: title, description, addresses, robots and structured data are the same", [...PAGES, "/selger"].filter((p) => head(on[p].html) !== head(off[p].html)));
    const lostHead = TALKS.flatMap((p) => forMachines(off[p].html).filter((l) => !forMachines(on[p].html).includes(l)).map((l) => [p, l]));
    ok(lostHead.length === 0, "s2b: the conversations keep every line of theirs", lostHead);
    ok(on["/samtaler"].html.includes('<link rel="canonical" href="https://rettfrabonden.com/samtaler">') || /<link rel="canonical" href="[^"]*\/samtaler">/.test(on["/samtaler?kilde=mcp"].html), "s2c: a choice of source is still the one page to a search engine");
    ok(TALKS.filter((p) => p.startsWith("/samtale/")).every((p) => (on[p].html.match(/<meta name="robots"[^>]*>/g) ?? []).join() === '<meta name="robots" content="noindex">' && !/rel="canonical"/.test(on[p].html)), "s2d: one conversation stays out of the search engines, and names no address for them");

    // ── s3 ──
    const tight = (s: string): string => s.replace(/ /g, "");
    const gone = PAGES.flatMap((p) => { const now = tight(words(on[p].html)); return sentences(off[p].html).filter((s) => !now.includes(tight(s))).map((s) => [p, s]); })
      .filter(([p, s]) => !(GONE.includes(p) && /selger mat fra egen gård|^Se profil|^(?:Meieri|Egg|Grønnsaker|Grønnsaker, Egg)$/.test(s)) && !(p.startsWith("/reise") && s === "Grønnsaker, Egg"));
    ok(gone.length === 0, "s3a: every sentence of the page is still there, in the HTML", gone.slice(0, 8));
    const double = [...READ, ...FORMS].flatMap((p) => sentences(off[p].html).filter((s) => s.length > 60 && tight(words(on[p].html)).split(tight(s)).length > tight(words(off[p].html)).split(tight(s)).length).map((s) => [p, s]));
    ok(double.length === 0, "s3b: and none is there twice", double.slice(0, 5));
    const lostLinks = PAGES.flatMap((p) => links(off[p].html).filter((l) => !links(on[p].html).includes(l)).map((l) => [p, l]));
    ok(lostLinks.length === 0, "s3c: every link too", lostLinks.slice(0, 8));
    ok([...READ, ...FORMS].every((p) => JSON.stringify(fields(on[p].html)) === JSON.stringify(fields(off[p].html))) && FORMS.every((p) => fields(on[p].html).length > 2), "s3d: the forms have the same fields", FORMS.map((p) => [fields(off[p].html), fields(on[p].html)]));
    const names = (h: string): string => [...middle(h).matchAll(/<(?:input|select|textarea)\b[^>]*\bname="([^"]+)"/g)].map((m) => m[1]).sort().join();
    ok(WAY.every((p) => names(on[p].html) === names(off[p].html)) && names(on["/reise"].html) === "detour,drink,from,to", "s3j: the way between two places asks for the same things by the same names", WAY.map((p) => [names(off[p].html), names(on[p].html)]));
    const unseen = (h: string): number => (middle(h).match(/style="[^"]*(?:display:\s*none|position:\s*absolute;\s*left:\s*-)/g) ?? []).length;
    ok(FORMS.every((p) => unseen(on[p].html) === unseen(off[p].html)) && FORMS.some((p) => unseen(off[p].html) > 0), "s3k: a field no human is to fill in is still not seen", FORMS.map((p) => [p, unseen(off[p].html), unseen(on[p].html)]));
    ok(!/&amp;(?:amp|quot|lt|gt|#)/.test(middle((await get("/reise?from=A%26B&to=Xyqzwv")).html)), "s3l: what was asked for is written once, not as codes");
    const rename = db.prepare("UPDATE agents SET name = ? WHERE id = ?");
    rename.run("Mat & <b>Drikke</b>", network);
    const net = await afresh(db, async () => middle((await get("/markedsnettverk")).html) + middle((await get("/produsent/mat-b-drikke-b")).html));
    rename.run("Mjøsmat", network);
    ok(!/&amp;(?:amp|quot|lt|gt|#)/.test(net) && net.includes("Mat &amp; &lt;b&gt;Drikke"), "s3o: nor the name of a network", net.match(/&amp;.{0,40}/g));
    // A2A dev-request 2026-12-28-synlighet-i-google-trygge-rettelser: what a search engine reads of a network.
    const heading = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(on["/produsent/mjosmat"].html)?.[1] ?? "";
    ok(heading === "Mjøsmat" && /<p class="nv2-slag">[^<]+<\/p><h1/.test(on["/produsent/mjosmat"].html), "s3q: a network's heading is its name, with the kind of network over it", heading);
    const long = `Mjøsmat er et nettverk for gårder ved Mjøsa. ${"Her står det mye mer om hvem som er med og hvor de holder til. ".repeat(12)}`;
    (knowledgeService as any).upsertKnowledge(network, { about: long });
    const said1 = await afresh(db, async () => /<meta name="description" content="([^"]*)"/.exec((await get("/produsent/mjosmat")).html)?.[1] ?? "");
    (knowledgeService as any).upsertKnowledge(network, { about: "" });
    ok(said1.length > 60 && said1.length <= 200 && said1.startsWith("Mjøsmat er et nettverk") && said1.endsWith("."), "s3r: a network's long text is a page description of whole sentences", said1);
    ok(/@media \(min-width: 900px\) \{ \.sd2-skjema \.sd2-knapper \{ position: absolute;[^}]*\} \.sd2-skjema \.sd2-knapper > button \{ position: sticky;/.test(on["/kontakt"].html), "s3m: a form taller than the window does not take the button that stops the motion out of sight");
    const kontakt = on["/kontakt"].html;
    ok(kontakt.indexOf("form.reportValidity();\n      return;") > 0 && kontakt.indexOf("form.reportValidity();") < kontakt.indexOf("fetch('/api/contact'") && kontakt.includes("form.scrollIntoView({ block: 'center' })"), "s3n: an empty field is pointed out before anything is sent, and the answer is where one sees it");
    ok(/@media \(max-width: 560px\) \{\s*\.sd2-brod \.pv-table, \.pv-table thead, \.pv-table tbody, \.sd2-brod \.pv-table td \{ display: block; \}/.test(on["/personvern"].html), "s3p: on a phone the cells of the privacy page's tables stand under each other, so the page is no wider than the screen");
    const { plain: bare, withoutPictures } = require("./rfb-sider-v2") as typeof import("./rfb-sider-v2");
    const said: Array<[string, string, string]> = [
      ["<p>&#128172; Hei &#8594; du</p>", "<p>Hei &#8594; du</p>", "<p>Hei &#8594; du</p>"],
      ["<b>&#10003; Ja</b> &#x1F9C0; og &#65; &#8212;", "<b>&#10003; Ja</b> og &#65; &#8212;", "<b>&#10003; Ja</b> og &#65; &#8212;"],
      ["<b>✓ Verifisert</b> © ™", "<b>✓ Verifisert</b> © ™", "<b>✓ Verifisert</b> © ™"],
      ["<a>Åpne ↗</a> ➡ ▶", "<a>Åpne ↗</a> ➡ ▶", "<a>Åpne ↗</a> ➡ ▶"],
      ["<i>\u{1F468}\u200D\u{1F33E} Bonde</i>", "<i>Bonde</i>", "<i>Bonde</i>"],
      ["Ost \u{1F9C0}, brød \u{1F35E} og ℹ️ mer", "Ost \u{1F9C0}, brød \u{1F35E} og ℹ️ mer", "Ost, brød og mer"],
      ["&amp;#128172; 5 ↔ 6", "&amp;#128172; 5 ↔ 6", "&amp;#128172; 5 ↔ 6"],
    ];
    const wrong = said.filter(([h, a, b]) => bare(h) !== a || withoutPictures(h) !== b).map(([h]) => [h, bare(h), withoutPictures(h)]);
    ok(wrong.length === 0, "s3n: small pictures go, before a word or anywhere; signs, arrows and codes stay as they are written", wrong);
    ok(FORMS.every((p) => { const f = /<form [^>]*(?:id="[^"]*form[^"]*"|action="[^"]*")[^>]*>/i; return (f.exec(middle(on[p].html)) ?? [""])[0].replace(/ style="[^"]*"/, "") === (f.exec(middle(off[p].html)) ?? [""])[0].replace(/ style="[^"]*"/, ""); }), "s3e: and are sent to the same place");
    ok(ALL.every((p) => (on[p].html.match(/<h1[\s>]/g) ?? []).length === (p === "/selger" ? 2 : 1)), "s3f: one heading over the page (/selger has the owner's own too)", ALL.map((p) => [p, (on[p].html.match(/<h1[\s>]/g) ?? []).length]));
    ok(PAGES.every((p) => !/<(?:section|article|p|li|div) [^>]*\shidden[ >=]/.test(middle(on[p].html))), "s3g: nothing is hidden from a visitor without script", PAGES.filter((p) => /<(?:section|article|p|li|div) [^>]*\shidden[ >=]/.test(middle(on[p].html))));
    ok([...PAGES, "/selger"].every((p) => glued(on[p].html).length === 0), "s3h: no two words run together for whoever reads only the text", [...PAGES, "/selger"].flatMap((p) => glued(on[p].html).slice(0, 3).map((g) => [p, g])));
    ok(["/reise", "/samtaler"].every((p) => /\.li2-ord \{ position: relative; z-index: 1; \} \.li2-kart > button \{ z-index: 2; \}/.test(on[p].html)), "s3i: on a phone the form and the choices lie over the map, or no finger reaches them");

    // ── s4 ──
    const list = (h: string): string[] => [...(/<(?:nav|details)[^>]*class="sd2-innhold"[\s\S]*?<\/(?:nav|details)>/.exec(h)?.[0] ?? "").matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
    ok(READ.filter((p) => list(on[p].html).length > 2).length >= 3 && on["/personvern"].html.includes(SIDE_TEKST.innhold), "s4a: the long pages have a list of their parts", READ.map((p) => [p, list(on[p].html).length]));
    ok(READ.every((p) => list(on[p].html).every((id) => on[p].html.split(` id="${id}"`).length === 2)), "s4b: each leads to one part that is there");
    ok(ALL.every((p) => { const all = [...on[p].html.replace(/<script[\s\S]*?<\/script>/g, "").matchAll(/ id="([^"]+)"/g)].map((m) => m[1]); return new Set(all).size === all.length; }), "s4c: no name of a part is used twice", ALL.filter((p) => { const all = [...on[p].html.replace(/<script[\s\S]*?<\/script>/g, "").matchAll(/ id="([^"]+)"/g)].map((m) => m[1]); return new Set(all).size !== all.length; }));

    // ── s5 ──
    ok(GONE.every((p) => words(on[p].html).includes(SIDE_TEKST.tomt) && /<form [^>]*action="\/sok"/.test(on[p].html)), "s5a: what is not there says so, and has the search");
    const nothing = ["/mat/ost/voss", "/gammel/side.html", "/apinne/skogen", "/finnes/ikke/heller", "/en/finnes/ikke", '/x/"><img src=x onerror=1>/<b>y'];
    const reader = { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
    const lost = await Promise.all(nothing.map((p) => get(encodeURI(p), reader)));
    const raw = await get('/x/"><img/src=x>/y', reader);
    ok(lost.every((a) => a.status === 404 && /^\s*<!doctype html>/i.test(a.html) && a.html.includes('<meta name="robots" content="noindex, follow">')), "s5g: an address that is nothing gets the site's own page, still with 404", lost.map((a) => a.status));
    ok([...lost, raw].every((a) => !/<img[ /]src=x|<b>y/i.test(a.html)), "s5h: nothing of the address becomes markup");
    ok(lost[0].html.includes('/mat/ost/voss">') && lost[4].html.includes("Page not found") && lost[4].html.includes('lang="en"'), "s5i: its own address, and the reader's language");
    const programs = await Promise.all([get("/mat/ost/voss", { Accept: "application/json" }), get("/mat/ost/voss"), get("/api/finnes/ikke", reader), get("/admin/finnes/ikke", reader), get("/.well-known/finnes-ikke", reader), get("/x/y.php", reader)]);
    ok(programs.every((a) => a.status === 404 && a.html === "not found"), "s5j: programs get the short answer they always had", programs.map((a) => a.html.slice(0, 40)));
    ok(links(on["/produsent/mjosa-gard"].html).includes("/produsent/mjosa-gardsutsalg") && words(on["/produsent/mjosa-gard"].html).includes("Mjøsa Gårdsutsalg"), "s5b: and suggests who it may have been", links(on["/produsent/mjosa-gard"].html));
    setEnv("OWNER_PAUSE_ENABLED", "1");
    (marketplaceRegistry as any).invalidateCache?.();
    kart.__resetMapPointsForTesting();
    const paused = await get("/produsent/pa-pause");
    look(false);
    const pausedOff = await get("/produsent/pa-pause");
    look(true);
    ok(paused.status === pausedOff.status && /id="v3"/.test(paused.html) && !words(paused.html).includes(SIDE_TEKST.tomt) && sentences(pausedOff.html).every((s) => tight(words(paused.html)).includes(tight(s))) && !paused.html.includes(ids["På Pause"]) && !/Hemmeligvegen|garden\.example|99 88 77/.test(paused.html), "s5c: a producer on pause keeps the words the page has for it, and nothing more is told", [paused.status, sentences(pausedOff.html)]);
    setEnv("OWNER_PAUSE_ENABLED", null);
    (marketplaceRegistry as any).invalidateCache?.();
    kart.__resetMapPointsForTesting();

    // ── s6 ──
    const way = on["/reise?from=Oslo&to=Trondheim&detour=60"].html;
    const stops = way.match(/<li class="li2-rad"[\s\S]*?<\/li>/g) ?? [];
    ok(stops.length === 2 && stops[0].includes("Mjøsa Gårdsutsalg") && stops[1].includes("Gudbrandsdal Gårdsost"), "s6a: the stops, in the order one passes them", stops.map((s) => read(s.replace(/<[^>]+>/g, " "))));
    ok(stops.every((s) => /etter \d+ km/.test(read(s.replace(/<[^>]+>/g, " ")))), "s6b: each with how far it is");
    const places = /<section class="reise-approx[\s\S]*?<\/section>/.exec(way)?.[0] ?? way.slice(way.lastIndexOf("</ol>"));
    ok(/<details><summary><h3>Lillehammer<\/h3><small>1<\/small><\/summary>/.test(places) && /href="[^"]*\/produsent\/bygda-baer"/.test(places) && !/Bygda Bær[^<]*<[^>]*>[^<]*\d+ km/.test(places), "s6c: one known by its town only is for itself, without a distance", read(places.replace(/<[^>]+>/g, " ")).slice(0, 300));
    const told = JSON.parse(/id="li2-data">([\s\S]*?)<\/script>/.exec(way)![1]);
    ok(Array.isArray(told.vei) || Array.isArray(told.way) || /59\.\d+/.test(JSON.stringify(told)), "s6d: the script is told where the way begins and ends", told);
    ok(/<input type="range" name="detour" min="5" max="60" step="5" value="15"|<input type="range" name="detour"[^>]*value="\d+"/.test(way) && !/oninput=/.test(way), "s6e: how far one will go off the road can be changed, without code in the tag");

    // ── s7 ──
    const page = on["/samtaler"].html;
    const rows = page.match(/<li(?: data-ider="[^"]*")?><p class="sm2-spor">[\s\S]*?<\/li>/g) ?? [];
    const questions = (h: string): string[] => [...h.matchAll(/<(?:p class="sm2-spor"|(?:div|span) class="query-text")>([\s\S]*?)<\//g)].map((m) => read(m[1]).replace(/^«|»$/g, ""));
    ok(rows.length === 3 && JSON.stringify(questions(page)) === JSON.stringify(questions(off["/samtaler"].html)), "s7a: the same questions in the same order", [questions(off["/samtaler"].html), questions(page)]);
    ok(TALKS.slice(0, 3).every((p) => JSON.stringify(links(on[p].html).filter((l) => l.startsWith("/samtale"))) === JSON.stringify(links(off[p].html).filter((l) => l.startsWith("/samtale"))) || new Set([...links(on[p].html), ...links(off[p].html)].filter((l) => l.startsWith("/samtale"))).size === new Set(links(off[p].html).filter((l) => l.startsWith("/samtale"))).size), "s7b: the same conversations and choices to open", TALKS.slice(0, 3).map((p) => [links(off[p].html), links(on[p].html)]));
    const lostTalk = TALKS.flatMap((p) => { const now = tight(words(on[p].html)); return sentences(off[p].html).map((s) => s.replace(/^«|»$/g, "")).filter((s) => !now.includes(tight(s))).map((s) => [p, s]); }).filter(([, s]) => !/^(?:[A-ZÆØÅ]|▼|→|Totalt samtaler|Søk → \d+ treff)$/.test(s));
    ok(lostTalk.length === 0, "s7c: every sentence of the conversations is there", lostTalk.slice(0, 10));
    ok(["Google", "besøk", "+ 2 andre"].every((w) => words(page).includes(w)), "s7l: and where the visitors came from, after the questions");
    const answers = [...page.matchAll(/<a class="sm2-svar" href="([^"]+)">[\s\S]*?<b translate="no">([\s\S]*?)<\/b>/g)].map((m) => `${m[1]} ${letters(m[2])}`).sort();
    ok(JSON.stringify(answers) === JSON.stringify(talks.map((c: any) => `/samtale/${c.id} ${Object.keys(ids).find((n) => ids[n] === c.sellerAgentId)}`).sort()), "s7m: an answer leads to its own conversation", answers);
    ok(/<small title="Generert automatisk fra produsentens profil[^"]*">Automatisk svar fra Rett fra Bonden<\/small>/.test(page), "s7n: who really wrote it is explained, as today");
    ok(TALKS.every((p) => !/48 22 11 00|kari\.nordmann|garden\.example/.test(on[p].html) || /48 22 11 00|kari\.nordmann|garden\.example/.test(off[p].html)), "s7d: what is kept out today is kept out here", TALKS.filter((p) => /48 22 11 00|kari\.nordmann|garden\.example/.test(on[p].html)));
    ok(!/48 22 11 00|kari\.nordmann/.test(TALKS.map((p) => on[p].html).join()), "s7e: no telephone number or e-mail address a visitor has written");
    ok(!page.includes(ids["Uten Lys"]) && page.includes(ids["Mjøsa Gårdsutsalg"]), "s7f: only producers with a light are told to the script");
    const one = on[`/samtale/${talks[0].id}`].html;
    ok(one.includes('id="chatBody"') && /new EventSource\(/.test(one) && /<script>\s*\/\/ ─── Live SSE/.test(one) === /<script>\s*\/\/ ─── Live SSE/.test(off[`/samtale/${talks[0].id}`].html), "s7g: new messages still come by themselves");
    ok(JSON.stringify(one.match(/<script>\s*\/\/ ─── Live SSE[\s\S]*?<\/script>/)) === JSON.stringify(off[`/samtale/${talks[0].id}`].html.match(/<script>\s*\/\/ ─── Live SSE[\s\S]*?<\/script>/)), "s7h: by the same script");
    ok(links(one).includes("/produsent/mjosa-gardsutsalg") && !links(on[`/samtale/${talks[3].id}`].html).includes(`/produsent/uten-lys#`), "s7i: and the way to the profile");
    look(false);
    ok((await get("/samtaler")).html === off["/samtaler"].html, "s7j: the page of the one look is never given to the other");
    look(true);
    ok((await get("/samtaler")).html === page, "s7k: whichever is asked for first");

    const BADGE = "Forhåndsvisning.";
    const preview = { "X-Forhandsvisning": "1" };
    for (const [n, on, first, second] of [["o", true, "?kilde=a2a", "?kilde=web"], ["p", false, "?kilde=a2a", "?kilde=web"]] as const) {
      look(on);
      (app.get(HTML_CACHE_APP_KEY) as ReturnType<typeof createHtmlCache>).clear();
      const [seen, open] = [await get(`/samtaler${first}`, preview), await get(`/samtaler${first}`)];
      const [open2, seen2] = [await get(`/samtaler${second}`), await get(`/samtaler${second}`, preview)];
      ok([seen, seen2].every((a) => a.html.includes(BADGE) && a.html.includes('id="v3"')) && [open, open2].every((a) => !a.html.includes(BADGE) && a.html.includes('id="v3"') === on), `s7${n}: ${on ? "on" : "off"}: a preview is never given to the others, nor theirs to it`, [seen, open, open2, seen2].map((a) => [a.html.includes(BADGE), a.html.includes('id="v3"')]));
    }
    look(true);
    setEnv("ADMIN_KEY", "sider-v2-test");
    const inside = await get("/samtaler?admin=1", { "X-Admin-Key": "sider-v2-test" });
    ok(/intern trafikk/.test(words(inside.html)) && !/intern trafikk/.test(words((await get("/samtaler")).html)), "s7q: the admin's own view says what it is, and is not kept for others");
    const empty = TALKS.filter((p) => off[p].html.includes('<div class="icon">&#128172;</div>'));
    ok(empty.length > 0 && empty.every((p) => /<div class="sm2-prat">[^]*?Ingen samtaler/.test(on[p].html) && !/&#128172;|💬/.test(middle(on[p].html))), "s7r: a list with nothing in it says so without a picture", empty);
    setEnv("ADMIN_KEY", null);

    // ── s8 ──
    setEnv("RFB_PROFILE_REQUESTS_ENABLED", null);
    look(false);
    const plain = (await get("/selger")).html;
    look(true);
    const land = (await get("/selger")).html;
    const file = fs.readFileSync(path.join(__dirname, "..", "public", "selger.html"), "utf8");
    const without = (h: string): string => h.replace(/<div class="v3 sg2" id="v3">[\s\S]*?<div class="v3 sg2-over"><button [^>]*id="v3-stans"[\s\S]*?<\/button><\/div>\n  (?=<div class="container">)/, "").replace(/(?:<link rel="preload"[^>]*>\n  )?<style>(?:(?!<\/style>)[\s\S])*\.sg2(?:(?!<\/style>)[\s\S])*<\/style>\n/, "");
    ok(plain === file && without(land) === file, "s8a: /selger is the file itself, with the land behind it and its styles", [land.length, without(land).length, file.length]);
    // The owner's own pages behind the login: every rule names the page a visitor sees, or the land behind it.
    const mine = land.slice(land.indexOf("  .sg2,"), land.indexOf("</style>", land.indexOf("  .sg2,"))).replace(/\/\*[\s\S]*?\*\//g, "");
    const chosen = [...mine.matchAll(/([^{};]+)\{/g)].map((m) => m[1].trim()).filter((s) => !s.startsWith("@")).flatMap((s) => s.split(/,(?![^(]*\))/)).map((s) => s.trim());
    const HERE = ["body:has(#viewClaim:not(.hidden))", "#viewClaim", ".sg2", ".v3.sg2-over"];
    ok(chosen.length > 60 && chosen.every((s) => HERE.some((h) => s.startsWith(h))), "s8f: the styles hold for the visitor's page only", chosen.filter((s) => !HERE.some((h) => s.startsWith(h))));
    ok(/<\/div>\s*<div class="v3 sg2-over"><button [^>]*id="v3-stans"/.test(land) && /\.sg2-over \.v3-stans \{[^}]*z-index: 60;/.test(mine), "s8g: the button that stops the motion lies over the bar on a phone, outside the land behind the page");
    setEnv("RFB_AI_SJEKK_ENABLED", "1");
    setEnv("RFB_PROFILE_REQUESTS_ENABLED", "1");
    const both = (await get("/selger")).html;
    look(false);
    ok(without(both) === (await get("/selger")).html, "s8b: also together with the check of what AI assistants are told");
    look(true);
    setEnv("RFB_AI_SJEKK_ENABLED", null);
    const about = async (q: string): Promise<any> => JSON.parse(/id="sd2-data">([\s\S]*?)<\/script>/.exec((await get(`/selger?agent=${q}`)).html)![1]);
    ok((await about(ids["Mjøsa Gårdsutsalg"])).gard === ids["Mjøsa Gårdsutsalg"], "s8c: the farm the address names is told to the map");
    ok(!("gard" in await about(ids["Uten Lys"])) && !("gard" in await about("tull")) && !(await get('/selger?agent=%22%3E%3Cimg%20src%3Dx%3E')).html.includes("<img src=x"), "s8d: one without a light is not, and nothing else of the address is written");
    {
      const { OWNER_FEATURE_REGISTRY } = require("../owner-features/registry") as typeof import("../owner-features/registry");
      const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
      const id = ids["Gudbrandsdal Gårdsost"];
      const live = OWNER_FEATURE_REGISTRY.map((e) => (e.key === "contact.address" ? { ...e, status: "live" as const } : e));
      setEnv("OWNER_FEATURES_ENFORCE", "1");
      setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", `rfb:${id}`);
      enforce.__setEnforceRegistryForTesting(live);
      try {
        setOwnerFeatureValue("rfb", id, "contact.address", "place", { actor: "owner" }, { db, registry: live });
        kart.__resetMapPointsForTesting();
        const [seller, talk] = [await about(id), (await get(`/samtale/${talks[1].id}`)).html];
        ok(!("gard" in seller) && !talk.includes(id), "s8e: nor is one whose owner shows only the place, here or beside a conversation");
      } finally {
        enforce.__setEnforceRegistryForTesting(null);
        setEnv("OWNER_FEATURES_ENFORCE", null);
        setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", null);
        kart.__resetMapPointsForTesting();
      }
    }

    // ── s9 ──
    const tags = (h: string): string => h.replace(/<script[\s\S]*?<\/script>/g, "");
    const inTags = (h: string): number => (tags(h).match(/<[^>]* on(?:error|click|load|submit|change|input)=/g) ?? []).length;
    ok(ALL.every((p) => inTags(on[p].html) === 0 || inTags(on[p].html) === inTags(off[p].html)) && WAY.every((p) => inTags(on[p].html) === 0), "s9a: no code in the tags: the site's rules stop it", ALL.filter((p) => inTags(on[p].html)));
    ok(ALL.every((p) => !on[p].html.includes("<b>Venner</b>")) && !/<b>x<\/b>/.test(page) && page.split("</script>").length === off["/samtaler"].html.split("</script>").length + page.split("<script").length - off["/samtaler"].html.split("<script").length, "s9b: a name and a question are text");
    const evil = (await get("/reise?from=%22%3E%3Cimg%20src%3Dx%3E&to=%3C%2Fscript%3E%3Cimg%20src%3Dx%3E")).html;
    ok(!evil.includes("<img src=x>"), "s9c: and so is what was searched for");
    const scriptData = ALL.flatMap((p) => [...on[p].html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]));
    ok(scriptData.length === ALL.length && !/Hemmeligvegen|garden\.example|99 88 77|example\.invalid/.test(scriptData.join()), "s9d: the script is told words and addresses of pages, never of people", scriptData.length);
  } catch (e) {
    ok(false, "the tests of the other pages threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    console.error = prevError;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    enforce.__setEnforceRegistryForTesting(null);
    geocoding.__setGeocodingFetchForTesting();
    geocoding.__clearGeocodeCacheForTesting();
    corridor.__clearRouteCacheForTesting();
    kart.__resetMapPointsForTesting();
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    __setDbForTesting(prevDb as any);
    (require("../services/marketplace-registry") as any).marketplaceRegistry.invalidateCache?.();
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSiderV2Tests({ log: process.argv.includes("--log") }).then((r) => {
    for (const f of r.failures) console.info(f);
    console.info(`rfb-sider-v2: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
