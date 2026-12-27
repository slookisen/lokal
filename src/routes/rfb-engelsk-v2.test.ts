/**
 * rfb-engelsk-v2.test.ts — A2A dev-request
 * 2026-12-26-rfb-gamle-sider-nytt-design, N4: the English pages in the look of
 * the new ones, behind RFB_ENGELSK_V2_ENABLED.
 *
 *   n1  switch off: every English page is as before, whatever the Norwegian ones look like.
 *   n2  switch on: the new look, with the same status, title, description, addresses and structured data. The Norwegian
 *       and the Swedish pages are the same as with it off.
 *   n3  every sentence, link and field of the English page is still in the HTML, without script.
 *   n4  no Norwegian on an English page that is not marked as Norwegian; the site's own links stay in English.
 *   n5  what the script says and asks for is in English: the map's points, the card, the search, the check.
 *   n6  «Along the way» says in English what the search has to say.
 *   n7  the day's conversation: every kind of goods has an English word, and the producers are the same.
 *   n8  no film, and no panel of «Veien dit»: they are in Norwegian.
 *   n9  an English page leaves the shared list of producers as it was: the Norwegian pages, and what assistants get, stay in Norwegian.
 *
 * Exported runRfbEngelskV2Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-engelsk-v2.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "RFB_ENGELSK_V2_ENABLED";
const PAGES_ON = [
  "RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_KARTKORT_ENABLED", "RFB_PROFIL_V2_ENABLED", "RFB_LISTER_V2_ENABLED", "RFB_SIDER_V2_ENABLED", "RFB_HANDEL_V2_ENABLED",
  "RFB_FORKLARINGSFILM_ENABLED",
];
/** On in both looks, as in production. */
const BOTH = ["FOR_PRODUSENTER_PAGE_ENABLED", "PRODUSENTLOFTET_ENABLED", "RFB_AI_SJEKK_ENABLED", "RFB_PROFILE_REQUESTS_ENABLED", "VEIEN_DIT_RFB_ENABLED"];
const ENV_KEYS = [FLAG, ...PAGES_ON, ...BOTH, "PROFILE_TRANSLATIONS_SERVE_ENABLED", "RFB_FORSIDE_V2_ENABLED", "HANDLELISTE_ENABLED", "RFB_SMASIDER_V2_ENABLED", "OWNER_PAUSE_ENABLED", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "EMAIL_REVEAL_GUARD_RFB",
  "ADMIN_KEY", "RFB_FORHANDSVISNING_KEY", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH", "ROUTING_FALLBACK", "ROUTING_PROVIDER", "MAPBOX_ACCESS_TOKEN"];
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
interface Answer { status: number; html: string }

const LETTERS: Record<string, string> = { middot: "·", rarr: "→", larr: "←", lt: "<", gt: ">", quot: '"', nbsp: " ", oslash: "ø", Oslash: "Ø", aring: "å", Aring: "Å", aelig: "æ", AElig: "Æ", laquo: "«", raquo: "»", ldquo: "“", rdquo: "”", mdash: "—", ndash: "–", hellip: "…", copy: "©", amp: "&" };
const letters = (s: string): string => s.replace(/&#(x?)([\da-f]+);/gi, (_, x, n) => String.fromCodePoint(parseInt(n, x ? 16 : 10))).replace(/&(\w+);/g, (m, k) => LETTERS[k] ?? m);
/** A text without the small pictures, one space between words. */
const read = (s: string): string => letters(s).replace(/(?![©®™])[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE0F✓]/gu, "").replace(/\s+/g, " ").trim();
/** What is between the menu and the foot of the page. */
const middle = (h: string): string => h.replace(/<head[\s\S]*?<\/head>|<nav class="nav"[\s\S]*?<\/nav>|<footer[\s\S]*<\/footer>|<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/g, " ");
const words = (h: string): string => read(middle(h).replace(/<[^>]+>/g, " "));
const sentences = (h: string): string[] => middle(h).split(/<[^>]+>/).map(read).filter((s) => /[\p{L}\d]/u.test(s));
const links = (h: string): string[] => [...middle(h).matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => letters(m[1]));
const names = (h: string): string => [...new Set([...middle(h).matchAll(/<(?:input|select|textarea)\b[^>]*\bname="([^"]+)"/g)].map((m) => m[1]))].sort().join();
/** The parts of the page machines read: title, description, addresses, robots and the structured data. */
const forMachines = (h: string): string => (h.match(/<title>[\s\S]*?<\/title>|<meta [^>]*>|<link rel="(?:canonical|alternate)"[^>]*>|<script type="application\/ld\+json">[\s\S]*?<\/script>/g) ?? []).join("\n");
/** The others in the same place come in the order of a lot. */
const settled = (h: string): string => h.replace(/(<div class="rp-grid">)([\s\S]*?)(<\/div>\s*<\/section>)/g, (_, a, cards, b) => a + cards.split(/(?=<a )/).sort().join("") + b);
/** The page without what is marked as Norwegian, or as a name. The marks used here never have their own tag inside. */
const english = (h: string): string => middle(h).replace(/<(\w+)\b[^>]*\b(?:lang="nb"|translate="no")[^>]*>[\s\S]*?<\/\1>/g, " ");

export async function runRfbEngelskV2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 1200)}`}`;
      failures.push(msg);
      if (log) console.info(`  ${msg}`);
    }
  };

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const look = (on: boolean) => setEnv(FLAG, on ? "1" : null);
  const prevDb = __peekDbForTesting();
  const [prevLog, prevError] = [console.log, console.error];
  const db = new Database(":memory:");
  const kart = require("../services/rfb-kart") as typeof import("../services/rfb-kart");
  const files = require("../services/rfb-kart-filer") as typeof import("../services/rfb-kart-filer");
  const geocoding = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const corridor = require("../services/route-corridor-service") as typeof import("../services/route-corridor-service");
  const { DELER_EN, KJOPER_EN, KART_EN, LISTE_EN, PROFIL_EN, PRODUSENT_EN, REISE_EN, SIDE_EN, SJEKK_EN, VARER_EN } = require("./rfb-engelske-tekster") as typeof import("./rfb-engelske-tekster");
  let server: http.Server | null = null;
  try {
    for (const k of ENV_KEYS) setEnv(k, null);
    for (const k of [...PAGES_ON, ...BOTH]) env[k] = "1";
    env.PROFILE_TRANSLATIONS_SERVE_ENABLED = "true";
    env.DENTAL_DB_PATH = prevEnv.DENTAL_DB_PATH ?? ":memory:";
    env.EXPERIENCES_DB_PATH = prevEnv.EXPERIENCES_DB_PATH ?? ":memory:";
    env.RFB_FORSIDE_V2_ENABLED = "1"; // as in production
    env.HANDLELISTE_ENABLED = "true";
    env.ROUTING_FALLBACK = "straight_line";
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
    const ids: Record<string, string> = {};
    const mk = (name: string, city: string, at: [number, number], categories: string[], knowledge: Record<string, unknown> = {}, precision = "address"): string => {
      const a = (marketplaceRegistry as any).register({
        name, description: `${name} selger mat fra egen gård, og du er velkommen innom.`, provider: name, contactEmail: "x@example.invalid", url: "https://x.example.invalid", role: "producer",
        location: { lat: at[0], lng: at[1], city }, categories, tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      db.prepare("UPDATE agents SET trust_score = ?, geo_precision = ? WHERE id = ?").run(0.6, precision, a.id);
      knowledgeService.upsertKnowledge(a.id, { email: "post@garden.example", phone: "99 88 77 66", address: "Testvegen 7", ...knowledge } as any);
      return (ids[name] = a.id);
    };
    mk("Mjosa Mat", "Hamar", [60.8, 11.07], ["vegetables", "honey"], { products: [{ name: "Poteter", category: "vegetables" }, { name: "Lynghonning", category: "honey" }], openingHours: [{ day: "monday", open: "10:00", close: "16:00" }], certifications: ["Nyt Norge"] });
    mk("Gudbrandsdal Ost", "Hamar", [60.81, 11.05], ["dairy"], { about: "Vi lager ost av melk fra egne kyr. Kom gjerne innom." });
    mk("Toten Frukt", "Hamar", [60.7, 10.9], ["fruit"], {}, "kommune");
    // Three who sell honey: the search leaves the place when it finds fewer near it.
    mk("Ringsaker Bier", "Ringsaker", [60.88, 10.94], ["honey"], { products: [{ name: "Økologisk sommerhonning", category: "honey" }] });
    db.prepare("UPDATE agents SET debio_verified = 1 WHERE id = ?").run(ids["Ringsaker Bier"]); // approved, so «økologisk» is said, also in English
    mk("Romedal Bier", "Stange", [60.75, 11.27], ["honey"], { products: [{ name: "Skoghonning", category: "honey" }] });
    const src = (db.prepare("SELECT description FROM agents WHERE id = ?").get(ids["Toten Frukt"]) as { description: string }).description;
    db.prepare("INSERT INTO profile_translations (platform, entity_type, entity_id, field, lang, source_text, source_hash, translated_text, status, published_at) VALUES ('rfb','agent',?,'description','en',?,?,?,'published',datetime('now'))")
      .run(ids["Toten Frukt"], src, crypto.createHash("sha256").update(src).digest("hex"), "Toten Frukt sells apples and pears from its own farm.");
    const network = mk("Testmarked", "Hamar", [60.79, 11.06], []);
    db.prepare("UPDATE agents SET umbrella_type = 'market_network', umbrella_member_count = 2 WHERE id = ?").run(network);
    const place = mk("Testtorg", "Hamar", [60.79, 11.06], []);
    db.prepare("UPDATE agents SET umbrella_type = 'venue', umbrella_member_count = 1, parent_umbrella_id = ? WHERE id = ?").run(network, place);
    const alone = mk("Testlag", "Hamar", [60.79, 11.06], []);
    db.prepare("UPDATE agents SET umbrella_type = 'industry_org', description = '' WHERE id = ?").run(alone);
    for (const [name, to] of [["Mjosa Mat", network], ["Toten Frukt", network], ["Mjosa Mat", place]]) db.prepare("INSERT INTO agent_affiliations (producer_id, umbrella_id, status, source, labels, created_at) VALUES (?, ?, 'active', 'admin', '[]', datetime('now'))").run(ids[name], to);
    db.prepare("INSERT INTO bm_market_events (venue_agent_id, event_slug, event_name, location_text, start_at, source_url) VALUES (?, 'x', 'Høstmarked', 'Stortorget', datetime('now', '+3 days'), 'https://x.example.invalid')").run(place);
    (marketplaceRegistry as any).invalidateCache?.();

    const app = express();
    app.use((req: any, _res, next) => {
      const lang = /^\/(en|sv)(?=\/|\?|$)/.exec(req.url);
      req.lang = lang?.[1] ?? "no";
      if (lang) req.url = req.url.slice(3).replace(/^(?!\/)/, "/");
      next();
    });
    app.use((require("./rfb-kart") as typeof import("./rfb-kart")).default as any);
    app.use("/api/marketplace", (require("./rfb-ai-sjekk") as typeof import("./rfb-ai-sjekk")).default as any);
    app.use((require("./profile-requests") as typeof import("./profile-requests")).createProfileRequestsRouter("rfb", (require("./seo") as typeof import("./seo")).rfbProfileRequestPage) as any);
    app.use((require("./seo") as typeof import("./seo")).default as any);
    app.use((require("./seo") as typeof import("./seo")).siteNotFound);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (p: string) => new Promise<Answer>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: encodeURI(p), agent: false, headers: { "User-Agent": CHROME, Host: "rettfrabonden.com" } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, html: String(Buffer.concat(chunks)) }));
      }).on("error", reject);
    });
    const all = async (paths: string[]): Promise<Record<string, Answer>> => { const out: Record<string, Answer> = {}; for (const p of paths) out[p] = await get(p); return out; };

    const READ = ["/en/om", "/en/teknologi", "/en/personvern", "/en/kjopsvilkar", "/en/hvordan-det-fungerer", "/en/slik-rangerer-vi", "/en/kontakt", "/en/tips-oss"];
    const LISTS = ["/en/sok", "/en/sok?q=cheese", "/en/sok?q=xyqzwv", "/en/kategori", "/en/kategori/gardsbutikk", "/en/hamar", "/en/verifisert-av-eier"];
    const PROFILES = ["/en/produsent/mjosa-mat", "/en/produsent/gudbrandsdal-ost", "/en/produsent/toten-frukt"];
    const NETS = ["/en/markedsnettverk", "/en/produsent/testmarked", "/en/produsent/testtorg", "/en/produsent/testlag"];
    const WAY = ["/en/reise", "/en/reise?from=Oslo&to=Trondheim&detour=60", "/en/reise?from=Oslo&to=Xyqzwv"];
    const GONE = ["/en/xyqzwvby", "/en/produsent/mjosa-mats"];
    const FRONTS = ["/en", "/en/for-produsenter"];
    const PAGES = [...FRONTS, ...READ, ...LISTS, ...PROFILES, ...NETS, ...WAY, ...GONE, "/en/shopping-list"];
    const isNew = (h: string): boolean => (h.match(/<(?:main|div) class="v3[^"]*" id="(?:v3|p2)"/g) ?? []).length === 1;

    // ── n1 ──
    const off = await all(PAGES);
    for (const k of PAGES_ON) setEnv(k, null);
    const before = await all(PAGES);
    for (const k of PAGES_ON) env[k] = "1";
    const PLAIN = PAGES.filter((p) => !FRONTS.includes(p));
    ok(PAGES.every((p) => !/id="(?:v3|p2)"|kart3d/.test(off[p].html)), "n1a: off: nothing of the new look on an English page", PAGES.filter((p) => /id="(?:v3|p2)"|kart3d/.test(off[p].html)));
    ok(PLAIN.every((p) => settled(off[p].html) === settled(before[p].html)) && FRONTS.every((p) => sentences(off[p].html).join() === sentences(before[p].html).join()), "n1b: and the page is the one from before the Norwegian switches", PLAIN.filter((p) => settled(off[p].html) !== settled(before[p].html)));
    ok(PAGES.every((p) => off[p].status === (GONE.includes(p) ? 404 : 200)), "n1c: every page is there", PAGES.map((p) => [p, off[p].status]));
    const NORWEGIAN = ["/om", "/sok?q=ost", "/hamar", "/produsent/mjosa-mat", "/produsent/testmarked", "/reise?from=Oslo&to=Trondheim&detour=60", "/handleliste", "/api/kart/rfb", `/api/kart/rfb/kort/${ids["Mjosa Mat"]}`, "/sv/om", "/sv/sok?q=ost", "/sv/hamar", "/sv/produsent/mjosa-mat"];
    const no = await all(NORWEGIAN);
    const map = await get("/en/api/kart/rfb");
    ok(map.html === no["/api/kart/rfb"].html, "n1d: off: the map's answer under /en is the Norwegian one, as before");

    // ── n2 ──
    look(true);
    const on = await all(PAGES);
    const noOn = await all(NORWEGIAN);
    ok(PAGES.every((p) => on[p].status === off[p].status), "n2a: every page answers as before", PAGES.map((p) => [p, on[p].status]));
    ok(PAGES.every((p) => isNew(on[p].html)), "n2b: on: the new look on every one", PAGES.filter((p) => !isNew(on[p].html)));
    ok(PAGES.every((p) => forMachines(on[p].html) === forMachines(off[p].html) && forMachines(on[p].html).length > 300), "n2c: title, description, addresses, robots and structured data are the same", PAGES.filter((p) => forMachines(on[p].html) !== forMachines(off[p].html)));
    ok(PAGES.every((p) => on[p].html.includes('<html lang="en"') && (on[p].html.match(/<h1[\s>]/g) ?? []).length === 1), "n2d: an English page with one heading", PAGES.map((p) => [p, (on[p].html.match(/<h1[\s>]/g) ?? []).length]));
    ok(NORWEGIAN.every((p) => settled(noOn[p].html) === settled(no[p].html)), "n2e: the Norwegian and the Swedish pages, and the map's answers, are the same", NORWEGIAN.filter((p) => settled(noOn[p].html) !== settled(no[p].html)));
    setEnv("RFB_PROFIL_V2_ENABLED", null);
    ok(settled((await get(PROFILES[0])).html) === settled(off[PROFILES[0]].html) && isNew((await get("/en/om")).html), "n2f: a page whose own switch is off keeps its look in English too");
    env.RFB_PROFIL_V2_ENABLED = "1";

    // ── n3 ──
    const tight = (s: string): string => s.replace(/\s/g, "");
    /** What the new look says in another way, in Norwegian too: how many, the mark of the owner, «View profile», and where the text is Norwegian. */
    const SAID_ELSE = /^(?:Verified by owner|Original text in Norwegian|View profile →|\d+ producers? →|Map|Show on (?:map|Google Maps)|Others in|› .*|Search results for .*|Products \(\d+\)|Part of: .*|(?:Dairy|Eggs|Vegetables|Fruit)(?:, (?:Dairy|Eggs|Vegetables|Fruit))*)$/;
    /** What the English page had in Norwegian. */
    const WAS_NORWEGIAN = /^(?:Kontakt$|Marked-nettverk|Salgsvenue|Bransjeorganisasjon|Lokallag|Markedsplasser|Produsenter i|Hamar · \d+ (?:produsenter|markedsplasser)|\d+ (?:produsenter|markedsplasser)|Ingen produsenter er|Beskrivelse av denne|Populære kategorier her|Kommende markedsdager|Vi (?:har|fant) ikke|Ingen av stedene)/;
    /** «The neighbours» on the map stand for the others in the same place, as on the Norwegian profile; a profile that is not there names those like it with the place only. */
    const own = (p: string): string => (PROFILES.includes(p) ? off[p].html.replace(/<section class="rp-sec" aria-labelledby="rp-other-local[\s\S]*?<\/section>|<div class="rel-grid">[\s\S]*?<\/div><\/div>/g, " ") : GONE.includes(p) ? off[p].html.replace(/<div class="pc-tags">[\s\S]*?<\/div>/g, " ") : off[p].html);
    const lost = PLAIN.flatMap((p) => { const now = tight(words(on[p].html)); return sentences(own(p)).filter((s) => !now.includes(tight(s)) && !SAID_ELSE.test(s) && !WAS_NORWEGIAN.test(s)).map((s) => [p, s]); })
      .filter(([p, s]) => !(GONE.includes(p) && /selger mat fra egen gård/.test(s)));
    ok(lost.length === 0, "n3a: every sentence of the English page is still there, in the HTML", lost.slice(0, 10));
    const lostLinks = PLAIN.flatMap((p) => links(own(p)).filter((l) => !links(on[p].html).includes(l)).map((l) => [p, l])).filter(([p, l]) => !(p.startsWith("/en/reise") && /^https:\/\/rettfrabonden\.com\/produsent\//.test(l)));
    ok(lostLinks.length === 0, "n3b: every link too (the way between two places now leads to the English profiles)", lostLinks.slice(0, 10));
    ok([...READ, ...WAY, "/en/shopping-list"].every((p) => names(on[p].html) === names(off[p].html)), "n3c: the forms ask for the same things", [...READ, ...WAY].map((p) => [p, names(off[p].html), names(on[p].html)]));

    // ── n4 ──
    /** Norwegian words, and names of things that have no English one: the sales channels, the choices in the owner's portal, the producers of this test. */
    const NAMES = /Rett fra Bonden|Gårdsbutikk|Gårdskafé\/servering|Hjemlevering|Selvplukk|Bondens marked|REKO-ring|Brønnøysundregistrene|Norges Bondelag|«[^»]*»|"[^"]*"|“[^”]*”|Mjosa Mat|Gudbrandsdal Ost|Toten Frukt|Ringsaker Bier|Romedal Bier|Kjøpslov\w*|Forbrukertilsynet|produsent|Åpenhetsloven|Bjørndal Gård|the Brønnøysund Register Centre/g;
    const NORSK = /[æøåÆØÅ]|(?<![\p{L}-])(?:og|ikke|eller|fra|som|hva|hvor|søk|vis|alle|lukk|kart|treff|avstand|siste|måneder|gård|varer|kontakt|produsenter)(?![\p{L}@.])/iu;
    const norsk = PAGES.flatMap((p) => sentences(english(on[p].html)).filter((s) => NORSK.test(s.replace(NAMES, ""))).map((s) => [p, s.slice(0, 160)]));
    ok(norsk.length === 0, "n4a: no Norwegian that is not marked as Norwegian", norsk.slice(0, 12));
    const spoken = PAGES.flatMap((p) => [...english(on[p].html).matchAll(/ (?:aria-label|placeholder|title|alt)="([^"]+)"/g)].map((m) => letters(m[1])).filter((s) => NORSK.test(s.replace(NAMES, ""))).map((s) => [p, s]));
    ok(spoken.length === 0, "n4b: nor in what is read aloud", spoken.slice(0, 12));
    const ONLY_NORWEGIAN = /^\/(?:samtaler?|selger|lag-profilen|guide-|mat\/|ut\/|api|\.well-known|llms|openapi|kontakt-arkiv|vcard|embed|privacy|kart3d|vilkar|mcp)|\.\w+(?:$|\?)/;
    const strayed = PAGES.flatMap((p) => links(on[p].html).filter((l) => /^\/(?!en(?:\/|\?|$))/.test(l) && !ONLY_NORWEGIAN.test(l) && !links(off[p].html).includes(l)).map((l) => [p, l]));
    ok(strayed.length === 0, "n4c: a link of the new look leads to the English page where there is one", strayed.slice(0, 12));
    ok(on["/en/hamar"].html.includes('lang="nb"') && words(on["/en/hamar"].html).includes(DELER_EN.norskeTekster) && words(on["/en/hamar"].html).includes("Toten Frukt sells apples and pears"), "n4d: the producers' own Norwegian is marked, and a translation of it is used");
    ok(words(on["/en/hamar"].html).includes(DELER_EN.vanligeVarer.split("{")[0]) && words(on["/en/hamar"].html).includes(DELER_EN.taKontakt), "n4e: the line about the place is in English");
    ok(/<p class="pf2-kilde" title="[^"]+">[^<]*Original text in Norwegian/.test(on["/en/produsent/gudbrandsdal-ost"].html), "n4f: a profile says where its text is the original");
    const said = [["/en/produsent/testmarked", DELER_EN.nettverk], ["/en/produsent/testtorg", DELER_EN.salgssted], ["/en/produsent/testlag", DELER_EN.bransjeorganisasjon], ["/en/produsent/testlag", DELER_EN.ingenMedlemmer.replace("{navn}", "Testlag")], ["/en/produsent/testlag", DELER_EN.ingenBeskrivelse], ["/en/xyqzwvby", SIDE_EN.tomt], ["/en/produsent/mjosa-mat", PROFIL_EN.naboene], ["/en/produsent/mjosa-mat", PROFIL_EN.veien], ["/en/for-produsenter", PRODUSENT_EN.B1], ["/en", KJOPER_EN.K1]]
      .filter(([p, s]) => !words(on[p].html).includes(s));
    ok(said.length === 0, "n4g: the parts of the page have their English words", said);
    ok(/<h[23][^>]*>Certifications</.test(on["/en/produsent/mjosa-mat"].html) && !/Sertifiseringer/.test(on["/en/produsent/mjosa-mat"].html), "n4h: and so has the heading over the certificates");
    ok(on["/en/produsent/testtorg"].html.includes('<span lang="nb">Høstmarked (Stortorget)</span>'), "n4i: a market day's own name is marked as Norwegian", /bm-events-list[\s\S]{0,300}/.exec(on["/en/produsent/testtorg"].html)?.[0]);

    const ours = ["/en/om", "/en/teknologi", "/en/personvern", "/en/kontakt"], nbOurs = await all(ours.map((p) => p.slice(3)));
    ok([on, off].every((a) => ours.every((p) => !/matprodusent|E-post/.test(words(english(a[p].html)))) && words(a["/en/om"].html).includes("makes local food producers visible") && words(a["/en/personvern"].html).includes("an open catalogue of local food producers in Norway") && words(a["/en/teknologi"].html).split("food producers").length === 3 && />Email \*<\/label>/.test(a["/en/kontakt"].html)), "n4j: «food producers» and «Email» in the English sentences, in both looks", ours.map((p) => /.{30}(?:matprodusent|E-post).{20}/.exec(words(english(on[p].html)))?.[0]));
    ok(["/om", "/teknologi", "/personvern"].every((p) => words(nbOurs[p].html).includes("matprodusenter")) && />E-post \*<\/label>/.test(nbOurs["/kontakt"].html), "n4k: and the Norwegian words on the Norwegian pages");

    // ── n5 ──
    const points = JSON.parse((await get("/en/api/kart/rfb")).html);
    const nbPoints = JSON.parse(no["/api/kart/rfb"].html);
    ok(points.count === nbPoints.count && points.points.every((p: any, i: number) => p.path === `/en${nbPoints.points[i].path}` && p.id === nbPoints.points[i].id && p.lat === nbPoints.points[i].lat), "n5a: the map has the same lights, with the way to the English profiles", points.points.map((p: any) => p.path));
    const card = async (name: string, at = "/en"): Promise<any> => JSON.parse((await get(`${at}/api/kart/rfb/kort/${ids[name]}`)).html);
    const [mat, ost, frukt] = [await card("Mjosa Mat"), await card("Gudbrandsdal Ost"), await card("Toten Frukt")];
    const [bier, romedal] = [await card("Ringsaker Bier"), await card("Romedal Bier")];
    ok(bier.goods.join() === "Organic summer honey" && bier.goods_nb === undefined && romedal.goods.join() === "Skoghonning" && romedal.goods_nb.join() === "Skoghonning" && (await card("Romedal Bier", "")).goods_nb === undefined, "n5i: goods with no English word say they are Norwegian", [bier, romedal]);
    ok(mat.goods.join() === "Potatoes,Heather honey" && (await card("Mjosa Mat", "")).goods.join() === "Poteter,Lynghonning", "n5b: a card has its goods in the page's language", mat);
    ok(ost.about_lang === "nb" && /selger mat|lager ost/.test(ost.about) && (await card("Gudbrandsdal Ost", "")).about_lang === undefined, "n5c: the producer's own text is marked as Norwegian", ost);
    ok(/sells apples and pears/.test(frukt.about) && frukt.about_lang === undefined, "n5d: and a published translation is used, unmarked", frukt);
    const found = JSON.parse((await get("/en/api/kart/rfb/sok?q=cheese")).html);
    ok(found.producers.length > 0 && found.producers.every((p: any) => p.path.startsWith("/en/produsent/")), "n5e: so are the ones a search finds", found);
    const front = /<script type="application\/json" id="v3-tekst">([\s\S]*?)<\/script>/.exec(on["/en"].html)?.[1] ?? "none";
    ok(front.includes(KJOPER_EN.K3_uten_sted) && front.includes(KART_EN.seProfilen) && !/Treff |Se profilen/.test(front), "n5f: what the script on the front page says is in English", front);
    const producers = /<script type="application\/json" id="p2-tekst">([\s\S]*?)<\/script>/.exec(on["/en/for-produsenter"].html)?.[1] ?? "";
    ok(producers.includes(SJEKK_EN.notFound.slice(0, 20)) && /<div class="p2-svar" id="p2-svar" lang="nb"/.test(on["/en/for-produsenter"].html), "n5g: and on the page for producers; the card itself is what an assistant gets, in Norwegian");
    ok(on["/en/hamar"].html.includes(LISTE_EN.visBare) || !/visBare/.test(on["/en/hamar"].html), "n5h: and on a list");
    const install = fs.readFileSync(path.join(__dirname, "../public/install-prompt.js"), "utf8");
    ok(install.includes(`english ? "${DELER_EN.hjemskjerm}" : `), "n5i: the button that adds the site to the home screen says what the list has for it");
    const forEnglish = ["#v3-form { flex-wrap: wrap; }", ".v3-bord h2 { max-width: none; }", ".v3-bord h2 { top: 64px; }", ".v3-bord h2 { top: 64px; font-size: min(4.6vw, 8vh); }", ".v3-bord h2 { top: 64px; font-size: min(3.6vw, 50px); }"];
    const nbFront = (await get("/")).html;
    ok(forEnglish.every((rule) => on["/en"].html.includes(rule) && !nbFront.includes(rule)), "n5j: the button under the longer question on a phone, and the longer heading over the table on one line, smaller in a low window, are on the English front page only");

    // ── n6 ──
    const [way, unknown] = [on[WAY[1]].html, on[WAY[2]].html];
    ok(words(way).includes(REISE_EN.luftlinje) && !/luftlinje/.test(words(way)) && /\bafter \d+ km\b/.test(words(way)), "n6a: the straight line is told in English", words(way).slice(0, 600));
    ok(words(unknown).includes(REISE_EN.ukjentSted.replace("{sted}", "Xyqzwv")), "n6b: and so is a place we do not know", words(unknown).slice(0, 400));
    ok(links(way).some((l) => /\/en\/produsent\//.test(l)) && !links(way).some((l) => /(?<!\/en)\/produsent\//.test(l)), "n6c: the stops lead to the English profiles", links(way).filter((l) => /produsent/.test(l)));

    // ── n7 ──
    const { CONVERSATION_EXAMPLES } = require("../config/rfb-samtale-eksempler") as typeof import("../config/rfb-samtale-eksempler");
    ok(CONVERSATION_EXAMPLES.length > 5 && CONVERSATION_EXAMPLES.every((e) => !!VARER_EN[e.goods]), "n7a: every kind of goods in the conversations has an English word", CONVERSATION_EXAMPLES.filter((e) => !VARER_EN[e.goods]).map((e) => e.goods));

    const talk = /<section class="v3-samtale[\s\S]*?<\/section>/.exec(on["/en"].html)?.[0] ?? "";
    const nbTalk = /<section class="v3-samtale[\s\S]*?<\/section>/.exec((await get("/")).html)?.[0] ?? "";
    const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Oslo", day: "numeric", month: "long", year: "numeric" }).format(new Date());
    ok(words(talk).includes(KJOPER_EN.K7.replace("{vare}", "honey").replace("{sted}", "Hamar")) && words(talk).includes(KJOPER_EN.K10.replace("{dato}", day)), "n7b: the conversation on the front page is in English, with the day it was fetched", words(talk));
    const goodsIn = (html: string): string[] => [...html.matchAll(/<\/b><span>([\s\S]*?) · [^<]*<\/span><\/a>/g)].map((m) => m[1]);
    const SAID: Record<string, string> = { Lynghonning: "Heather honey", Skoghonning: '<span lang="nb">Skoghonning</span>', "Økologisk sommerhonning": "Organic summer honey" };
    const goodsOf = [goodsIn(nbTalk).map((g) => SAID[g]), goodsIn(talk), goodsIn(on["/en/for-produsenter"].html)].map((g) => g.join());
    ok(goodsIn(nbTalk).length === 2 && goodsOf[1] === goodsOf[0] && goodsOf[2] === goodsOf[0], "n7d: the goods have their English names in it, on both pages", goodsOf);
    const { conversationOfTheDayIn } = require("../services/rfb-samtale") as typeof import("../services/rfb-samtale");
    const { hitGoods } = require("./rfb-nye-forsider-grunn") as typeof import("./rfb-nye-forsider-grunn");
    const lines = new Set<string>();
    for (let round = 0; round < 3; round++) for (const h of (await conversationOfTheDayIn("en", Date.now() + round * CONVERSATION_EXAMPLES.length * 86_400_000))?.hits ?? []) lines.add(hitGoods(h).split(" · ")[0]);
    ok([...lines].sort().join() === Object.values(SAID).sort().join(), "n7e: and one with no English name says that it is Norwegian", [...lines]);
    ok(hitGoods({ products: ["<b>Ost</b>", "Ost & kjeks"], productsNb: ["<b>Ost</b>"], place: "<i>Hamar</i>" }) === '<span lang="nb">&lt;b&gt;Ost&lt;/b&gt;</span>, Ost &amp; kjeks · &lt;i&gt;Hamar&lt;/i&gt;', "n7f: what a producer has written is text there, never markup");
    // The approval is looked up when the page is made, not when the day's conversation was.
    const goodsOn = async (at: number): Promise<string[]> => ((await conversationOfTheDayIn("en", at))?.hits ?? []).flatMap((h) => h.products);
    let at = Date.now();
    for (let round = 0; round < 3 && !(await goodsOn(at)).includes("Organic summer honey"); round++) at += CONVERSATION_EXAMPLES.length * 86_400_000;
    const whileApproved = await goodsOn(at);
    db.prepare("UPDATE agents SET debio_verified = 0 WHERE id = ?").run(ids["Ringsaker Bier"]);
    const then = await goodsOn(at);
    ok(whileApproved.includes("Organic summer honey") && then.length === whileApproved.length && !then.some((g) => /organic/i.test(g)), "n7g: «organic» is said of nobody who is no longer approved", [whileApproved, then]);
    ok(links(talk).filter((l) => /produsent/.test(l)).join() === links(nbTalk).filter((l) => /produsent/.test(l)).map((l) => `/en${l}`).join() && links(nbTalk).some((l) => /produsent/.test(l)), "n7c: with the same producers as the Norwegian one, and the way to their English profiles", [links(talk), links(nbTalk)]);

    // ── n8 ── with the films and the panel's script built, whatever this machine has
    const built = fs.mkdtempSync(path.join(os.tmpdir(), "rfb-engelsk-v2-"));
    const entries = Object.fromEntries(["forside.js", "profil.js", "veien.js", ...["kjopere", "produsenter"].flatMap((f) => ["bred", "hoy"].flatMap((s) => [`film-${f}-${s}.mp4`, `film-${f}-${s}.webp`]))].map((n) => [n.replace(/\.js$/, ""), n.replace(/(\.\w+)$/, "-AAAA1111$1")]));
    fs.writeFileSync(path.join(built, "manifest.json"), JSON.stringify({ entries, files: {} }));
    files.__setKart3dDirForTesting(built);
    try {
      const FILM_OR_PANEL = /class="v3-kino"|<video|id="pf2-veien"/;
      const HAVE_THEM = ["", "/for-produsenter", "/produsent/mjosa-mat"];
      const has = async (prefix: string): Promise<boolean[]> => { const r: boolean[] = []; for (const p of HAVE_THEM) r.push(FILM_OR_PANEL.test(middle((await get(prefix + p || "/")).html))); return r; };
      const [inEnglish, inNorwegian] = [await has("/en"), await has("")];
      ok(inEnglish.join() === "false,false,false", "n8a: no film and no panel of «Veien dit» in English", inEnglish);
      ok(inNorwegian.join() === "true,true,true", "n8b: the Norwegian pages have them", inNorwegian);
    } finally {
      files.__setKart3dDirForTesting(null);
      fs.rmSync(built, { recursive: true, force: true });
    }

    // ── n9 ── the registry's rows are shared for a minute by everyone who asks
    const TOTEN = ids["Toten Frukt"], IN_ENGLISH = "Toten Frukt sells apples and pears from its own farm.";
    db.prepare("INSERT OR IGNORE INTO agent_salgskanal (agent_id, category_slug, source) VALUES (?, 'gardsbutikk', 'manual')").run(TOTEN);
    db.prepare("UPDATE agents SET is_verified = 1, trust_score = 0.95 WHERE id = ?").run(TOTEN);
    for (const newPages of [true, false]) {
      for (const k of [...PAGES_ON, "RFB_FORSIDE_V2_ENABLED"]) setEnv(k, newPages ? "1" : null);
      marketplaceRegistry.invalidateCache();
      const lists = ["/hamar", "/innlandet", "/kategori/gardsbutikk", "/verifisert-av-eier", "/sok?q=epler", ...(newPages ? [] : ["/", "/produsent/mjosa-mat", "/produsent/toten-frukts"])];
      // The front page shows the last conversations, and a search makes one.
      const same = (h: string): string => settled(h).replace(/\/samtale\/[\da-f-]{36}/g, "/samtale/");
      const [rows, norwegian] = [marketplaceRegistry.getActiveAgents(), await all(lists)];
      const rowsBefore = JSON.stringify(rows);
      const shownInEnglish = await all(lists.map((p) => (p === "/" ? "/en" : `/en${p}`)));
      const again = await all(lists);
      const which = newPages ? "new look" : "old look";
      ok(Object.values(shownInEnglish).every((a) => a.html.includes(IN_ENGLISH)), `n9a: ${which}: every kind of list shows the published translation on the English page`, Object.keys(shownInEnglish).filter((p) => !shownInEnglish[p].html.includes(IN_ENGLISH)));
      const asNorwegian = Object.keys(shownInEnglish).filter((p) => new RegExp(`lang="nb"[^>]*>\\s*${IN_ENGLISH}`).test(shownInEnglish[p].html));
      if (newPages) ok(asNorwegian.length === 0, "n9d: new look: and does not mark it as Norwegian", asNorwegian);
      ok(rows === marketplaceRegistry.getActiveAgents() && JSON.stringify(rows) === rowsBefore, `n9b: ${which}: and leaves the producers everyone shares as they were`, rows.find((a) => a.id === TOTEN)?.description);
      ok(lists.every((p) => !again[p].html.includes(IN_ENGLISH) && same(again[p].html) === same(norwegian[p].html)), `n9c: ${which}: so the Norwegian page is the same after a visit to the English one`, lists.filter((p) => again[p].html.includes(IN_ENGLISH) || same(again[p].html) !== same(norwegian[p].html)));
    }
  } catch (err) {
    failed++;
    failures.push(`uncaught: ${err instanceof Error ? err.stack : String(err)}`);
    if (log) console.info(err);
  } finally {
    if (server) await new Promise((r) => (server as http.Server).close(r));
    geocoding.__setGeocodingFetchForTesting();
    geocoding.__clearGeocodeCacheForTesting();
    corridor.__clearRouteCacheForTesting();
    kart.__resetMapPointsForTesting();
    for (const k of ENV_KEYS) { const v = prevEnv[k]; if (v === undefined) delete env[k]; else env[k] = v; }
    __setDbForTesting(prevDb as any);
    (require("../services/marketplace-registry") as any).marketplaceRegistry.invalidateCache?.();
    db.close();
    console.log = prevLog;
    console.error = prevError;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbEngelskV2Tests({ log: true }).then((r) => {
    console.log(`\nrfb-engelsk-v2: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
