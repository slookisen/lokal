/**
 * rfb-kart.test.ts — A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S1: the routes behind
 * the map of Norway on Rett fra Bonden's new pages.
 *
 *   k1  both new pages off: the points, the search and the packed files answer
 *       404, also with files built; either page on: they answer, on Rett fra
 *       Bonden's host only.
 *   k2  points: exactly the producers of the open lists that have a position;
 *       no e-mail, phone or street address; rounded by how well the position
 *       is known; none at all when the owner has turned the map pin off.
 *   k3  the points are packed (gzip) when asked for, and reused for a
 *       minute, but never across databases or for the admin's view.
 *   k4  (AK6) twelve searches: the same producers in the same order as the
 *       cards of /sok, with a profile link and the light's position.
 *   k5  what the answer says about a search: the place, a widened area, «nær
 *       meg» without a position, a place abroad, unknown words, a journey.
 *   k6  no conversation and no e-mail; one analytics_queries row per search
 *       with protocol 'kart', counted with the site's own search.
 *   k8  more hits than one page: counted like the heading of /sok; a monitor
 *       raises no counter; scripts and robots stay out of the site's own number.
 *   k7  packed files: a year in the browser, br before gzip before plain, the
 *       right type; a name outside the manifest is a 404.
 *   k9  the card of a light (A2A dev-request
 *       2026-12-24-rfb-nye-undersider-kart-og-profiler, AK5): only with its
 *       own switch, only for a producer with a light; the goods by name, or
 *       the start of the text; no price, contact detail or organic claim;
 *       nothing counted.
 *
 * Own :memory: database and loopback server; the geocoder's fetch answers
 * «nothing found». Sets and restores the switches.
 *
 * Exported runRfbKartTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-kart.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ENV_KEYS = [
  "RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_FORSIDE_V2_ENABLED", "RFB_KARTKORT_ENABLED",
  "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH",
];

/** AK6: words, a place, a postcode, a county, a name, a category, nothing found, the whole country. */
const SEARCHES = [
  "q=honning", "q=ost+i+Voss", "q=egg+og+gr%C3%B8nnsaker+n%C3%A6r+Hamar", "q=2317", "q=lammekj%C3%B8tt+Gj%C3%B8vik",
  "q=Lyngbig%C3%A5rden", "q=gr%C3%B8nnsaker", "q=kj%C3%B8tt+i+Innlandet", "q=honning+Hamar&heleNorge=true", "q=sm%C3%B8r",
  "q=honning&lat=60.79&lng=11.07&radius=30", "lat=60.79&lng=11.07",
];

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

