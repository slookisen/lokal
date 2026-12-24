/**
 * rfb-lister-v2.test.ts — A2A dev-request
 * 2026-12-24-rfb-nye-undersider-kart-og-profiler, S4: the pages with a list of
 * producers (search, place, sales channel, goods in a place, «Verifisert av
 * eier») in the look of the new pages.
 *
 *   l1  switch off: every page as before; /en and /sv the same with it on.
 *   l2  switch on: title, description, addresses, robots and structured data are the same.
 *   l3  the same producers in the same order, and everything their cards said is in the
 *       rows, in the HTML and visible without script.
 *   l4  only a producer the map has a light for is told to the script; one whose owner
 *       shows only the place is in the list without a light.
 *   l5  the search says what it said about itself, and «Nær meg» sends the position rounded.
 *   l6  no code in the tags; a name is text, never markup.
 *   l7  the kinds to choose between, and the folding, as the page's own script does it.
 *   l8  the picture of the goods.
 *   l9  the parts a page is made of: the map and its buttons, the form, the ways back, the questions.
 *   l10 what a producer can store (long texts, markup, odd kinds of goods) breaks no list.
 *
 * Exported runRfbListerV2Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-lister-v2.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const ENV_KEYS = [
  "RFB_FORSIDE_V2_ENABLED", "RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_KARTKORT_ENABLED", "RFB_PROFIL_V2_ENABLED", "RFB_LISTER_V2_ENABLED", "RFB_MAT_LANDING_ENABLED",
  "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH",
];
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";


/** The text of a piece of HTML: no script or style, the codes as letters, one space between words. */
function read(html: string): string {
  return html.replace(/<head[\s\S]*?<\/head>|<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ")
    .replace(/&#(x?)([\da-f]+);/gi, (_, x, n) => String.fromCodePoint(parseInt(n, x ? 16 : 10))).replace(/&middot;/g, "·").replace(/&rarr;/g, "→").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

/** The parts of the page machines read: title, description, addresses, robots and the structured data. */
const forMachines = (html: string): string[] => html.match(/<title>[\s\S]*?<\/title>|<meta [^>]*>|<link rel="(?:canonical|alternate)"[^>]*>|<script type="application\/ld\+json">[\s\S]*?<\/script>/g) ?? [];

/** The cards of the look from before, and the rows of the new one. */
const cards = (html: string): string[] => html.match(/<a href="[^"]*" class="pc">[\s\S]*?<\/a>/g) ?? [];
const rows = (html: string): string[] => html.match(/<li class="li2-rad"[\s\S]*?<\/li>/g) ?? [];
const links = (parts: string[]): string[] => parts.map((p) => /href="([^"]*)"/.exec(p)![1]);

/** Words wall to wall across tags that make no space of their own («1<b>Aker»): one word for whoever reads only the text. */
export const glued = (html: string): string[] => [...(/<main[\s\S]*<\/main>/.exec(html)?.[0] ?? "").replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "")
  .matchAll(/([^\s<>]{1,20})((?:<\/?(?:a|b|i|em|small|span|strong|button)\b[^>]*>){2,})(?=([^\s<>]{1,20}))/g)].filter((m) => /[\p{L}\d)]$/u.test(m[1]) && /^[\p{L}\d(]/u.test(m[3])).map((m) => `${m[1]}|${m[3]}`);

/**
 * With the database as it is now, in a new handle: every copy of the registry forgets the producers it remembers. In the
 * full run the pages can hold another copy than the test, and invalidateCache() reaches only the test's own.
 */
export async function afresh<T>(db: Database.Database, read: () => Promise<T>): Promise<T> {
  const copy = new Database(db.serialize());
  const { __resetMapPointsForTesting } = require("../services/rfb-kart") as typeof import("../services/rfb-kart");
  __setDbForTesting(copy as any);
  __resetMapPointsForTesting();
  try { return await read(); } finally {
    __setDbForTesting(db as any);
    __resetMapPointsForTesting();
    copy.close();
  }
}

export async function runRfbListerV2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 700)}`}`;
      failures.push(msg);
      if (log) console.info(`  ${msg}`);
    }
  };

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const prevDb = __peekDbForTesting();
  const prevLog = console.log;
  const prevError = console.error;
  const filer = require("../services/rfb-kart-filer") as typeof import("../services/rfb-kart-filer");
  const files = path.join(os.tmpdir(), `rfb-lister-${process.pid}-${Math.random().toString(36).slice(2)}`);
  filer.__setKart3dDirForTesting(files); // not built, until l8
  const db = new Database(":memory:");
  const kart = require("../services/rfb-kart") as typeof import("../services/rfb-kart");
  const enforce = require("../owner-features/enforce") as typeof import("../owner-features/enforce");
  const geocoding = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const { LISTE_TEKST } = require("./rfb-undersider-tekster") as typeof import("./rfb-undersider-tekster");
  let server: http.Server | null = null;
  try {
    for (const k of ENV_KEYS) setEnv(k, null);
    env.DENTAL_DB_PATH = prevEnv.DENTAL_DB_PATH ?? ":memory:";
    env.EXPERIENCES_DB_PATH = prevEnv.EXPERIENCES_DB_PATH ?? ":memory:";
    env.RFB_FORSIDE_V2_ENABLED = "1"; // as in production
    env.RFB_MAT_LANDING_ENABLED = "1";
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    kart.__resetMapPointsForTesting();
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    geocoding.__clearGeocodeCacheForTesting();
    geocoding.__setGeocodingFetchForTesting((async () => new Response('{"navn":[],"kommuner":[],"adresser":[]}', { status: 200, headers: { "content-type": "application/json" } })) as any);

    // ── The producers ──
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const ids = new Map<string, string>();
    const mk = (name: string, city: string, at: [number, number] | null, categories: string[], knowledge: Record<string, unknown> = {}, precision: string | null = "address"): void => {
      const a = (marketplaceRegistry as any).register({
        name, description: `${name} selger mat fra egen gård.`, provider: name, contactEmail: "x@example.invalid", url: "https://x.example.invalid", role: "producer",
        location: { lat: at?.[0] ?? 60, lng: at?.[1] ?? 10, city }, categories, tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      db.prepare("UPDATE agents SET trust_score = 0.5, geo_precision = ? WHERE id = ?").run(precision, a.id);
      if (!at) db.prepare("UPDATE agents SET lat = NULL, lng = NULL WHERE id = ?").run(a.id);
      knowledgeService.upsertKnowledge(a.id, knowledge as any);
      ids.set(name, a.id);
    };
    const NAMES = "Aker Bjørk Dal Eng Fjell Gran Haug Isdam Juv Kvern Li Myr Nes Os".split(" ");
    NAMES.forEach((name, n) => mk(`${name} gård — Hamar`, "Hamar", [60.79 + n / 1000, 11.07 + n / 700], n % 2 ? ["dairy", "honey", "eggs", "berries"] : ["dairy", "meat"], { about: `På ${name} gård ved Mjøsa lager vi ost av melk fra egne kyr, og du kan kjøpe den rett fra ysteriet hele året.`, address: `Gardsvegen ${n + 1}` }));
    mk('Ost & <b>Venner</b> "AS"', "Hamar", [60.81, 11.09], ["dairy"], { about: "Vi <i>elsker</i> ost & brød, og lager begge deler i det gamle meieriet midt i byen hver eneste dag." });
    mk("Bygårda", "Hamar", [60.82, 11.1], ["dairy"], {}, "city_centroid");
    mk("Uten plass", "Hamar", null, ["dairy"], {});
    mk("Fjordgården", "Bergen", [60.39, 5.32], ["fish"], { address: "Fjordvegen 1" });
    db.prepare("UPDATE agents SET is_verified = 1 WHERE id IN (?, ?)").run(ids.get("Aker gård — Hamar"), ids.get("Dal gård — Hamar"));
    for (const name of ["Aker gård — Hamar", "Fjordgården"]) db.prepare("INSERT INTO agent_salgskanal (agent_id, category_slug) VALUES (?, 'gardsbutikk')").run(ids.get(name));
    (marketplaceRegistry as any).invalidateCache?.();

    const app = express();
    app.use((req: any, _res, next) => {
      const lang = /^\/(en|sv)(?=\/)/.exec(req.url);
      req.lang = lang?.[1] ?? "no";
      if (lang) req.url = req.url.slice(3);
      next();
    });
    app.use((require("./rfb-kart") as typeof import("./rfb-kart")).default as any);
    app.use((require("./seo") as typeof import("./seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (p: string, host = "rettfrabonden.com") => new Promise<Answer>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: p, agent: false, headers: { "User-Agent": CHROME, Host: host } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on("error", reject);
    });
    const html = async (p: string): Promise<string> => String((await get(p)).body);

    const at = (n: number) => `/sok?lat=60.79&lng=11.07&radius=${n}`;
    const PAGES = ["/hamar", "/sok", "/sok?q=ost", "/sok?q=ost%20i%20hamar", at(30), "/sok?q=n%C3%A6r%20meg%20ost", "/sok?q=xyzzyost", "/sok?q=ost%20i%20berlin", "/kategori", "/kategori/gardsbutikk", "/kategori/selvplukk", "/verifisert-av-eier", "/mat/meieri/hamar"];
    const all = async (lang = "") => Object.fromEntries(await Promise.all(PAGES.map(async (p) => { const a = await get(lang + p); return [p, { status: a.status, html: String(a.body).replace(/nonce="[^"]*"/g, "") }]; })));
    const off = await all();
    const [enOff, svOff] = [await all("/en"), await all("/sv")];
    setEnv("RFB_LISTER_V2_ENABLED", "1");
    const on = await all();
    const [enOn, svOn] = [await all("/en"), await all("/sv")];

    // ── l1 ──
    ok(PAGES.every((p) => off[p].status === 200 && on[p].status === 200), "l1a: every page answers", PAGES.map((p) => [p, off[p].status, on[p].status]));
    ok(PAGES.every((p) => !/li2|v3-scene|kart3d/.test(off[p].html)), "l1b: off: nothing of the new look", PAGES.filter((p) => /li2|v3-scene|kart3d/.test(off[p].html)));
    ok(PAGES.every((p) => on[p].html.includes('class="v3 li2"')), "l1c: on: the new look on every one of them", PAGES.filter((p) => !on[p].html.includes('class="v3 li2"')));
    ok(PAGES.every((p) => enOff[p].html === enOn[p].html && svOff[p].html === svOn[p].html), "l1d: English and Swedish are the same with the switch on", PAGES.filter((p) => enOff[p].html !== enOn[p].html || svOff[p].html !== svOn[p].html));

    // ── l2 ──
    const head = (h: string): string => JSON.stringify(forMachines(h));
    ok(PAGES.every((p) => head(on[p].html) === head(off[p].html) && forMachines(on[p].html).length > 8), "l2a: title, description, addresses, robots and structured data are the same", PAGES.filter((p) => head(on[p].html) !== head(off[p].html)));

    // ── l3 ──
    ok(rows(on["/hamar"].html).length === 16 && rows(on["/kategori/gardsbutikk"].html).length === 2 && rows(on["/verifisert-av-eier"].html).length === 2 && rows(on["/mat/meieri/hamar"].html).length >= 16 && rows(on["/sok?q=ost"].html).length >= 14,
      "l3a: the lists have their producers", PAGES.map((p) => [p, rows(on[p].html).length]));
    ok(PAGES.every((p) => JSON.stringify(links(rows(on[p].html))) === JSON.stringify(links(cards(off[p].html)))), "l3b: the same producers in the same order, each a link to its profile", PAGES.filter((p) => links(rows(on[p].html)).join() !== links(cards(off[p].html)).join()));
    const lost = PAGES.flatMap((p) => cards(off[p].html).flatMap((card, n) => {
      const said = read(rows(on[p].html)[n]);
      return card.split(/<[^>]+>/).map((l) => read(l).replace(/[\p{Extended_Pictographic}\uFE0F✓→]/gu, "").trim()).filter((l) => l && l !== "Se profil" && !said.includes(l)).map((l) => [p, n, l]);
    }));
    ok(lost.length === 0, "l3c: all a card said is in its row: name, place, distance, «Verifisert av eier», the text, the kinds of goods", lost.slice(0, 5));
    ok(PAGES.every((p) => !/<li class="li2-rad"[^>]*\bhidden/.test(on[p].html)), "l3d: every row is visible without script");
    ok(on[at(30)].html.includes(" km") && /<span translate="no">Hamar &middot; \d/.test(on[at(30)].html), "l3e: with a position the rows say how far away");
    const words = (h: string): string => read(h.replace(/<footer[\s\S]*<\/footer>|<nav[\s\S]*?<\/nav>/g, " "));
    const place = words(on["/hamar"].html);
    ok(["Lokal mat i Hamar", "16 lokale matprodusenter i Hamar -området.", "Populære kategorier her er meieri", "2 av produsentene er verifiserte", "Ofte stilte spørsmål"].every((t) => place.includes(t)), "l3f: a place's page has its own words and its questions", place.slice(0, 400));
    ok(words(on["/mat/meieri/hamar"].html).includes("fra lokale produsenter i Hamar") && on["/mat/meieri/hamar"].html.includes('<a href="/hamar">Alle lokale produsenter i'), "l3g: goods in a place: the heading, and the way to the place");
    ok(["Gårdsbutikk", "2 produsenter"].every((t) => words(on["/kategori"].html).includes(t)) && [...on["/kategori"].html.matchAll(/href="(\/kategori\/[a-z-]+)"/g)].length === [...off["/kategori"].html.matchAll(/href="(\/kategori\/[a-z-]+)"/g)].length, "l3h: the sales channels, each with its number and its link");
    ok(words(on["/kategori/selvplukk"].html).includes("Ingen produsenter her ennå"), "l3i: a channel without producers says so");

    // ── l4 ──
    const idsIn = (h: string): string[] => [...h.matchAll(/<li class="li2-rad" data-id="([^"]+)"/g)].map((m) => m[1]);
    ok(rows(on["/sok?q=ost"].html).length === 17 && idsIn(on["/sok?q=ost"].html).length === 16 && !idsIn(on["/sok?q=ost"].html).includes(ids.get("Uten plass")!), "l4a: a producer without a place is in the list, without a light", idsIn(on["/sok?q=ost"].html).length);
    {
      const { OWNER_FEATURE_REGISTRY } = require("../owner-features/registry") as typeof import("../owner-features/registry");
      const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
      const id = ids.get("Bjørk gård — Hamar")!;
      const live = OWNER_FEATURE_REGISTRY.map((e) => (e.key === "contact.address" ? { ...e, status: "live" as const } : e));
      setEnv("OWNER_FEATURES_ENFORCE", "1");
      setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", `rfb:${id}`);
      enforce.__setEnforceRegistryForTesting(live);
      try {
        setOwnerFeatureValue("rfb", id, "contact.address", "place", { actor: "owner" }, { db, registry: live });
        kart.__resetMapPointsForTesting();
        const hidden = await html("/hamar");
        ok(rows(hidden).length === 16 && !hidden.includes(id) && hidden.includes('href="/produsent/bjork-gard-hamar"'), "l4b: one whose owner shows only the place too");
      } finally {
        enforce.__setEnforceRegistryForTesting(null);
        setEnv("OWNER_FEATURES_ENFORCE", null);
        setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", null);
        kart.__resetMapPointsForTesting();
      }
    }
    const data = JSON.parse(/<script type="application\/json" id="li2-data">([\s\S]*?)<\/script>/.exec(on["/hamar"].html)![1]);
    ok(data.alle === true && data.adresser.punkter === "/api/kart/rfb" && !/Gardsvegen|@|Hamar/.test(JSON.stringify(data)), "l4c: the script is told addresses and words, nothing about the producers", data);
    ok(JSON.parse(/id="li2-data">([\s\S]*?)<\/script>/.exec(on["/sok?q=ost"].html)![1]).alle === false, "l4d: a search shows its best hits, a place all of them");
    ok((await get("/api/kart/rfb")).status === 200, "l4e: the map answers while only the lists are on");

    // ── l5 ──
    const text = (p: string): string => words(on[p].html);
    ok(text("/sok?q=ost%20i%20berlin").includes(read(/id="searchNullNote"[^>]*>([^<]+)/.exec(off["/sok?q=ost%20i%20berlin"].html)![1])) && text("/sok?q=xyzzyost").includes(read(/id="searchNullNote"[^>]*>([^<]+)/.exec(off["/sok?q=xyzzyost"].html)![1])), "l5a: an empty search says why, in the same words");
    ok(/data-needs-location="1"/.test(on["/sok?q=n%C3%A6r%20meg%20ost"].html) && text("/sok?q=n%C3%A6r%20meg%20ost").includes("For å vise hva som er nær deg trenger vi posisjonen din"), "l5b: a search for «nær meg» asks for the position, and lights the button");
    const notes = (h: string, look: RegExp): string[] => [...h.matchAll(look)].map((m) => read(m[1]).replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "").replace(/\s+/g, " ").trim());
    ok(PAGES.filter((p) => p.startsWith("/sok?")).every((p) => { const was = notes(off[p].html, /<p (?:id="\w+Note" )?style="color:var\(--g[57]00[^>]*>([\s\S]*?)<\/p>/g); const now = text(p); return was.every((w) => now.includes(w)); }), "l5c: every note about the search is there", PAGES.filter((p) => p.startsWith("/sok?")).flatMap((p) => notes(off[p].html, /<p (?:id="\w+Note" )?style="color:var\(--g[57]00[^>]*>([\s\S]*?)<\/p>/g).filter((w) => !text(p).includes(w)).map((w) => [p, w, text(p).slice(0, 300)])));
    const far = "/sok?q=ost&lat=70.66&lng=23.68&radius=10";
    setEnv("RFB_LISTER_V2_ENABLED", null);
    const farOff = await html(far);
    setEnv("RFB_LISTER_V2_ENABLED", "1");
    const farOn = await html(far);
    ok(/id="geoRelaxedNote"/.test(farOff) && notes(farOff, /id="geoRelaxedNote"[^>]*>([\s\S]*?)<\/p>/g)[0] === notes(farOn, /id="geoRelaxedNote"[^>]*>([\s\S]*?)<\/p>/g)[0], "l5d: also when it had to look in all of Norway");
    ok(/<option value="10" selected>10 km/.test(farOn) && /<option value="17" selected>17 km/.test(await html(at(17))), "l5e: the distance that was asked for is the one that is chosen");
    ok(/name="radius" id="radiusSelect" form="li2-sok"/.test(farOn) && /latitude\.toFixed\(3\)/.test(farOn) && !/latitude(?!\.toFixed)/.test(farOn), "l5f: the distance goes with the search, and the position is sent to about 100 metres");
    const link = /<a href="([^"]+)">Vis hele Norge<\/a>/.exec(on[at(30)].html)?.[1].replace(/&amp;/g, "&") ?? "";
    ok(new URLSearchParams(link.split("?")[1]).get("heleNorge") === "true" && new URLSearchParams(link.split("?")[1]).get("lat") === "60.79", "l5g: and the way to all of Norway keeps the position", link);

    // ── l6 ──
    ok(PAGES.every((p) => !/ on(?:error|click|load|submit|change)=/.test(on[p].html.replace(/<script[\s\S]*?<\/script>/g, ""))), "l6a: no code in the tags: the site's rules stop it");
    ok(!on["/hamar"].html.includes("<b>Venner</b>") && read(rows(on["/hamar"].html).find((r) => r.includes("Venner"))!).includes('Ost & <b>Venner</b> "AS"'), "l6b: a name is text");
    const evil = await html('/sok?q=%22%3E%3Cimg%20src%3Dx%3E%3C%2Fscript%3E');
    ok(!evil.includes("<img src=x>") && !/"><img src=x/.test(evil), "l6c: and so is what was searched for");

    // ── l7: the page's own script, on a page of plain objects ──
    const source = /<script>(\s*\(function \(\) \{\s*var list = [\s\S]*?)<\/script>/.exec(on["/hamar"].html)![1];
    const buttons = [...on["/hamar"].html.matchAll(/<button type="button" aria-pressed="(\w+)" data-slag="([^"]*)">([^<]+)<small>(\d+)/g)].map((m) => ({ key: m[2], label: m[3].trim(), n: Number(m[4]) }));
    ok(buttons.map((b) => `${b.label} ${b.n}`).join() === "Alle 16,Bær 7,Egg 7,Honning 7,Kjøtt 7", "l7a: the kinds that tell producers apart, with their numbers; not the one everybody has", buttons);
    ok(read(on["/hamar"].html).includes("Alle 16") && on["/hamar"].html.includes(`aria-label="${LISTE_TEKST.visBare}"`) && on["/hamar"].html.includes(`data-tekst="${LISTE_TEKST.visFlere}"`), "l7b: in the words on the list");
    const play = (state: unknown) => {
      const element = (attributes: Record<string, string>, extra: Record<string, unknown> = {}): any => ({
        attributes, hidden: "hidden" in attributes, listeners: {} as Record<string, (e: any) => void>, textContent: "",
        getAttribute(k: string) { return this.attributes[k] ?? null; }, setAttribute(k: string, v: string) { this.attributes[k] = v; if (k === "hidden") this.hidden = true; }, removeAttribute(k: string) { delete this.attributes[k]; if (k === "hidden") this.hidden = false; },
        addEventListener(k: string, f: (e: any) => void) { this.listeners[k] = f; }, dispatchEvent() { changes++; }, ...extra,
      });
      let changes = 0;
      const focused: number[] = [];
      const list = rows(on["/hamar"].html).map((r, n) => {
        const number = element({});
        const said = [...r.matchAll(/<span( hidden)?>([^<]+)<\/span>/g)].map((m) => Object.assign(element({}), { textContent: m[2] }));
        const li: any = element({ "data-slag": /data-slag="([^"]*)"/.exec(r)![1] }, { number, said, querySelector: (q: string) => (q === "a" ? { focus: () => focused.push(n) } : number), querySelectorAll: () => said });
        li.closest = () => li;
        return li;
      });
      const byId: Record<string, any> = {
        "li2-rader": element({}, { children: list }), "li2-flere": element({ "data-tekst": LISTE_TEKST.visFlere }), "li2-lyd": element({}),
        "li2-filter": element({ hidden: "" }, { children: buttons.map((b) => { const e: any = element({ "data-slag": b.key }); e.closest = () => e; return e; }) }),
      };
      const history = { state, replaceState(s: unknown) { this.state = s; } };
      vm.runInNewContext(source, { document: { getElementById: (id: string) => byId[id] }, history, CustomEvent: class { constructor(public type: string) {} } }); // no setTimeout: the browser goes to the hit at once
      const seenRows = () => list.map((li, n) => (li.attributes.hidden === undefined ? n + 1 : 0)).filter(Boolean);
      return { list, byId, history, focused, seenRows, changes: () => changes, press: (key: string) => byId["li2-filter"].listeners.click({ target: byId["li2-filter"].children.find((c: any) => c.attributes["data-slag"] === key) }) };
    };
    const page = play(null);
    ok(page.seenRows().length === 12 && page.list[12].attributes.hidden === "until-found" && page.byId["li2-flere"].textContent === "Vis 4 til" && !page.byId["li2-flere"].hidden && page.byId["li2-filter"].hidden === false, "l7c: twelve rows are open, the rest can still be found in the page, and the button says how many", [page.seenRows().length, page.byId["li2-flere"].textContent]);
    page.byId["li2-flere"].listeners.click({});
    ok(page.seenRows().length === 16 && page.focused.join() === "12" && page.byId["li2-flere"].hidden === true && page.changes() === 1, "l7d: «Vis 4 til» opens them and goes to the first new one");
    page.press("honning");
    const open = page.list.filter((li) => li.attributes.hidden === undefined);
    ok(open.length === 7 && open.every((li, n) => li.number.textContent === n + 1 && li.said.some((s: any) => s.textContent === "Honning" && !s.hidden)) && page.list.filter((li) => li.attributes.hidden === "").length === 9 && page.byId["li2-lyd"].textContent === "7 produsenter", "l7e: one kind: its producers, numbered anew, and it is said aloud", [open.length, page.byId["li2-lyd"].textContent]);
    page.press("bær");
    ok(page.list.filter((li) => li.attributes.hidden === undefined).every((li) => li.said.some((s: any) => s.textContent === "Bær" && !s.hidden)), "l7f: a kind the row has no room for is shown when it is the one chosen");
    const back = play((page.history as any).state);
    ok(back.seenRows().join() === page.seenRows().join() && back.byId["li2-filter"].children.find((c: any) => c.attributes["data-slag"] === "bær").attributes["aria-pressed"] === "true", "l7g: Back finds the list as it was");
    const found = play({ kart: true });
    found.byId["li2-rader"].listeners.beforematch({ target: found.list[14] });
    ok(found.seenRows().length === 15 && (found.history as any).state.kart === true, "l7h: the browser's own search opens the list as far as the hit, and other things kept for Back are left alone");
    ok(play({ li2: { open: 36, kind: "finnes-ikke" } }).seenRows().length === 16 && play({ li2: { open: 16, kind: "" } }).seenRows().length === 16, "l7j: Back finds as many rows open, and a kind that is gone is all kinds");
    ok(/<li class="li2-rad"(?: data-id="[^"]+")? data-slag="ost-og-meieri kjøtt"|data-slag="meieri kjøtt"/.test(on["/hamar"].html) && rows(on["/hamar"].html).every((r, n) => r.includes(`<i class="li2-nr" aria-hidden="true">${n + 1}</i>`)) && /id="li2-filter"[^>]* hidden>/.test(on["/hamar"].html) && on["/hamar"].html.includes('id="li2-lyd" role="status"'), "l7k: the rows are numbered and know their kinds, and the choice is out of sight until the script is there", rows(on["/hamar"].html)[0]);
    ok(!rows(on["/kategori/gardsbutikk"].html).length || !on["/kategori/gardsbutikk"].html.includes('id="li2-filter"'), "l7i: two producers need no choice of kind");

    // ── l8: the picture of the goods ──
    ok(PAGES.every((p) => !on[p].html.includes("li2-vare\"")), "l8a: no picture while the files are not built");
    fs.mkdirSync(files);
    fs.writeFileSync(path.join(files, "manifest.json"), JSON.stringify({ entries: { "vare-meieri.webp": "vare-meieri-aaaa1111.webp" }, files: {} }));
    filer.__setKart3dDirForTesting(files);
    const pictured = async (p: string): Promise<string[]> => (await html(p)).match(/<div class="li2-vare">[\s\S]*?<\/div>/g) ?? [];
    for (const p of ["/sok?q=ost", "/sok?q=ost%20i%20hamar", "/mat/meieri/hamar"]) {
      const said = await pictured(p);
      ok(said.length === 1 && said[0].includes('src="/kart3d/vare-meieri-aaaa1111.webp" alt=""') && read(said[0]).trim() === LISTE_TEKST.illustrasjon, `l8b: ${p} is about one kind of goods: its picture, which says that it is a drawing`, said);
    }
    for (const p of ["/hamar", "/sok", "/sok?q=honning", "/sok?q=ost%20og%20honning", "/sok?q=xyzzyost", "/kategori", "/kategori/gardsbutikk"]) ok((await pictured(p)).length === 0, `l8c: ${p}: several kinds, none, or one without a picture: no picture`);

    // ── l9: the parts ──
    fs.writeFileSync(path.join(files, "manifest.json"), JSON.stringify({ entries: { liste: "liste-bbbb2222.js", "vare-meieri.webp": "vare-meieri-aaaa1111.webp" }, files: {} }));
    filer.__setKart3dDirForTesting(files);
    setEnv("RFB_KARTKORT_ENABLED", "1");
    const full = await all();
    setEnv("RFB_KARTKORT_ENABLED", null);
    ok(PAGES.every((p) => ['<script type="module" src="/kart3d/liste-bbbb2222.js"></script>', 'id="v3-stans" hidden', 'id="v3-utforsk" hidden', 'id="li2-kart"', "<canvas hidden>"].every((part) => full[p].html.includes(part)) && !on[p].html.includes("v3-utforsk")), "l9a: the map, its stop button, and with the cards on the way to the whole map");
    ok(PAGES.every((p) => [full, on].every((look) => /\.kl-lag > \* \{ position: absolute;/.test(look[p].html) && look[p].html.includes(".li2-rad a {"))) && !on["/hamar"].html.includes(".kl-kort {"), "l9b: the numbers of the rows have their place on the map with and without the cards");
    ok(/@media \(max-width: 899px\)[\s\S]*?\.li2-ord \{ position: relative; z-index: 1; \} \.li2-kart > button \{ z-index: 2; \}/.test(on["/sok"].html), "l9c: on a phone the page's words lie over the map, or no finger reaches the search field");
    const form = /<form class="v3-form li2-sok"[\s\S]*?<\/form>/.exec(on["/sok?q=ost%20i%20hamar"].html)?.[0] ?? "";
    ok(/action="\/sok" method="GET"/.test(form) && /<input type="search" name="q" value="ost i hamar" [^>]*aria-label="Søk"/.test(form) && /<button type="submit">Søk<\/button>/.test(form) && /<button type="button" id="geoBtn" hidden>[^<]{4,}<\/button>/.test(on["/sok?q=ost"].html) && /button\.hidden = false;/.test(on["/sok?q=ost"].html), "l9d: the search field with what was asked for, and «Nær meg» where the browser knows the position", form);
    const back2 = (p: string) => /<div class="li2-sti">([\s\S]*?)<\/div>/.exec(on[p].html)?.[1] ?? "";
    ok(PAGES.every((p) => /^<a href="\/">Hjem<\/a>/.test(back2(p))) && back2("/mat/meieri/hamar").includes('<a href="/hamar">Hamar</a>') && back2("/kategori/gardsbutikk").includes('<a href="/kategori">'), "l9e: the way back stands on every page", PAGES.map((p) => back2(p).slice(0, 160)));
    const asked = (h: string) => [...h.matchAll(/<div class="faq-item"[\s\S]*?<\/h3>/g)].map((m) => read(m[0]));
    ok(PAGES.every((p) => asked(on[p].html).join() === asked(off[p].html).join()) && asked(on["/mat/meieri/hamar"].html).length > 1 && asked(on["/hamar"].html).length > 1, "l9f: the questions and answers of the page", PAGES.map((p) => [p, asked(on[p].html).length]));
    ok(PAGES.every((p) => /<p class="li2-kilde">[^<]{10,}<\/p>/.test(on[p].html)), "l9g: who made the map is said on every page");
    ok(/<h1[^>]*>[\s\S]*?<small>[^<]*\d/.test(on["/sok?q=ost"].html) && words(on["/kategori/gardsbutikk"].html).includes(words(off["/kategori/gardsbutikk"].html).match(/Gårdsbutikk[^.]{0,20} [^.]+\./)?.[0].split(" ").slice(-4).join(" ") ?? "?"), "l9h: how many the search found, and what a sales channel is");
    ok(PAGES.every((p) => glued(on[p].html).length === 0), "l9i: no two words run together for whoever reads only the text", PAGES.flatMap((p) => glued(on[p].html).slice(0, 3)));

    // ── l10: what a producer can store ──
    const odd = 'Rar <i>gård</i> — <u>Hamar</u>';
    const cut = `${"Vi lager ost av melk fra egne kyr, og selger den rett fra ysteriet hver lørdag hele året rundt. ".repeat(2).slice(0, 166)}hån`;
    const phoned = `${"Vi lager ost av melk fra egne kyr, og selger den rett fra ysteriet hver lørdag. ".repeat(2)}Telefon: 47657465`;
    mk(odd, "Hamar", [60.83, 11.12], ["dairy"], { about: "- ".repeat(20_000) });
    mk("Halv gård", "Hamar", [60.84, 11.13], ["dairy"], { about: cut });
    mk("Ringe gård", "Hamar", [60.85, 11.14], ["dairy"], { about: phoned });
    mk(`Lang${"e".repeat(230)}gård`, "Hamar", [60.86, 11.15], ["dairy"], {});
    db.prepare("UPDATE agents SET categories = ? WHERE id = ?").run('["dairy","__proto__","constructor",7,"",null,"<b>x</b>"]', ids.get(odd));
    const from = Date.now();
    const hard = Object.fromEntries(await afresh(db, () => Promise.all(["/hamar", "/sok?q=ost%20i%20hamar", "/mat/meieri/hamar", "/sok?q=%24%26%20%24%24%20ost"].map(async (p) => { const a = await get(p); return [p, { status: a.status, html: String(a.body) }]; }))));
    ok(Object.values(hard).every((a) => a.status === 200) && Date.now() - from < 5000, "l10a: the lists answer, and in time", [Object.values(hard).map((a) => a.status), Date.now() - from]);
    const rar = rows(hard["/hamar"].html).find((r) => r.includes("Rar ")) ?? "";
    ok(rows(hard["/hamar"].html).length === 20 && read(rar).includes(odd) && read(rar).includes("__proto__ constructor") && !/<(?:i|u|b)>/.test(rar) && !hard["/hamar"].html.includes("<b>x</b>"), "l10b: a name and a kind of goods are text, all of them", rar.slice(0, 900));
    const said = (n: string) => read(rows(hard["/hamar"].html).find((r) => r.includes(n)) ?? "");
    ok(said("Halv gård").includes(`${cut}…`) && said("Ringe gård").includes(phoned) && !said("Ringe gård").includes(`${phoned}…`), "l10c: a text that was cut stands to its last letter and says that there is more; a telephone number is whole", [said("Halv gård"), said("Ringe gård")]);
    ok(read(/<h1[\s\S]*?<\/h1>/.exec(hard["/sok?q=%24%26%20%24%24%20ost"].html)![0]).includes("$& $$ ost"), "l10d: what was searched for stands as it was written", /<h1[\s\S]*?<\/h1>/.exec(hard["/sok?q=%24%26%20%24%24%20ost"].html)?.[0]);
    ok(/\.li2 \{ overflow-wrap: anywhere;/.test(hard["/hamar"].html), "l10e: a word longer than the window is broken");
    const { catLabel } = require("./seo") as typeof import("./seo");
    ok((["no", "en", "sv"] as const).every((l) => ["__proto__", "constructor", "toString"].every((c) => typeof catLabel(c, l) === "string")) && catLabel("dairy", "no") === "Meieri" && catLabel("dairy", "en") !== "Meieri", "l10f: a kind of goods is always a word");
  } catch (e) {
    ok(false, "the list tests threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    console.error = prevError;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    enforce.__setEnforceRegistryForTesting(null);
    geocoding.__setGeocodingFetchForTesting();
    geocoding.__clearGeocodeCacheForTesting();
    kart.__resetMapPointsForTesting();
    filer.__setKart3dDirForTesting(null);
    fs.rmSync(files, { recursive: true, force: true });
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    __setDbForTesting(prevDb as any);
    (require("../services/marketplace-registry") as any).marketplaceRegistry.invalidateCache?.();
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbListerV2Tests({ log: process.argv.includes("--log") }).then((r) => {
    for (const f of r.failures) console.info(f);
    console.info(`rfb-lister-v2: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
