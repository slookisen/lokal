/**
 * rfb-profil-v2.test.ts — A2A dev-request
 * 2026-12-24-rfb-nye-undersider-kart-og-profiler, S2 and S3: the ground close
 * to the farms, and the producers' profiles standing in it.
 *
 *   p1  the ground's file: squares by name; no file, or a wrong one, is no ground.
 *   p2  its route: only on this site and with a page that draws the map on.
 *   p3  the neighbours: the nearest first, no distance where a place is only an area,
 *       nobody who is not on the open lists.
 *   p4  switch off: the profile as before; /en and /sv the same with it on.
 *   p5  switch on: the head and the structured data are the same, and every fact the
 *       profile had is in the HTML without script.
 *   p6  what the owner hides is nowhere on the page, nor in the data for the script.
 *   p7  a producer that is not on the map has the same page without the light and the neighbours.
 *   p8  the first sentences are cut at a sentence.
 *   p10 the order (A2A dev-request 2026-12-28-rydding-etter-gjennomgang): what the producer
 *       is, how to reach it, then the rest; the counts last. The machine's own words are not
 *       shown, and nobody is sent to contact details that are not there.
 *
 * Exported runRfbProfilV2Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-profil-v2.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { afresh, glued } from "./rfb-lister-v2.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const ENV_KEYS = [
  "RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_KARTKORT_ENABLED", "RFB_PROFIL_V2_ENABLED",
  "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "CONTACT_FORM_RFB", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH",
];
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

/** A ground of a few bytes a square, filed as scripts/kart3d/lag-terreng.py files the real one. */
export function writeGround(folder: string, squares: Record<string, string>, change: { v?: number; bytes?: number } = {}): void {
  fs.mkdirSync(folder, { recursive: true });
  const tiles: Record<string, [number, number]> = {};
  let at = 0;
  for (const [name, content] of Object.entries(squares)) { tiles[name] = [at, Buffer.byteLength(content)]; at += Buffer.byteLength(content); }
  const head = Buffer.from(JSON.stringify({ v: change.v ?? 1, tiles }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(head.length);
  const file = Buffer.concat([length, head, ...Object.values(squares).map((s) => Buffer.from(s))]);
  fs.writeFileSync(path.join(folder, "terreng.pak"), file);
  fs.writeFileSync(path.join(folder, "terreng.json"), JSON.stringify({ url: "x", bytes: change.bytes ?? file.length, sha256: "ab12cd34" + "0".repeat(56) }));
}

/** What a reader without script sees: no script, style or head, the codes as letters, one space between words. */
function read(html: string): string {
  return html.replace(/<head[\s\S]*?<\/head>|<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ")
    .replace(/&#(x?)([\da-f]+);/gi, (_, x, n) => String.fromCodePoint(parseInt(n, x ? 16 : 10))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
}

/** The parts of the page machines read: title, description, addresses, robots and the structured data. */
const forMachines = (html: string): string[] => html.match(/<title>[\s\S]*?<\/title>|<meta [^>]*>|<link rel="(?:canonical|alternate)"[^>]*>|<script type="application\/ld\+json">[\s\S]*?<\/script>/g) ?? [];

export async function runRfbProfilV2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const same = (got: unknown, want: unknown, label: string): void => ok(JSON.stringify(got) === JSON.stringify(want), label, { got, want });

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const prevDb = __peekDbForTesting();
  const prevLog = console.log;
  const prevError = console.error;
  const db = new Database(":memory:");
  const kart = require("../services/rfb-kart") as typeof import("../services/rfb-kart");
  const ground = require("../services/rfb-terreng") as typeof import("../services/rfb-terreng");
  const enforce = require("../owner-features/enforce") as typeof import("../owner-features/enforce");
  const geocoding = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const { splitLede } = require("./rfb-profil-v2") as typeof import("./rfb-profil-v2");
  const { PROFIL_TEKST } = require("./rfb-undersider-tekster") as typeof import("./rfb-undersider-tekster");
  let server: http.Server | null = null;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "rfb-profil-"));
  try {
    for (const k of ENV_KEYS) setEnv(k, null);
    env.DENTAL_DB_PATH = prevEnv.DENTAL_DB_PATH ?? ":memory:";
    env.EXPERIENCES_DB_PATH = prevEnv.EXPERIENCES_DB_PATH ?? ":memory:";
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    kart.__resetMapPointsForTesting();
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    geocoding.__clearGeocodeCacheForTesting();
    geocoding.__setGeocodingFetchForTesting((async () => new Response('{"navn":[],"kommuner":[],"adresser":[]}', { status: 200, headers: { "content-type": "application/json" } })) as any);

    // ── p1: the ground's file ──
    ground.__setGroundDirForTesting(path.join(temp, "tom"));
    ok(ground.groundUrl() === null && (await ground.groundSquare("ab12cd34", "n1_2")) === null, "p1a: no file: no ground");
    const home = path.join(temp, "bakke");
    writeGround(home, { "n-41_-7": "nær Hamar", "b60.67_11.33": "vidt rundt Hamar" });
    ground.__setGroundDirForTesting(home);
    ok(ground.groundUrl() === "/kart3d/bakke/ab12cd34/", "p1b: the address has the file's own version in it", ground.groundUrl());
    ok(String(await ground.groundSquare("ab12cd34", "n-41_-7")) === "nær Hamar" && String(await ground.groundSquare("ab12cd34", "b60.67_11.33")) === "vidt rundt Hamar", "p1c: each square by its name");
    ok((await ground.groundSquare("ab12cd34", "n40_40")) === "none" && (await ground.groundSquare("gammel00", "n-41_-7")) === null && (await ground.groundSquare("ab12cd34", "../terreng.json")) === null && (await ground.groundSquare("ab12cd34", "constructor")) === null,
      "p1d: a place without ground, another version, and what is not a square");
    console.error = () => { /* expected here */ };
    for (const [label, change] of [["cut short", { bytes: 5 }], ["of a later kind", { v: 2 }]] as const) {
      const bad = path.join(temp, label);
      writeGround(bad, { "n1_1": "x" }, change);
      ground.__setGroundDirForTesting(bad);
      ok(ground.groundUrl() === null, `p1e: a file ${label} is not used`);
    }
    console.error = prevError;
    ground.__setGroundDirForTesting(home);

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
    const about = "Gården har ligget ved Mjøsa siden 1782. Vi driver med ku, geit og bier, og alt foredles i det gamle fjøset. I gårdsbutikken finner du ost, honning og bær etter sesongen, og du kan se ysteriet i arbeid gjennom vinduet. Hunden heter Balder.";
    mk("Storgården — Nes", "Hamar", [60.794512, 11.067891], ["dairy", "honey", "berries"], {
      address: "Gardsvegen 12", postalCode: "2317", phone: "+47 912 34 567", email: "post@storgarden.example.invalid", website: "https://storgarden.example.invalid", about,
      products: [{ name: "Hvit geitost", category: "dairy" }, { name: "Lynghonning", category: "honey" }, { name: "Jordbær", category: "berries" }],
      openingHours: [{ day: "mon", open: "10:00", close: "16:00" }, { day: "sat", open: "11:30", close: "14:00" }],
      seasonality: [{ product: "Jordbær", months: [6, 7, 8], note: "Ring før du kommer" }],
      certifications: ["Spesialitet-merket"], paymentMethods: ["vipps"], deliveryOptions: ["pickup", "delivery", "local-delivery"], deliveryRadius: 30, minOrderValue: 300,
      images: ["https://example.invalid/fjoset.jpg"],
    });
    mk("Nabogården", "Hamar", [60.8, 11.08], ["eggs"], { address: "Nabovegen 1", phone: "912 00 001" });
    mk("Bygårda", "Hamar", [60.82, 11.1], ["meat"], {}, "city_centroid");
    for (let n = 1; n <= 9; n++) mk(`Fjerngård ${"abcdefghi"[n - 1]}`, "Elverum", [60.9 + n / 100, 11.56], ["honey"]);
    mk("Skjult gård", "Hamar", [60.7946, 11.0679], ["honey"]);
    db.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id = ?").run(ids.get("Skjult gård"));
    mk("Uten plass", "Hamar", null, ["honey"], { phone: "912 00 002" });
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

    // ── p2: the ground's route ──
    const SQUARE = "/kart3d/bakke/ab12cd34/n-41_-7";
    ok((await get(SQUARE)).status === 404, "p2a: 404 while no page draws the map");
    setEnv("RFB_PROFIL_V2_ENABLED", "1");
    const square = await get(SQUARE);
    ok(square.status === 200 && String(square.body) === "nær Hamar" && square.headers["content-type"] === "application/octet-stream" && square.headers["cache-control"] === "public, max-age=31536000, immutable", "p2b: a square, kept for a year", square.headers);
    const empty = await get("/kart3d/bakke/ab12cd34/n40_40");
    ok(empty.status === 204 && empty.body.length === 0 && /immutable/.test(String(empty.headers["cache-control"])), "p2c: where there is no ground: an empty answer, so the browser does not ask again");
    const wrong = await Promise.all(["/kart3d/bakke/gammel00/n-41_-7", "/kart3d/bakke/ab12cd34/..%2fterreng.json", "/kart3d/bakke/ab12cd34/n1"].map((p) => get(p)));
    ok(wrong.every((r) => r.status === 404 && !/immutable/.test(String(r.headers["cache-control"]))), "p2d: anything else is a 404 no browser keeps", wrong.map((r) => r.status));
    ok((await get(SQUARE, "opplevagent.no")).status === 404, "p2e: and nothing on another site");

    // ── p3: the neighbours ──
    const mine = kart.mapNeighbours(ids.get("Storgården — Nes")!, 9)!;
    ok(mine.near.length === 9 && mine.near[0].point.name === "Nabogården" && mine.near[1].point.name === "Bygårda" && mine.near[2].point.name === "Fjerngård a", "p3a: the nearest first, as many as asked for", mine.near.map((n) => n.point.name));
    ok(mine.near[0].km === 1 && mine.near[1].km === null && (mine.near[2].km ?? 0) > 20, "p3b: whole kilometres; none to a producer shown by its area", mine.near.slice(0, 3).map((n) => n.km));
    ok(!mine.near.some((n) => n.point.id === ids.get("Skjult gård") || n.point.id === mine.point.id), "p3c: nobody who is not on the open lists, and not the farm itself");
    ok(kart.mapNeighbours(ids.get("Uten plass")!, 9) === null && kart.mapNeighbours(ids.get("Skjult gård")!, 9) === null, "p3d: a producer without a light has none");

    // ── p4: the switch off, and the other languages ──
    const PAGE = "/produsent/storgarden-nes";
    const uten = (s: string): string => s.replace(/nonce="[^"]*"/g, "").replace(/<section class="rp-sec"[\s\S]*?<\/section>/g, ""); // the lists of others come in a random order
    const pages = async () => Object.fromEntries(await Promise.all(["", "/en", "/sv"].map(async (l) => [l || "no", uten(await html(l + PAGE))])));
    const on = await pages();
    setEnv("RFB_PROFIL_V2_ENABLED", null);
    const off = await pages();
    ok(off.no.includes('class="pf-header"') && !/pf2|kart3d|v3-scene/.test(off.no), "p4a: off: the profile from before, with nothing of the new one");
    ok(["/en", "/sv"].every((l) => off[l].length > 5000 && on[l] === off[l] && off[l] !== off.no), "p4b: English and Swedish are the same with the switch on", ["/en", "/sv"].map((l) => [off[l]?.length, on[l] === off[l]]));

    // ── p5: the new look ──
    ok(on.no.includes('class="v3 pf2"') && !on.no.includes('class="pf-header"'), "p5a: on: the new look");
    ok(JSON.stringify(forMachines(on.no)) === JSON.stringify(forMachines(off.no)) && forMachines(on.no).length > 8, "p5b: title, description, addresses, robots and structured data are the same", forMachines(on.no).filter((x, n) => x !== forMachines(off.no)[n]));
    const seen = read(on.no);
    const facts = ["Storgården", "Nes", "Gardsvegen 12", "2317", "Hamar", "+47 912 34 567", "post@storgarden.example.invalid", "Gården har ligget ved Mjøsa siden 1782.", "Hunden heter Balder.", "Hvit geitost", "Lynghonning", "Jordbær",
      "10:00", "16:00", "11:30", "14:00", "Ring før du kommer", "Spesialitet-merket", "Vipps", "Henting", "30 km", "300 kr", "Nabogården", "1 km"];
    ok(facts.every((f) => seen.includes(f)), "p5c: every fact is in the page's own words, without script", facts.filter((f) => !seen.includes(f)));
    const links = ['href="tel:+4791234567"', 'href="mailto:post@storgarden.example.invalid"', "/website", "/vcard", 'src="https://example.invalid/fjoset.jpg"', 'href="/produsent/nabogarden"', 'href="/hamar"'];
    ok(links.every((l) => on.no.includes(l)), "p5d: and so is every way to reach them", links.filter((l) => !on.no.includes(l)));
    // Every line of text from before is there, apart from the headings and buttons that have new words, and the lists of
    // others (with their kinds of goods), where «Naboene» stands for «Andre i».
    const GONE = /^(Vis på Google Maps|Vis på kart|Last ned kontaktkort|Besøk nettside|Andre i|Andre lokale matprodusenter i .*|Produkter \(\d+\)|Fjerngård .*|Bygårda.*|Uten plass.*|Elverum|Kjøtt|Egg)$/;
    const others = /<section class="rp-sec"[\s\S]*?<\/section>/g;
    const lines = off.no.replace(/<head[\s\S]*?<\/head>|<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<footer[\s\S]*?<\/footer>/g, " ").replace(others, " ").split(/<[^>]+>/).map((l) => read(l).replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "").trim()).filter((l) => /[\p{L}\d]/u.test(l));
    const lost = lines.filter((l) => !GONE.test(l) && !seen.toLowerCase().includes(l.toLowerCase()));
    ok(lines.length > 40 && lost.length === 0, "p5e: no line of the page from before is lost", lost);
    ok(!/ onerror=| onclick=| onload=/.test(on.no.replace(/<script[\s\S]*?<\/script>/g, "")), "p5f: no code in the tags: the site's rules stop it");
    ok(seen.includes(PROFIL_TEKST.omtrent) && seen.includes(PROFIL_TEKST.bakken), "p5g: it says what the light shows, and who made the ground");
    const data = JSON.parse(/<script type="application\/json" id="pf2-data">([\s\S]*?)<\/script>/.exec(on.no)![1]);
    ok(data.id === ids.get("Storgården — Nes") && data.naboer.length === 9 && data.adresser.bakke === "/kart3d/bakke/ab12cd34/" && !/912 ?34|@|Gardsvegen/.test(JSON.stringify(data)), "p5h: the script is told which lights, and no contact details", data);
    ground.__setGroundDirForTesting(path.join(temp, "tom"));
    setEnv("RFB_PROFIL_V2_ENABLED", "1");
    const flat = await html(PAGE);
    ok(!read(flat).includes(PROFIL_TEKST.bakken) && /"bakke":null/.test(flat), "p5i: without the ground's file the page neither asks for it nor credits it");
    ground.__setGroundDirForTesting(home);
    const area = read(await html("/produsent/bygarda"));
    ok(area.includes(PROFIL_TEKST.omraade) && !area.includes(PROFIL_TEKST.omtrent) && !/\d km/.test(area), "p5j: a farm shown by its area says so, and gives no distances");

    // ── p6: the owner's own choices ──
    {
      const { OWNER_FEATURE_REGISTRY } = require("../owner-features/registry") as typeof import("../owner-features/registry");
      const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
      const id = ids.get("Storgården — Nes")!;
      const live = OWNER_FEATURE_REGISTRY.map((e) => (["contact.phone", "contact.address"].includes(e.key) ? { ...e, status: "live" as const } : e));
      setEnv("OWNER_FEATURES_ENFORCE", "1");
      setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", `rfb:${id}`);
      enforce.__setEnforceRegistryForTesting(live);
      try {
        setOwnerFeatureValue("rfb", id, "contact.phone", false, { actor: "owner" }, { db, registry: live });
        setOwnerFeatureValue("rfb", id, "contact.address", "place", { actor: "owner" }, { db, registry: live });
        kart.__resetMapPointsForTesting();
        const hidden = await html(PAGE);
        ok(!/912 ?34 ?567|4791234567/.test(hidden) && !hidden.includes("Gardsvegen"), "p6a: the phone number and the address are nowhere in the page", [/912 ?34 ?567|4791234567/.test(hidden), hidden.includes("Gardsvegen")]);
        ok(!hidden.includes('id="pf2-naboer"') && /"id":null/.test(hidden) && read(hidden).includes("Hvit geitost"), "p6b: and there is no light and no distance to show the way");
        ok(/Andre lokale matprodusenter i Hamar/.test(hidden), "p6d: the others of the place come as a list instead");
        const neighbour = await html("/produsent/nabogarden");
        ok(!/<li data-id="[^"]*"><a href="\/produsent\/storgarden-nes"/.test(neighbour), "p6c: nor on the neighbour's map");
      } finally {
        enforce.__setEnforceRegistryForTesting(null);
        setEnv("OWNER_FEATURES_ENFORCE", null);
        setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", null);
        kart.__resetMapPointsForTesting();
      }
    }

    {
      const form = require("../services/contact-form-only") as typeof import("../services/contact-form-only");
      setEnv("CONTACT_FORM_RFB", "1");
      form.setContactFormOnly(db, ids.get("Storgården — Nes")!, true);
      const message = await html(PAGE);
      ok(!message.includes("post@storgarden") && message.includes('href="#kontaktskjema"') && message.includes('id="kontaktskjema"'), "p6e: a producer that takes messages by the form only: no e-mail address, and the button goes to the form", message.match(/.{80}post@storgarden.{20}/)?.[0]);
      form.setContactFormOnly(db, ids.get("Storgården — Nes")!, false);
      setEnv("CONTACT_FORM_RFB", null);
    }

    // ── p6: the e-mail kept behind a click, for a reader who has seen too many ──
    {
      const guard = require("../services/email-reveal-guard") as typeof import("../services/email-reveal-guard");
      guard.__resetEmailRevealGuardForTesting({ log: () => {} });
      setEnv("EMAIL_REVEAL_GUARD_RFB", "on");
      setEnv("EMAIL_REVEAL_PER_IP_PER_HOUR", "0");
      try {
        const kept = await html(PAGE);
        const ways = kept.match(/<a [^>]*href="\/produsent\/storgarden-nes\/epost"[^>]*>/g) ?? [];
        ok(ways.length === 2 && ways.every((a) => a.includes('rel="nofollow"')) && ways.some((a) => a.includes("pf2-knapp")) && !kept.includes("post@storgarden"), "p6f: no address in the page; the button and the card lead to it, not for crawlers to follow", ways);
      } finally {
        setEnv("EMAIL_REVEAL_GUARD_RFB", null);
        setEnv("EMAIL_REVEAL_PER_IP_PER_HOUR", null);
        guard.__resetEmailRevealGuardForTesting();
      }
    }

    // ── p9: what the registers and the shop add, and names that are not only letters ──
    {
      const id = ids.get("Storgården — Nes")!;
      db.prepare("UPDATE agents SET debio_verified = 1 WHERE id = ?").run(id);
      db.prepare("INSERT INTO agent_debio_status (agent_id, debio_status, debio_cert_valid_to, debio_checked_at) VALUES (?, 'okologisk', '2999-01-01', ?)").run(id, new Date().toISOString());
      db.prepare("INSERT OR REPLACE INTO debio_register_sync_state (id, last_attempt_at, last_success_at, last_success_rows) VALUES (1, ?, ?, 3000)").run(new Date().toISOString(), new Date().toISOString());
      setEnv("RFB_DEBIO_REGISTER_SYNC", "1");
      (marketplaceRegistry as any).invalidateCache?.();
      ok(/class="pf-debio"[\s\S]{0,400}?Godkjent av Debio/.test(await html(PAGE)), "p9a: Debio's approval is on the page", (await html(PAGE)).match(/.{60}Debio.{60}/g)?.slice(0, 3));
      setEnv("RFB_DEBIO_REGISTER_SYNC", null);
      const { renderRfbProfilV2 } = require("./rfb-profil-v2") as typeof import("./rfb-profil-v2");
      const bareInput: Parameters<typeof renderRfbProfilV2>[0] = {
        id: "x", name: 'A <b>"B"</b>', city: "", crumbs: [], addressLine: "", answer: "", description: null, badges: [], kinds: [], debioApprovalHtml: "", updated: null,
        actions: [{ href: "tel:1", text: "Ring" }], orderButtonHtml: '<a href="/handleliste?p=x" class="btn-p" data-order-cta="1">&#128722; Bestill</a>', contactHeading: "K", contactItems: [], noContact: "", vcardHref: "/v", source: "", disclaimer: "",
        products: null, hours: null, activity: null, parts: [{ heading: "Kundeanmeldelser", html: "<div>&#11088;&#11088; God ost</div>" }], ownerHtml: "", faqHtml: "", othersHtml: [], map: null, allKinds: [], searchButton: "Søk", groundUrl: null, scriptHtml: "",
      };
      const bare = renderRfbProfilV2(bareInput);
      ok(bare.includes('href="/handleliste?p=x"') && read(bare).includes("Bestill") && !/pf2-gull/.test(bare), "p9b: the order button comes first, and is the only gold one");
      ok(bare.includes("&#11088;&#11088; God ost"), "p9c: the stars of a review are not an ornament");
      ok(!bare.includes('<b>"B"') && read(bare).includes('A <b>"B"</b>'), "p9d: the name is text in the heading");
      mk('Ost & <img src=x> "AS"', "Hamar", [60.7946, 11.0680], ["dairy"], { address: "Gardsvegen 13" });
      const beside = await afresh(db, () => html(PAGE));
      ok(!beside.includes("<img src=x>") && read(beside).includes('Ost & <img src=x> "AS"') && /<li data-id="[^"]+"><a href="[^"]+">[\s\S]{0,80}?Ost &amp; &lt;img/.test(beside), "p9e: and in the list of neighbours", beside.match(/id="pf2-naboer-t"[\s\S]{0,1600}/)?.[0] ?? beside.length);
      const { WEEKDAY_NAMES } = require("../utils/opening-hours") as typeof import("../utils/opening-hours");
      const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Oslo", weekday: "long" }).format(new Date());
      const name = WEEKDAY_NAMES.no[WEEKDAY_NAMES.en.indexOf(day as never)];
      const { isNorwegianHolidayOrEve } = require("../utils/norwegian-holidays") as typeof import("../utils/norwegian-holidays");
      const marked = (beside.match(/pf2-idag"/g) ?? []).length;
      ok(isNorwegianHolidayOrEve(new Date()) ? marked === 0 : marked === 1 && new RegExp(`<div class="[^"]*pf2-idag"><dt>${name} <small>`).test(beside), "p9f: today is today's weekday in Norway, and no day on a public holiday", name);
      const week = (today: number | null): string => renderRfbProfilV2({ ...bareInput, hours: { heading: "Åpningstider", list: [{ days: [4], label: "fri", open: "10:00", close: "17:00" }], html: "", today, todayText: "I dag" } });
      ok(/pf2-idag"><dt>Fredag <small>I dag<\/small>/.test(week(4)) && !/pf2-idag"|I dag/.test(week(null)) && read(week(null)).includes("10:00 – 17:00"), "p9f2: without a day for today the week is there, unmarked");
      const together = glued(beside).filter((g) => !/^.\|.$/u.test(g)); // the letters of the months stand close in the other look too
      ok(together.length === 0, "p9g: no two words run together for whoever reads only the text", together.slice(0, 6));
    }

    // ── p10: the order, the words, and what the first sentence promises ──
    {
      const body = on.no.slice(on.no.indexOf('<main class="v3 pf2"'));
      const order = ['class="pf2-hoved pf2-forst"', 'class="pf2-kontakt"', 'class="pf2-hoved pf2-resten"', 'class="pf2-varer"', 'id="pf2-naboer"', 'class="pf2-papir pf2-etter"'].map((x) => body.indexOf(x));
      ok(order.every((at, n) => at > 0 && (n === 0 || at > order[n - 1])), "p10a: what it is, how to reach it, the goods and the rest, the neighbours", order);
      const { renderRfbProfilV2 } = require("./rfb-profil-v2") as typeof import("./rfb-profil-v2");
      const counted = renderRfbProfilV2({
        id: "x", name: "A", city: "", crumbs: [], addressLine: "", answer: "", description: null, badges: [], kinds: [], debioApprovalHtml: "", updated: null, actions: [], orderButtonHtml: "", contactHeading: "Kontakt", contactItems: ["<p>Gate 1</p>"], noContact: "",
        vcardHref: "/v", source: "", disclaimer: "", products: null, hours: null, activity: { heading: "Aktivitet", html: "<p>Søk</p>", tilesHtml: "", alone: false }, parts: [], ownerHtml: "<section><h2>Eier</h2></section>", faqHtml: "<section><h2>Spørsmål</h2></section>",
        othersHtml: ["<section><h2>Andre</h2></section>"], map: null, allKinds: [], searchButton: "Søk", groundUrl: null, scriptHtml: "",
      });
      same([...counted.matchAll(/<h2[^>]*>([^<]*)</g)].map((m) => m[1]), ["Kontakt", "Eier", "Spørsmål", "Andre", "Aktivitet"], "p10b: the counts are the last section on the page; without a description the contact is the first");
      ok(!counted.includes("pf2-forst") && !counted.includes("pf2-resten"), "p10b2: and no empty column stands beside it");
      const nothing = await html("/produsent/bygarda");
      ok(!/finn kontaktinfo under/i.test(nothing) && nothing.includes("Ingen kontaktinfo tilgjengelig ennå") && /finn kontaktinfo under/i.test(on.no), "p10c: the page points to contact details only where there are any", nothing.match(/.{60}kontaktinfo.{30}/gi));
      const { translateDeliveryTerm, DELIVERY_CODES } = require("../i18n/product-glossary") as typeof import("../i18n/product-glossary");
      same(["farm-pickup", "shipping", "card", " card "].map((v) => translateDeliveryTerm(v, "no")), ["Henting på gården", "Sending", "Kort", "Kort"], "p10d: a code is shown as words, in Norwegian too");
      same(["Card", "Henting etter avtale", "REKO", "Shipping to Sweden", "constructor", ""].map((v) => translateDeliveryTerm(v, "no")), ["Card", "Henting etter avtale", "REKO", "Shipping to Sweden", "constructor", ""], "p10e: what somebody wrote stays as written");
      ok(Object.keys(DELIVERY_CODES).every((c) => (["no", "en", "sv"] as const).every((l) => /^\p{Lu}/u.test(translateDeliveryTerm(c, l)) && !translateDeliveryTerm(c, l).includes("-pickup"))), "p10f: every code has words in the three languages");
      ok(seen.includes("Henting, Levering") && !seen.includes("Levering, Levering"), "p10f2: two codes with the same words are said once");
      const nav = on.no.slice(on.no.indexOf('<nav class="nav">'), on.no.indexOf("</nav>"));
      const foot = on.no.slice(on.no.indexOf('<footer class="ft">'));
      ok(nav.includes(">Finn mat nær deg</a>") && !nav.includes("/samtaler") && foot.includes('<a href="/samtaler">'), "p10g: the menu starts with the search, and «Samtaler» is at the foot of the page");
      const { shareImage } = require("./seo") as typeof import("./seo");
      for (const l of ["no", "en", "sv"] as const) {
        const s = shareImage(l), file = path.join(__dirname, "..", "public", s.path);
        const b = fs.readFileSync(file);
        let size = "";
        if (s.path.endsWith(".png")) size = `${b.readUInt32BE(16)}×${b.readUInt32BE(20)}`;
        else for (let i = 2; i + 9 < b.length && b[i] === 0xff; i += 2 + b.readUInt16BE(i + 2)) if (b[i + 1]! >= 0xc0 && b[i + 1]! <= 0xc2) size = `${b.readUInt16BE(i + 7)}×${b.readUInt16BE(i + 5)}`;
        ok(size === `${s.width}×${s.height}` && b.length < 300_000, `p10h ${l}: the picture of a shared link has the size the page says, and is under 300 kB`, { size, bytes: b.length });
      }
      ok(on.no.includes('<meta property="og:image" content="https://rettfrabonden.com/og/rett-fra-bonden.jpg">'), "p10i: and the page names it", on.no.match(/og:image" content="[^"]*"/)?.[0]);
    }

    // ── p7: not on the map ──
    const without = await html("/produsent/uten-plass");
    ok(without.includes('class="v3 pf2"') && !without.includes('id="pf2-naboer"') && without.includes('href="tel:91200002"') , "p7a: a producer without a place: the same look, without the neighbours");
    ok(!read(without).includes(PROFIL_TEKST.omtrent) && !read(without).includes(PROFIL_TEKST.omraade), "p7b: and no word about a light");

    // ── p8 ──
    const [large, rest] = splitLede(about);
    ok(large.length <= 230 && large.endsWith(".") && `${large} ${rest}` === about && rest.length > 0, "p8a: the first sentences large, the rest after", large);
    ok(splitLede("Kort tekst.").join("|") === "Kort tekst.|" && splitLede("ord ".repeat(100))[0] === "", "p8b: a short text whole; one endless sentence as running text");
  } catch (e) {
    ok(false, "the profile tests threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    console.error = prevError;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    ground.__setGroundDirForTesting(null);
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
  runRfbProfilV2Tests({ log: process.argv.includes("--log") }).then((r) => {
    for (const f of r.failures) console.info(f);
    console.info(`rfb-profil-v2: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