export async function runRfbKartTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 700)}`}`;
      failures.push(msg);
      if (log) console.log(`  ${msg}`);
    }
  };

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  const prevLog = console.log;
  const { emailService } = require("../services/email-service") as typeof import("../services/email-service");
  const { conversationService } = require("../services/conversation-service") as typeof import("../services/conversation-service");
  const geocoding = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const kart = require("../services/rfb-kart") as typeof import("../services/rfb-kart");
  const files = require("../services/rfb-kart-filer") as typeof import("../services/rfb-kart-filer");
  const enforce = require("../owner-features/enforce") as typeof import("../owner-features/enforce");
  const es = emailService as any;
  const origSendEmail = es.sendEmail;
  const origSendRaw = es.sendRaw;
  const origStart = conversationService.startConversation;
  let emails = 0;
  let conversations = 0;
  let server: http.Server | null = null;
  const built = fs.mkdtempSync(path.join(os.tmpdir(), "rfb-kart-"));
  try {
    if (!env.DENTAL_DB_PATH) env.DENTAL_DB_PATH = ":memory:";
    if (!env.EXPERIENCES_DB_PATH) env.EXPERIENCES_DB_PATH = ":memory:";
    setEnv("OWNER_FEATURES_ENFORCE", null);
    setEnv("RFB_FORSIDE_V2_ENABLED", "1");
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    kart.__resetMapPointsForTesting();
    const cfgMod = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { cfgMod.loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    geocoding.__clearGeocodeCacheForTesting();
    geocoding.__setGeocodingFetchForTesting((async () => new Response('{"navn":[],"kommuner":[],"adresser":[]}', { status: 200, headers: { "content-type": "application/json" } })) as any);
    es.sendEmail = async (...args: unknown[]) => { emails++; return origSendEmail.apply(es, args); };
    if (typeof origSendRaw === "function") es.sendRaw = async (...args: unknown[]) => { emails++; return origSendRaw.apply(es, args); };
    (conversationService as any).startConversation = (...args: unknown[]) => { conversations++; return (origStart as any).apply(conversationService, args); };

    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const ids = new Map<string, string>();
    const mk = (name: string, city: string, at: { lat: number; lng: number } | null, categories: string[], products: string[], trust: number, precision: string | null = "address"): void => {
      const slug = name.replace(/[^a-zA-Z]/g, "").toLowerCase();
      const a = (marketplaceRegistry as any).register({
        name, description: `${name} selger mat fra egen gård.`, provider: name, contactEmail: `${slug}@example.invalid`,
        url: `https://${slug}.example.invalid`, role: "producer",
        location: { ...(at ?? { lat: 60, lng: 10 }), city }, categories, tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      db.prepare("UPDATE agents SET trust_score = ?, geo_precision = ? WHERE id = ?").run(trust, precision, a.id);
      if (!at) db.prepare("UPDATE agents SET lat = NULL, lng = NULL WHERE id = ?").run(a.id);
      knowledgeService.upsertKnowledge(a.id, {
        products: products.map((p) => ({ name: p, category: categories[0] })) as any,
        email: `post@${slug}.example.invalid`, phone: "91234567", address: "Gardsvegen 12, 1234 Testbygd",
      } as any);
      ids.set(name, a.id);
    };
    mk("Lyngbigården", "Hamar", { lat: 60.794512, lng: 11.067891 }, ["honey"], ["Lynghonning"], 0.6);
    mk("Søtgården", "Elverum", { lat: 60.881234, lng: 11.562345 }, ["honey", "vegetables"], ["Sommerhonning 500 g", "Gulrøtter"], 0.5, "city_centroid");
    mk("Bredgården", "Gjøvik", { lat: 60.795678, lng: 10.691234 }, ["honey", "meat"], ["Lammekjøtt"], 0.4, null);
    mk("Kjøttgården", "Lillehammer", { lat: 61.115432, lng: 10.466789 }, ["meat"], ["Spekepølse"], 0.7);
    mk("Vossaysteriet", "Voss", { lat: 60.629876, lng: 6.414321 }, ["dairy"], ["Brunost", "Kvitost"], 0.55);
    mk("Eggebakken", "Hamar", { lat: 60.812345, lng: 11.123456 }, ["eggs", "vegetables"], ["Egg fra frittgående høner", "Poteter"], 0.45);
    mk("Uten plass", "Hamar", null, ["honey"], ["Skoghonning"], 0.3);
    // None of these is on an open list, so none may be on the map.
    const hidden: Array<[string, string]> = [
      ["Skjult testgård", "catalog_hidden = 1"], ["Nedlagt gård", "is_active = 0"], ["Ikke godkjent gård", "is_vetted = 0, origin = 'self_registered'"],
      ["Et markedsnettverk", "umbrella_type = 'market_network'"], ["En tannlege", "vertical_id = 'dental'"],
    ];
    for (const [name, change] of hidden) {
      mk(name, "Hamar", { lat: 60.79, lng: 11.06 }, ["honey"], ["Honning"], 0.9);
      db.prepare(`UPDATE agents SET ${change} WHERE id = ?`).run(ids.get(name));
    }
    // On the open lists, but it has no profile page, so no light either.
    mk("En innkjøper", "Hamar", { lat: 60.78, lng: 11.05 }, ["honey"], ["Honning"], 0.2);
    db.prepare("UPDATE agents SET role = 'consumer' WHERE id = ?").run(ids.get("En innkjøper"));
    db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_code, status) VALUES ('c1', ?, 'x', 'x@example.invalid', '000000', 'verified')").run(ids.get("Kjøttgården"));
    (marketplaceRegistry as any).invalidateCache?.();

    // Two small files as the build step leaves them (src/kart3d/build.js; built for real in kart3d.test.ts).
    const script = Buffer.from(`export const x = "${"kart ".repeat(400)}";`);
    const picture = Buffer.from("RIFF....WEBP");
    fs.writeFileSync(path.join(built, "kart-AAAA1111.js"), script);
    fs.writeFileSync(path.join(built, "kart-AAAA1111.js.br"), zlib.brotliCompressSync(script));
    fs.writeFileSync(path.join(built, "kart-AAAA1111.js.gz"), zlib.gzipSync(script));
    fs.writeFileSync(path.join(built, "maske-BBBB2222.webp"), picture);
    fs.writeFileSync(path.join(built, "manifest.json"), JSON.stringify({
      entries: { kart: "kart-AAAA1111.js" },
      files: {
        "kart-AAAA1111.js": { type: "text/javascript; charset=utf-8", bytes: script.length, br: 1, gz: 1 },
        "maske-BBBB2222.webp": { type: "image/webp", bytes: picture.length },
      },
    }));
    files.__setKart3dDirForTesting(built);

    const { analyticsService } = require("../services/analytics-service") as typeof import("../services/analytics-service");
    const app = express();
    app.use(analyticsService.middleware());
    app.use((req: any, _res, next) => { req.lang = "no"; next(); });
    app.use((require("./rfb-kart") as typeof import("./rfb-kart")).default as any);
    app.use((require("./seo") as typeof import("./seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (p: string, headers: Record<string, string> = {}) => new Promise<Answer>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: p, agent: false, headers: { "User-Agent": CHROME, Host: "rettfrabonden.com", ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on("error", reject);
    });
    const json = async (p: string, headers: Record<string, string> = {}): Promise<any> => JSON.parse((await get(p, headers)).body.toString("utf8"));

    // ── k1: the switches and the hosts ──
    const ALL = ["/api/kart/rfb", "/api/kart/rfb/sok?q=honning", "/kart3d/kart-AAAA1111.js"];
    const statuses = async (host = "rettfrabonden.com") => Promise.all(ALL.map(async (p) => (await get(p, { Host: host })).status));
    for (const [v3, v2, want] of [[null, null, 404], ["0", "0", 404], ["1", null, 200], [null, "1", 200], ["1", "1", 200]] as const) {
      setEnv("RFB_FORSIDE_V3_ENABLED", v3);
      setEnv("RFB_FOR_PRODUSENTER_V2_ENABLED", v2);
      const s = await statuses();
      ok(s.every((x) => x === want), `k1a: front page ${v3 ?? "unset"}, producers' page ${v2 ?? "unset"}: points, search and files answer ${want}`, s);
    }
    for (const host of ["opplevagent.no", "finn-tannlege.com"]) {
      const s = await statuses(host);
      ok(s.every((x) => x === 404), `k1b: ${host} answers 404 for all three with the switches on`, s);
    }

    // ── k2: who is on the map, and where ──
    const points = (await json("/api/kart/rfb")) as { count: number; points: any[] };
    const byName = new Map(points.points.map((p) => [p.name, p]));
    const listed = marketplaceRegistry.getActiveAgents().map((a) => a.name);
    ok(points.count === 6 && points.points.length === 6 && JSON.stringify([...byName.keys()]) === JSON.stringify(listed.filter((n) => n !== "Uten plass" && n !== "En innkjøper")) && listed.includes("En innkjøper"),
      "k2a: the points are the producers of the open lists that have a position, and nobody else", { names: [...byName.keys()], listed });
    const pointsText = JSON.stringify(points);
    ok(!/@|91234567|Gardsvegen|Testbygd|example\.invalid/.test(pointsText), "k2b: no e-mail, phone number, street address or website in the points");
    ok(points.points.every((p) => /^\/produsent\/[a-z0-9-]+$/.test(p.path) && p.path === kart.producerPath(p.name)), "k2c: each point links to its profile", points.points.map((p) => p.path));
    const at = (n: string) => { const p = byName.get(n); return p && [p.lat, p.lng, p.exact]; };
    ok(JSON.stringify(at("Lyngbigården")) === "[60.795,11.068,true]", "k2d: a position from a street address: three decimals, exact", at("Lyngbigården"));
    ok(JSON.stringify(at("Søtgården")) === "[60.88,11.56,false]" && JSON.stringify(at("Bredgården")) === "[60.8,10.69,false]",
      "k2e: the centre of a town, or a position of unknown origin: two decimals, not exact", [at("Søtgården"), at("Bredgården")]);
    ok(points.points.filter((p) => p.claimed).map((p) => p.name).join() === "Kjøttgården", "k2f: only the profile with a verified owner is marked as taken over");
    const place = { phone: true, address: false } as any;
    ok(JSON.stringify(kart.mapPosition({ location: { lat: 60.794512, lng: 11.067891 }, geoPrecision: "address" }, place)) === "null",
      "k2g: the owner has turned the map pin off («only the place»): no position, not even a rounded one");
    ok([{ location: null }, { location: { lat: 0, lng: 0 } }, { location: { lat: NaN, lng: 11 } }, {}].every((a) => {
      const p = kart.mapPosition(a as any); return p === null || (Number.isFinite(p.lat) && Number.isFinite(p.lng));
    }) && kart.mapPosition({ location: { lat: Number.NaN, lng: 11 } }) === null, "k2h: a missing or broken position gives no point");

    // The owner's choice through the real settings, in the points and in the search.
    {
      const { OWNER_FEATURE_REGISTRY } = require("../owner-features/registry") as typeof import("../owner-features/registry");
      const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
      const live = OWNER_FEATURE_REGISTRY.map((e) => (e.key === "contact.address" ? { ...e, status: "live" as const } : e));
      const id = ids.get("Lyngbigården")!;
      setEnv("OWNER_FEATURES_ENFORCE", "1");
      setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", `rfb:${id}`);
      enforce.__setEnforceRegistryForTesting(live);
      const set = setOwnerFeatureValue("rfb", id, "contact.address", "place", { actor: "owner" }, { db, registry: live });
      kart.__resetMapPointsForTesting();
      const p = (await json("/api/kart/rfb")).points.find((x: any) => x.id === id);
      const hit = (await json("/api/kart/rfb/sok?q=honning+Hamar")).producers.find((x: any) => x.id === id);
      ok(set !== undefined && p === undefined && !!hit && hit.position === null && hit.distance_km === null && !JSON.stringify(hit).includes("60."),
        "k2i: with the owner's choice saved as «only the place», the farm has no light; the search lists it without position and distance", { set, p, hit });
      setEnv("RFB_KARTKORT_ENABLED", "1");
      ok((await get(`/api/kart/rfb/kort/${id}`)).status === 404, "k9a: a farm whose owner has turned the light off has no card either");
      setEnv("RFB_KARTKORT_ENABLED", null);
      enforce.__setEnforceRegistryForTesting(null);
      setEnv("OWNER_FEATURES_ENFORCE", null);
      setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", null);
      kart.__resetMapPointsForTesting();
    }

    // ── k9: the card of a light ──
    {
      const cardOf = (name: string) => `/api/kart/rfb/kort/${encodeURIComponent(ids.get(name)!)}`;
      const know = (name: string, about: string, products: unknown[], description = "") => {
        knowledgeService.upsertKnowledge(ids.get(name)!, { products, about } as any);
        db.prepare("UPDATE agents SET description = ? WHERE id = ?").run(description, ids.get(name));
      };
      ok((await get(cardOf("Søtgården"))).status === 404, "k9b: off: no card");
      setEnv("RFB_KARTKORT_ENABLED", "1");
      ok((await get(cardOf("Søtgården"), { Host: "opplevagent.no" })).status === 404, "k9c: nor on another site");
      setEnv("RFB_FORSIDE_V3_ENABLED", null); setEnv("RFB_FOR_PRODUSENTER_V2_ENABLED", null);
      ok((await get(cardOf("Søtgården"))).status === 404, "k9d: nor when no page draws the map");
      setEnv("RFB_FORSIDE_V3_ENABLED", "1");
      const rows = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map(({ name }) => `${name}:${(db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n}`).join();
      know("Bredgården", "", [{ name: "Lammekjøtt", price: 249 }, { name: "Egg – kr 45" }, "Ringblomstsalve", { name: "lammekjøtt" }, { name: "Økologisk honning", organic: true }, { name: "Ring 912 34 567 for bestilling" }]);
      const before = rows();
      const got = await get(cardOf("Bredgården"));
      const card = JSON.parse(got.body.toString("utf8"));
      ok(got.status === 200 && JSON.stringify(card.goods.slice(0, 3)) === JSON.stringify(["Lammekjøtt", "Egg", "Ringblomstsalve"]) && card.about === "" && Object.keys(card).join() === "goods,about",
        "k9e: the goods by name, each once, and nothing else", card);
      ok(!/249|45|kr|912|økologisk/i.test(got.body.toString("utf8")), "k9f: no price, no phone number, and no organic claim without a valid Debio status", card);
      ok(got.headers["cache-control"] === "public, max-age=60", "k9g: the browser may keep it for a minute", got.headers["cache-control"]);
      know("Bredgården", "", Array.from({ length: 30 }, (_, i) => ({ name: `Ost nummer ${"abcdefghijklmnopqrstuvwxyzæøå1"[i]}` })));
      ok((await json(cardOf("Bredgården"))).goods.length === 8, "k9h: eight at most");
      const long = "Gården ligger ved vannet og har vært i familien i fem generasjoner. Vi selger det vi dyrker. Og så skriver vi veldig mye mer om alt mulig annet her.";
      for (const [text, want] of [
        [long, "Gården ligger ved vannet og har vært i familien i fem generasjoner. Vi selger det vi dyrker."],
        ["Ring oss på 912 34 567, så ordner vi det.", ""], ["Skriv til post@bredgarden.example.invalid. Hilsen oss.", ""],
        ["Egg koster 45 kr brettet. Velkommen.", ""], ["Kom innom! En pose koster kr. 90.", ""], ["Honning til 120,- glasset.", ""],
        ["Du finner oss i Øvre Stupulvegen 8.", ""], ["Utsalg i Storgata 12 b på lørdager.", ""], ["Bestill på bredgarden.no i dag.", ""],
        ["Vi har 45 kryddersorter og 12 kroer som kunder.", "Vi har 45 kryddersorter og 12 kroer som kunder."],
        [`Vi ${"dyrker og dyrker ".repeat(20)}hele året.`, null],
      ] as const) {
        know("Bredgården", "", [], text);
        const { goods, about } = await json(cardOf("Bredgården"));
        ok(goods.length === 0 && (want === null ? about.length <= 170 && about.endsWith("…") && !/\s…$/.test(about) : about === want), "k9i: without goods: one or two whole sentences of the text, without contact details", about);
      }
      know("Bredgården", "", [{ name: "Egg 45 kr" }, { name: "Egg 45,-" }, { name: "Lam, 249 kr/kg" }, { name: "Jakobsbrod.com" }, { name: "Hentes i Fjellveien 3" }, { name: "Kryddersild" }]);
      const kept = (await json(cardOf("Bredgården"))).goods;
      ok(JSON.stringify(kept) === JSON.stringify(["Kryddersild"]), "k9m: goods whose name holds a price or an address are left out", kept);
      know("Bredgården", "Vi dyrker poteter ved Mjøsa.", [], "Importert fra Hanen-medlemslisten — venter på verifisering");
      const noted = (await json(cardOf("Bredgården"))).about;
      ok(noted === "Vi dyrker poteter ved Mjøsa.", "k9n: a note of our own is not the producer's text: the next text is used", noted);
      know("Bredgården", "", [{ name: "Lammekjøtt" }]);
      for (const name of ["Uten plass", "Skjult testgård", "Nedlagt gård", "Ikke godkjent gård", "Et markedsnettverk", "En innkjøper"]) {
        const none = await get(cardOf(name));
        ok(none.status === 404 && none.headers["cache-control"] === "no-store", `k9j: ${name} has no light, so no card, and no browser keeps the answer`, none.headers["cache-control"]);
      }
      ok((await get("/api/kart/rfb/kort/finnes-ikke")).status === 404, "k9k: an id nobody has: 404");
      const after = rows();
      const seen = (await get("/produsent/bredgarden")).status;
      ok(before === after && seen === 200 && rows() !== after, "k9l: reading cards leaves no row in any table; a visit to the profile does", { before, after });
      // The owner's own choices, through the real settings.
      {
        const { OWNER_FEATURE_REGISTRY } = require("../owner-features/registry") as typeof import("../owner-features/registry");
        const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
        const live = OWNER_FEATURE_REGISTRY.map((e) => (e.key === "products.show_prices" || e.key === "auto.debio" ? { ...e, status: "live" as const } : e));
        const id = ids.get("Bredgården")!;
        setEnv("OWNER_FEATURES_ENFORCE", "1");
        setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", `rfb:${id}`);
        enforce.__setEnforceRegistryForTesting(live);
        try {
          know("Bredgården", "", [{ name: "Egg – kr 45", price: 45 }, { name: "Ost" }]);
          const shown = (await json(cardOf("Bredgården"))).goods;
          setOwnerFeatureValue("rfb", id, "products.show_prices", false, { actor: "owner" }, { db, registry: live });
          const hidden = (await json(cardOf("Bredgården"))).goods;
          ok(JSON.stringify(shown) === JSON.stringify(["Ost"]) && JSON.stringify(hidden) === JSON.stringify(["Egg", "Ost"]), "k9o: with prices turned off by the owner, the goods come without them, as on the profile", { shown, hidden });
          const real = knowledgeService.getAgentInfo;
          const asked: unknown[] = [];
          (knowledgeService as any).getAgentInfo = function (this: unknown, a: string, o: any) { if (a === id) asked.push(o?.debioSwitchOff); return real.call(knowledgeService, a, o); };
          try {
            await json(cardOf("Bredgården"));
            setOwnerFeatureValue("rfb", id, "auto.debio", false, { actor: "owner" }, { db, registry: live });
            await json(cardOf("Bredgården"));
          } finally {
            delete (knowledgeService as any).getAgentInfo;
            if (knowledgeService.getAgentInfo !== real) (knowledgeService as any).getAgentInfo = real;
          }
          ok(JSON.stringify(asked) === "[false,true]", "k9p: the owner's Debio switch goes with the reading of the profile", asked);
        } finally {
          enforce.__setEnforceRegistryForTesting(null);
          setEnv("OWNER_FEATURES_ENFORCE", null);
          setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", null);
          kart.__resetMapPointsForTesting();
        }
      }
      setEnv("RFB_KARTKORT_ENABLED", null);
      setEnv("RFB_FOR_PRODUSENTER_V2_ENABLED", "1");
      db.prepare("DELETE FROM analytics_agent_views").run();
    }

    // ── k3: packing and reuse ──
    const plain = await get("/api/kart/rfb");
    const packed = await get("/api/kart/rfb", { "Accept-Encoding": "gzip, deflate, br" });
    ok(plain.headers["content-encoding"] === undefined && packed.headers["content-encoding"] === "gzip" && zlib.gunzipSync(packed.body).equals(plain.body) && /Accept-Encoding/i.test(String(packed.headers.vary)),
      "k3a: gzip when the browser takes it, the same text without", packed.headers);
    ok(packed.headers["cache-control"] === "public, max-age=60" && /^application\/json/.test(String(packed.headers["content-type"])), "k3b: the browser may keep the points for a minute", packed.headers["cache-control"]);
    const now = Date.now();
    const first = kart.mapPointsAnswer(now);
    ok(kart.mapPointsAnswer(now + 59_000) === first && kart.mapPointsAnswer(now + 61_000) !== first, "k3c: one built answer is reused for a minute, then built again");
    const db2 = new Database(":memory:");
    try {
      const before = kart.mapPointsAnswer(now);
      __setDbForTesting(db2 as any);
      __initSchemaForTesting(db2 as any);
      (marketplaceRegistry as any).invalidateCache?.();
      const other = kart.mapPointsAnswer(now);
      const text = other.json.toString("utf8");
      ok(other !== before && JSON.parse(text).count === 0, "k3d: another database never gets the first one's points", { rebuilt: other !== before, answer: text.slice(0, 300) });
    } finally {
      __setDbForTesting(db as any);
      (marketplaceRegistry as any).invalidateCache?.();
      db2.close();
    }
    {
      const { runAsPublicView } = require("../services/agent-visibility") as typeof import("../services/agent-visibility");
      const shared = kart.mapPointsAnswer(now);
      const own = runAsPublicView(() => kart.mapPointsAnswer(now));
      ok(own !== shared && kart.mapPointsAnswer(now) === shared, "k3e: the admin's «as public» view neither uses nor replaces the shared answer");
    }

    // ── k4 + k6: the same producers in the same order as /sok, and what is stored ──
    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    const lastRow = count("SELECT COALESCE(MAX(id), 0) AS n FROM analytics_queries");
    const stored = { conversations: count("SELECT COUNT(*) AS n FROM conversations"), started: conversations, emails };
    const answers: any[] = [];
    for (const s of SEARCHES) answers.push(await json(`/api/kart/rfb/sok?${s}`));
    await new Promise((r) => setTimeout(r, 20));
    ok(count("SELECT COUNT(*) AS n FROM conversations") === stored.conversations && conversations === stored.started && emails === stored.emails,
      "k6a: twelve searches start no conversation and send no e-mail");
    const rows = db.prepare("SELECT protocol, query, vertical_id FROM analytics_queries WHERE id > ?").all(lastRow) as any[];
    ok(rows.length === SEARCHES.length && rows.every((r) => r.protocol === "kart" && r.vertical_id === "rfb") && rows.some((r) => r.query === "ost i Voss") && rows.some((r) => r.query === "[nær meg]"),
      "k6b: each search is one row in the search statistics, with the map's own channel", rows);
    const { computeQueryStats } = require("../services/search-stats-compute") as typeof import("../services/search-stats-compute");
    const stats = computeQueryStats(db as any, 24, "rfb", Date.now());
    const mapRows = count("SELECT COUNT(*) AS n FROM analytics_queries WHERE protocol = 'kart'");
    ok(stats.mapQueries === mapRows && stats.byChannel?.web === mapRows && stats.byChannel?.api === 0 && stats.totalQueries === mapRows,
      "k6c: the map's searches count as the site's own, and are also shown apart", stats);

    const html = (s: string) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    let withHits = 0;
    for (const [i, s] of SEARCHES.entries()) {
      const page = await get(`/sok?${s}`);
      const names = [...page.body.toString("utf8").matchAll(/<div class="pc-name" translate="no">([^<]*)<\/div>/g)].map((m) => html(m[1]));
      const a = answers[i];
      if (names.length > 0) withHits++;
      ok(page.status === 200 && JSON.stringify(a.producers.map((p: any) => p.name)) === JSON.stringify(names) && a.count === names.length && a.total === a.count && a.total_is_minimum === false,
        `k4: «${decodeURIComponent(s.replace(/\+/g, " "))}»: the producers of /sok in its order (${names.length})`, { map: a.producers.map((p: any) => p.name), page: names, status: page.status });
      ok(!/@|91234567|Gardsvegen|Testbygd/.test(JSON.stringify(a)) && a.producers.every((p: any) => p.path === kart.producerPath(p.name) && p.id === ids.get(p.name)),
        `k4: «${decodeURIComponent(s.replace(/\+/g, " "))}»: each hit links to its profile, without contact details`);
    }
    ok(withHits >= 10, "k4a: at least ten of the searches find someone, so the order is really compared", withHits);
    ok(count("SELECT COUNT(*) AS n FROM conversations") > stored.conversations, "k6d: the search page does store conversations, so k6a would have seen one");
    const honey = answers[0].producers;
    ok(honey.find((p: any) => p.name === "Uten plass")?.position === null && honey.find((p: any) => p.name === "Lyngbigården")?.position?.lat === 60.795,
      "k4b: a producer without a position is in the list without a light; the others stand where the points say", honey);

    // ── k5: what the answer says about the search ──
    const voss = answers[1];
    ok(voss.place?.name === "Voss" && Math.abs(voss.place.lat - 60.63) < 0.1 && voss.producers[0]?.position?.lat === 60.63 && voss.producers[0]?.name === "Vossaysteriet",
      "k5a: a place in the words comes back with its position, for the camera", voss);
    const hamar = answers[10];
    const wider = await json("/api/kart/rfb/sok?q=honning&lat=60.79&lng=11.07&radius=10");
    ok(hamar.widened === false && hamar.radius_km === 30 && hamar.count >= 3 && wider.widened === true && wider.radius_km > 10 && voss.widened === true && voss.radius_km === null,
      "k5b: three or more within the radius: as asked; fewer: the answer says how far it had to go, or that it is the whole country", [hamar.count, hamar.radius_km, wider.radius_km, wider.widened, voss.widened]);
    const omraade = require("../kart3d/omraade.js") as { areaOf: (a: any, numbered: any[], own?: any) => any };
    const areaOf = (a: any, own?: any) => omraade.areaOf(a, a.producers.filter((p: any) => p.position).slice(0, 3), own);
    const grown = await json(`/api/kart/rfb/sok?q=${encodeURIComponent("honning i Lillehammer")}`);
    const here = { lat: 60.79, lng: 11.07 };
    ok(grown.widened === true && grown.radius_km > 30 && areaOf(grown)?.lat === grown.place?.lat && areaOf(hamar, here)?.lat === here.lat && voss.widened === true && areaOf(voss) === null && areaOf(answers[8]) === null,
      "k5b3: both kinds of widening are `widened`; the camera flies when only the area grew, not when the place was given up", [grown.place, grown.radius_km, grown.widened, areaOf(grown), areaOf(voss)]);
    const innlandet = await json(`/api/kart/rfb/sok?q=${encodeURIComponent("honning i Innlandet")}`);
    ok(innlandet.place?.name === "Innlandet" && innlandet.radius_km === null && innlandet.widened === false && innlandet.count >= 2
      && Math.abs(areaOf(innlandet)?.aim.lat - 60.79) < 0.7 && areaOf(innlandet).km < 200 && innlandet.producers.every((p: any) => p.distance_km === null),
      "k5b4: a fylke has a place and no radius, and the camera goes to where its hits are", [innlandet.place, innlandet.radius_km, innlandet.widened, innlandet.count, areaOf(innlandet)]);
    ok(answers[8].place === null && answers[8].radius_km === null && answers[8].widened === false, "k5b2: «hele Norge» is no widening: no place and no radius", answers[8]);
    const near = await json(`/api/kart/rfb/sok?q=${encodeURIComponent("honning nær meg")}`);
    ok(near.needs_position === true && near.place === null, "k5c: «nær meg» without a position is said, so the page can ask for one", near);
    const nearHere = await json(`/api/kart/rfb/sok?q=${encodeURIComponent("honning nær meg")}&lat=60.79&lng=11.07`);
    ok(nearHere.needs_position === false && nearHere.place === null && nearHere.producers[0]?.name === "Lyngbigården" && nearHere.producers[0].distance_km === 1 && nearHere.producers.every((p: any) => p.distance_km === null || Number.isInteger(p.distance_km)), "k5d: with a position it is answered from there, in whole kilometres", nearHere);
    const abroad = await json("/api/kart/rfb/sok?q=cheese+in+Stockholm");
    ok(/stockholm/i.test(abroad.outside_norway ?? "") && abroad.count === 0, "k5e: a place outside Norway is named, with no producers", abroad);
    const farAway = await json(`/api/kart/rfb/sok?q=${encodeURIComponent("spekepølse i Tromsø")}`);
    const farPage = (await get(`/sok?q=${encodeURIComponent("spekepølse i Tromsø")}`)).body.toString("utf8");
    ok(farAway.widened === true && farAway.producers.length === (farPage.match(/class="pc-name"/g) ?? []).length, "k5f: nobody near the place: the answer says it comes from a wider area", farAway);
    const journey = await get("/sok?q=Oslo+til+Bod%C3%B8");
    const journeyMap = await json("/api/kart/rfb/sok?q=Oslo+til+Bod%C3%B8");
    ok(journey.status === 302 && journeyMap.go_to === journey.headers.location && journeyMap.count === 0, "k5g: a journey points to the page /sok sends it to", { map: journeyMap.go_to, page: journey.headers.location });
    const none = await get("/api/kart/rfb/sok?q=+");
    ok(none.status === 400 && JSON.parse(none.body.toString()).error === "query_missing", "k5h: no words and no position is a 400", none.status);
    ok((await get("/api/kart/rfb/sok?q=honning&lat=999&lng=x")).status === 200 && (await get("/api/kart/rfb/sok?lat=999&lng=11")).status === 400, "k5i: a position that is no position is ignored");
    ok((await get("/api/kart/rfb/sok?q=honning")).headers["cache-control"] === "private, max-age=60", "k5j: an answer is kept in the visitor's own browser only");
    ok((await get("/api/kart/rfb/sok?q=a&q=b")).status === 400, "k5k: repeated words in the address are not read as text");

    // ── k8: more than one page of hits, and robots ──
    const plums = (from: number, to: number) => {
      for (let i = from; i < to; i++) mk(`Plommehagen ${String.fromCharCode(65 + (i % 26))}${"abcdefgh"[Math.floor(i / 26)]}`, "Ulvik", { lat: 60.57 + i / 5000, lng: 6.91 }, ["fruit"], ["Plommer"], 0.5);
      (marketplaceRegistry as any).invalidateCache?.();
    };
    for (const [n, total, atLeast] of [[40, 40, false], [104, 100, true]] as const) {
      plums(n === 40 ? 0 : 40, n);
      const many = await json("/api/kart/rfb/sok?q=plommer");
      const heading = (await get("/sok?q=plommer")).body.toString("utf8").replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ");
      ok(many.count === 30 && many.producers.length === 30 && many.total === total && many.total_is_minimum === atLeast && new RegExp(`(^|[^\\d])${total}\\+? `).test(heading),
        `k8a: ${n} producers with plums: 30 in the answer, ${total}${atLeast ? " or more" : ""} in all, as /sok says`, [many.count, many.total, many.total_is_minimum]);
    }
    const raised = () => count("SELECT COALESCE(SUM(discovery_count), 0) AS n FROM agents");
    const own = () => { const x = computeQueryStats(db as any, 24, "rfb", Date.now()); return [x.mapQueries, x.byChannel?.web, x.botQueries] as number[]; };
    const visit = async (userAgent: string) => {
      const before = [raised(), ...own()];
      await json("/api/kart/rfb/sok?q=plommer", { "User-Agent": userAgent });
      await new Promise((r) => setTimeout(r, 20));
      return [raised(), ...own()].map((n, i) => n - before[i]);
    };
    const [visitor, monitor, robot] = [await visit(CHROME), await visit("uptime-monitor/2.0"), await visit("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")];
    ok(visitor[0] === 30 && monitor[0] === 0, "k8b: a visitor's search raises the producers' discovery counters, a monitor's does not (as on /sok)", { visitor, monitor });
    ok(visitor.slice(1).join() === "1,1,0" && robot.slice(1).join() === "0,0,1", "k8c: a robot's search counts as a robot's, not as the map's", { visitor, robot });
    // A script from this machine is our own traffic, so a stranger's is written as a row: the visitor's, with the script class.
    const before = own();
    const columns = (db.prepare("PRAGMA table_info(analytics_queries)").all() as Array<{ name: string }>).map((c) => c.name).filter((c) => c !== "id");
    db.prepare(`INSERT INTO analytics_queries (${columns.join(", ")}) SELECT ${columns.map((c) => (c === "client_class" ? "'dev'" : c)).join(", ")}
      FROM analytics_queries WHERE protocol = 'kart' AND client_class = 'human' ORDER BY id DESC LIMIT 1`).run();
    ok(own().map((n, k) => n - before[k]).join() === "0,0,1", "k8d: a stranger's script counts as a robot too", { before, after: own() });
    const { notBotSearchSql } = require("../services/search-stats-compute") as typeof import("../services/search-stats-compute");
    const left = db.prepare(`SELECT client_class AS c, COUNT(*) AS n FROM analytics_queries WHERE protocol = 'kart' AND COALESCE(is_owner, 0) = 0${notBotSearchSql(db as any)} GROUP BY 1`).all() as Array<{ c: string; n: number }>;
    ok(left.length === 1 && left[0].c === "human" && left[0].n === own()[0], "k8e: the lists of searched words leave out the same robots", left);

    // ── k7: the packed files ──
    const br = await get("/kart3d/kart-AAAA1111.js", { "Accept-Encoding": "gzip, deflate, br, zstd" });
    const gz = await get("/kart3d/kart-AAAA1111.js", { "Accept-Encoding": "gzip" });
    const raw = await get("/kart3d/kart-AAAA1111.js");
    ok(br.headers["content-encoding"] === "br" && zlib.brotliDecompressSync(br.body).equals(script) && gz.headers["content-encoding"] === "gzip" && zlib.gunzipSync(gz.body).equals(script) &&
      raw.headers["content-encoding"] === undefined && raw.body.equals(script), "k7a: brotli first, then gzip, then plain: the same file each time", [br.headers["content-encoding"], gz.headers["content-encoding"]]);
    ok([br, gz, raw].every((r) => r.headers["cache-control"] === "public, max-age=31536000, immutable" && r.headers["content-type"] === "text/javascript; charset=utf-8" && /Accept-Encoding/i.test(String(r.headers.vary))),
      "k7b: a year in the browser, as JavaScript", br.headers);
    const webp = await get("/kart3d/maske-BBBB2222.webp", { "Accept-Encoding": "gzip, br" });
    ok(webp.status === 200 && webp.headers["content-type"] === "image/webp" && webp.headers["content-encoding"] === undefined && webp.body.equals(picture), "k7c: a picture is sent as it is", webp.headers);
    for (const p of ["manifest.json", "kart-AAAA1111.js.br", "kart-CCCC3333.js", "..%2f..%2fpackage.json", "%2e%2e", "constructor", "__proto__"]) {
      const r = await get(`/kart3d/${p}`);
      ok(r.status === 404 && r.headers["cache-control"] !== "public, max-age=31536000, immutable", `k7d: /kart3d/${p} is a 404`, r.status);
    }
    ok(files.kart3dEntryUrl("kart") === "/kart3d/kart-AAAA1111.js" && files.kart3dEntryUrl("constructor") === null, "k7e: the page gets the entry's address from the manifest");
    fs.rmSync(path.join(built, "maske-BBBB2222.webp"));
    const gone = await get("/kart3d/maske-BBBB2222.webp");
    ok(gone.status === 404 && gone.headers["cache-control"] === undefined, "k7f: a file missing from the disk is a 404 no browser keeps", gone.headers);
    files.__setKart3dDirForTesting(path.join(built, "ikke-bygget"));
    ok(files.kart3dManifest() === null && files.kart3dEntryUrl("kart") === null && (await get("/kart3d/kart-AAAA1111.js")).status === 404, "k7g: not built: no address and a 404, so the page keeps its still picture");
  } catch (e) {
    ok(false, "the map tests threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    files.__setKart3dDirForTesting(null);
    enforce.__setEnforceRegistryForTesting(null);
    geocoding.__setGeocodingFetchForTesting();
    geocoding.__clearGeocodeCacheForTesting();
    kart.__resetMapPointsForTesting();
    es.sendEmail = origSendEmail;
    if (typeof origSendRaw === "function") es.sendRaw = origSendRaw;
    (conversationService as any).startConversation = origStart;
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    __setDbForTesting(prevDb as any);
    (require("../services/marketplace-registry") as any).marketplaceRegistry.invalidateCache?.();
    db.close();
    fs.rmSync(built, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbKartTests({ log: process.argv.includes("--log") }).then((r) => {
    for (const f of r.failures) console.log(f);
    console.log(`rfb-kart: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
