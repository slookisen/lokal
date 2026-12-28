/**
 * rfb-skjult-adresse-avstand.test.ts — A2A dev-request
 * 2026-12-22-rfb-sok-avstand-for-skjult-adresse: a producer whose owner shows
 * only the place (contact.address = "place") cannot be located through the
 * search (owner-features/hidden-position.ts).
 *
 *   h1  (AC1, AC2) searched from three points: no kilometre or metre figure
 *       for it on /sok, GET /api/marketplace/search, POST /discover, MCP, A2A
 *       and the offers; the place in words instead.
 *   h2  (AC4) the probe: many origins and radii give the same answers (score,
 *       radius, order, offers, /reise) wherever in its grid cell the farm lies.
 *       The same probe tells a visible producer's two positions apart.
 *   h3  (AC3) a producer with a visible address has the same answers with
 *       somebody else hidden as with the enforcement off, exact distance
 *       included; with the enforcement off nobody is changed.
 *   h4  the place lookup (GET /geocode) answers with one producer's position:
 *       coarse for a hidden one, also when it was looked up before it was hidden.
 *   h5  /reise: a hidden producer is among the approximate places, never a stop.
 *   h6  a failed lookup of the choices hides (fail closed).
 *
 * Own :memory: database and loopback server; the geocoder's fetch answers
 * «nothing found». Sets and restores the switches.
 *
 * Exported runRfbSkjultAdresseAvstandTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-skjult-adresse-avstand.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { haversineDistanceKm } from "../services/geo-distance";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const ENV_KEYS = [
  "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH",
];
type Point = { lat: number; lng: number };

/** Two farms' worth of positions in one grid cell (centre 60.80, 11.10), about 6 km apart. */
const FARM_A: Point = { lat: 60.782345, lng: 11.056789 };
const FARM_B: Point = { lat: 60.817123, lng: 11.137912 };
/** Three points a visitor can search from. */
const ORIGINS: Point[] = [{ lat: 60.7945, lng: 11.068 }, { lat: 60.72, lng: 11.2 }, { lat: 60.86, lng: 10.95 }];
const HIDDEN = "Skjulgården Honning";
const VISIBLE = "Synligården Honning";
const NUMBER_WITH_UNIT = /\d[\d.,\s]*\s?(km|m)\b/i;

export async function runRfbSkjultAdresseAvstandTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) process.stdout.write(`  ✓ ${label}\n`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 700)}`}`;
      failures.push(msg);
      if (log) process.stdout.write(`  ${msg}\n`);
    }
  };

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  const prevLog = console.log;
  const prevError = console.error;
  const geocoding = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const enforce = require("../owner-features/enforce") as typeof import("../owner-features/enforce");
  let server: http.Server | null = null;
  try {
    if (!env.DENTAL_DB_PATH) env.DENTAL_DB_PATH = ":memory:";
    if (!env.EXPERIENCES_DB_PATH) env.EXPERIENCES_DB_PATH = ":memory:";
    setEnv("OWNER_FEATURES_ENFORCE", null);
    __setDbForTesting(db as any);
    console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    const cfgMod = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { cfgMod.loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    geocoding.__clearGeocodeCacheForTesting();
    geocoding.__setGeocodingFetchForTesting((async () => new Response('{"navn":[],"kommuner":[],"adresser":[]}', { status: 200, headers: { "content-type": "application/json" } })) as any);

    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const { findOffers } = require("../services/catalog-offers") as typeof import("../services/catalog-offers");
    const corridor = require("../services/route-corridor-service") as typeof import("../services/route-corridor-service");
    const { coarsePosition } = require("../owner-features/hidden-position") as typeof import("../owner-features/hidden-position");
    const { OWNER_FEATURE_REGISTRY } = require("../owner-features/registry") as typeof import("../owner-features/registry");
    const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
    const { captureTools, textOf } = require("./rfb-sok-ukjente-ord-bakeri-sted.test") as typeof import("./rfb-sok-ukjente-ord-bakeri-sted.test");

    const ids = new Map<string, string>();
    const mk = (name: string, city: string, at: Point): void => {
      const slug = name.replace(/[^a-zA-Z]/g, "").toLowerCase();
      const a = (marketplaceRegistry as any).register({
        name, description: `${name} selger mat fra egen gård.`, provider: name, contactEmail: `${slug}@example.invalid`,
        url: `https://${slug}.example.invalid`, role: "producer", location: { ...at, city },
        categories: ["honey"], tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      db.prepare("UPDATE agents SET trust_score = 0.5, geo_precision = 'address' WHERE id = ?").run(a.id);
      knowledgeService.upsertKnowledge(a.id, { products: [{ name: "Lynghonning", category: "honey" }] as any, address: "Gardsvegen 12" } as any);
      db.prepare("UPDATE agent_knowledge SET verification_status = 'verified', verified_second_line = 0 WHERE agent_id = ?").run(a.id);
      db.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, availability_source) VALUES (?, ?, 'Lynghonning', 'lynghonning', 120, 'stk', 'in_stock', 'enrichment')").run(`p-${a.id}`, a.id);
      ids.set(name, a.id);
    };
    mk(HIDDEN, "Skjulbygda", FARM_A);
    mk(VISIBLE, "Synligbygda", { lat: 60.8003, lng: 11.0901 });
    // Same score as the hidden one in a search without a place, one on each side of FARM_A and FARM_B in latitude.
    mk("Nabogården Honning", "Nabobygda", { lat: 60.7951, lng: 11.0702 });
    mk("Åsgården Honning", "Nabobygda", { lat: 60.8101, lng: 11.1203 });
    const hiddenId = ids.get(HIDDEN)!;
    const visibleId = ids.get(VISIBLE)!;
    const moveTo = (id: string, p: Point) => { db.prepare("UPDATE agents SET lat = ?, lng = ? WHERE id = ?").run(p.lat, p.lng, id); (marketplaceRegistry as any).invalidateCache?.(); };

    const live = OWNER_FEATURE_REGISTRY.map((e) => (e.key === "contact.address" ? { ...e, status: "live" as const } : e));
    const enforceOn = (on: boolean) => {
      setEnv("OWNER_FEATURES_ENFORCE", on ? "1" : null);
      setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", on ? `rfb:${hiddenId},rfb:${visibleId}` : null);
      enforce.__setEnforceRegistryForTesting(on ? live : null);
    };

    const { catalogRouter } = require("./marketplace-catalog") as typeof import("./marketplace-catalog");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => { req.lang = "no"; next(); });
    app.use("/api/marketplace", (require("./marketplace") as typeof import("./marketplace")).default as any);
    app.use("/api/marketplace/catalog", catalogRouter as any);
    app.use("/", (require("./a2a") as typeof import("./a2a")).default as any);
    app.use((require("./seo") as typeof import("./seo")).default as any);
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const call = (path: string, body?: unknown) => new Promise<string>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({
        host: "127.0.0.1", port, path, agent: false, method: payload ? "POST" : "GET",
        headers: { "User-Agent": "Mozilla/5.0 Chrome/131.0.0.0", Host: "rettfrabonden.com", ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}) },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      req.on("error", reject);
      req.end(payload);
    });
    const tools = captureTools();

    /** What each surface says about one producer, searched from `o`. */
    const surfaces = async (o: Point, name: string): Promise<Record<string, any>> => {
      const id = ids.get(name)!;
      const card = (await call(`/sok?q=honning&lat=${o.lat}&lng=${o.lng}&radius=50`)).split('class="pc-name"').find((c) => c.includes(`>${name}<`)) ?? "";
      // The producer's own part of an MCP text: from its numbered name to the next one.
      const lines = (text: string) => text.split(/\n(?=\*\*\d+\. )/).filter((l) => l.includes(name)).join("\n");
      const offerOf = (answer: any) => answer?.offers?.find((x: any) => x.producer.agent_id === id)?.producer;
      const byId = (rows: any[]) => rows?.find((r) => r.agent.id === id);
      const a2a = JSON.parse(await call("/a2a", { jsonrpc: "2.0", id: "1", method: "message/send", params: { message: { role: "user", parts: [{ kind: "data", data: { categories: ["honey"], location: o, maxDistanceKm: 50 } }] } } }));
      const a2aText = JSON.parse(await call("/a2a", { jsonrpc: "2.0", id: "2", method: "message/send", params: { message: { role: "user", parts: [{ kind: "text", text: "honning Hamar" }] } } }));
      return {
        sok: (card.match(/class="pc-(?:city|loc|meta)[^"]*"[^>]*>[\s\S]*?<\/div>/)?.[0] ?? card.slice(0, 1500)).replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]*>/g, " "),
        search: byId(JSON.parse(await call(`/api/marketplace/search?q=honning&lat=${o.lat}&lng=${o.lng}&radius=50`)).results),
        name: byId(JSON.parse(await call(`/api/marketplace/search?q=${encodeURIComponent(name)}&lat=${o.lat}&lng=${o.lng}&radius=50`)).results),
        discover: byId(JSON.parse(await call("/api/marketplace/discover", { categories: ["honey"], location: o, maxDistanceKm: 50 })).results),
        mcpSearch: lines(textOf(await tools.get("lokal_search")!({ query: "honning", limit: 10, lat: o.lat, lng: o.lng, radius_km: 50 }))),
        mcpDiscover: lines(textOf(await tools.get("lokal_discover")!({ categories: ["honey"], lat: o.lat, lng: o.lng, maxDistanceKm: 50, limit: 10 }))),
        mcpOffers: offerOf(JSON.parse(textOf(await tools.get("lokal_find_offers")!({ items: ["lynghonning"], lat: o.lat, lng: o.lng, radius_km: 50 })))[0]),
        a2a: byId(a2a.result?.artifacts?.[0]?.parts?.[0]?.data?.agents),
        a2aText: byId(a2aText.result?.artifacts?.[0]?.parts?.[0]?.data?.agents),
        offers: offerOf(JSON.parse(await call(`/api/marketplace/catalog/offers?q=lynghonning&lat=${o.lat}&lng=${o.lng}&radius_km=50`))),
      };
    };

    /** Everything discover(), the offers and /reise answer over many origins and radii, as text. */
    const probe = async (): Promise<string[]> => {
      const out: string[] = [];
      const strip = (r: any[]) => r.map((x) => [x.agent.name, x.relevanceScore, x.matchReasons, x.agent.location]);
      const ask = (q: any) => strip(marketplaceRegistry.discover({ role: "producer", limit: 20, offset: 0, ...q }, undefined, { trackDiscovery: false }));
      out.push(JSON.stringify([ask({ categories: ["honey"] }), ask({}), ask({ _nameQuery: "honning" })]));
      for (let i = -3; i <= 3; i++) for (let j = -3; j <= 3; j++) {
        const location = { lat: 60.8 + i * 0.031, lng: 11.1 + j * 0.057 };
        for (const maxDistanceKm of [1, 2, 3, 4, 5, 6, 8, 10, 15]) {
          const offers = await findOffers({ q: "lynghonning", ...location, radiusKm: maxDistanceKm, limit: 5 });
          out.push(JSON.stringify([
            ask({ categories: ["honey"], location, maxDistanceKm }), ask({ _nameQuery: "honning", location, maxDistanceKm }),
            offers.offers.map((o) => [o.producer.name, o.producer.distance_km, (o.producer as any).distance_label]),
          ]));
        }
        out.push(JSON.stringify(corridor.loadRfbCandidates({ minLat: location.lat, maxLat: location.lat + 0.03, minLng: location.lng, maxLng: location.lng + 0.05 }, db)
          .map((c) => [c.name, c.lat, c.lng, c.precision])));
      }
      return out;
    };

    // ── enforcement off: as it always was (h3's baseline, and the negative control of h1 and h2) ──
    const before = new Map<Point, Record<string, any>>();
    for (const o of ORIGINS) before.set(o, await surfaces(o, VISIBLE));
    const exact = (o: Point, p: Point) => haversineDistanceKm(o.lat, o.lng, p.lat, p.lng);
    {
      const s = await surfaces(ORIGINS[1], HIDDEN);
      ok(s.search?.agent.location.distanceKm === exact(ORIGINS[1], FARM_A) && s.offers?.distance_km > 0 && NUMBER_WITH_UNIT.test(s.sok) && /km/.test(s.mcpSearch) && /km/.test(s.mcpDiscover) && s.mcpOffers?.distance_km > 0 && s.a2a?.agent.location.distanceKm > 0 && s.a2aText?.agent.location.distanceKm > 0,
        "h3a: enforcement off: every surface has the exact distance, as before", s);
    }

    // ── the owner shows only the place ──
    enforceOn(true);
    setOwnerFeatureValue("rfb", hiddenId, "contact.address", "place", { actor: "owner" }, { db, registry: live });

    for (const [i, o] of ORIGINS.entries()) {
      const s = await surfaces(o, HIDDEN);
      ok(s.sok.trim().length > 0 && !NUMBER_WITH_UNIT.test(s.sok) && /omtrentlig posisjon/.test(s.sok), `h1a: point ${i + 1}: the card on /sok says «omtrentlig posisjon», no distance`, s.sok);
      for (const key of ["search", "name", "discover", "a2a", "a2aText"]) {
        const r = s[key];
        const loc = r?.agent.location;
        ok(!!r && loc.distanceKm === undefined && loc.distanceLabel === "i Skjulbygda-området" && loc.geoPrecision === "city" && loc.lat === undefined && !NUMBER_WITH_UNIT.test(JSON.stringify([loc, r.matchReasons])),
          `h1b: point ${i + 1}: ${key}: the place in words, no distance in location or matchReasons`, r && [loc, r.matchReasons]);
      }
      for (const key of ["mcpSearch", "mcpDiscover"]) {
        ok(s[key].includes(HIDDEN) && !/\d\s?km/.test(s[key]) && s[key].includes("i Skjulbygda-området"), `h1c: point ${i + 1}: ${key}: listed without a distance`, s[key]);
      }
      for (const key of ["offers", "mcpOffers"]) {
        ok(!!s[key] && s[key].distance_km === null && s[key].distance_label === "i Skjulbygda-området", `h1d: point ${i + 1}: ${key}: the offer has no distance_km`, s[key]);
      }
    }

    // ── h2: nothing the search answers depends on where in the cell the farm is ──
    ok(JSON.stringify(coarsePosition(FARM_A.lat, FARM_A.lng)) === '{"lat":60.8,"lng":11.1}' && JSON.stringify(coarsePosition(FARM_B.lat, FARM_B.lng)) === '{"lat":60.8,"lng":11.1}' && exact(FARM_A, FARM_B) > 5,
      "h2a: the two test positions are one grid cell, more than 5 km apart");
    const atA = await probe();
    moveTo(hiddenId, FARM_B);
    const atB = await probe();
    const differing = atA.map((x, i) => [x, atB[i]]).filter(([a, b]) => a !== b);
    ok(differing.length === 0, "h2b: 49 points and nine radii: the same scores, radius cuts, order, offers and /reise rows for both positions", { of: atA.length, differing: differing.length, first: differing[0] });
    ok(atA.some((x) => x.includes(HIDDEN)) && atA.some((x) => !x.includes(HIDDEN)), "h2c: the probe has answers with the farm and answers without it (the radius still works)");
    moveTo(hiddenId, FARM_A);
    {
      const at = db.prepare("SELECT lat, lng FROM agents WHERE id = ?").get(visibleId) as Point;
      moveTo(visibleId, { lat: at.lat + 0.004, lng: at.lng });
      const moved = await probe();
      moveTo(visibleId, at);
      ok(moved.filter((x, i) => x !== atA[i]).length > 300, "h2d: the same probe sees a visible producer move 450 metres");
    }

    // ── h3: a producer with a visible address is unchanged ──
    for (const [i, o] of ORIGINS.entries()) {
      const s = await surfaces(o, VISIBLE);
      // The number in front of a name in the MCP texts is its place in the list, which may shift.
      const plain = (x: any) => JSON.stringify(x).replace(/\b\d+\. /g, "").replace(/discoveryCount":\d+/g, "");
      ok(plain(s) === plain(before.get(o)) && s.search.agent.location.distanceKm === exact(o, { lat: 60.8003, lng: 11.0901 }),
        `h3b: point ${i + 1}: the visible producer has the same answer on every surface, exact distance included`, Object.keys(s).filter((k) => plain(s[k]) !== plain(before.get(o)![k])).map((k) => [k, s[k], before.get(o)![k]]));
    }

    // ── h4: the place lookup ──
    const place = async (name: string) => JSON.parse(await call(`/api/marketplace/geocode?place=${name}`)).result;
    {
      const hiddenPlace = await place("Skjulbygda");
      const visiblePlace = await place("Synligbygda");
      ok(hiddenPlace?.lat === 60.8 && hiddenPlace?.lng === 11.1, "h4a: a place known only from the hidden producer: the coarse position", hiddenPlace);
      ok(visiblePlace?.lat === 60.8003 && visiblePlace?.lng === 11.0901, "h4b: a place known from a visible producer: as before", visiblePlace);
      const otherSpellings = ["Synligbygda, Norge", "2350 Synligbygda"];
      for (const name of otherSpellings) ok((await place(encodeURIComponent(name)))?.lat === 60.8003, `h4b: «${name}» too`);
      setOwnerFeatureValue("rfb", visibleId, "contact.address", "place", { actor: "owner" }, { db, registry: live });
      const after = await place("Synligbygda");
      ok(after?.lat === 60.8 && after?.lng === 11.1, "h4c: hidden after it was looked up: the exact position is not remembered", after);
      for (const name of otherSpellings) {
        const other = await place(encodeURIComponent(name));
        ok(other?.lat === 60.8 && other?.lng === 11.1, `h4c: … nor under «${name}»`, other);
      }
      setOwnerFeatureValue("rfb", visibleId, "contact.address", "address", { actor: "owner" }, { db, registry: live });
    }

    // ── h5: /reise ──
    {
      const polyline = Array.from({ length: 101 }, (_, i) => ({ lat: 60.3 + i / 100, lng: 11.05 }));
      corridor.__clearRouteCacheForTesting();
      const r = await corridor.corridorSearch({
        from: "Oslo", to: "Lillehammer", rfbDb: db, maxDetourKm: 20, minSeparationKm: 0, sources: ["rfb"],
        provider: { id: "stub", kind: "road", fetchRoute: async () => ({ polyline, distanceKm: 120, durationMinutes: 90, provider: "stub", kind: "road" }) } as any,
      });
      const item = r.approximate.flatMap((g) => g.items).find((x) => x.name === HIDDEN);
      ok(r.stops.length > 0 && r.stops.every((s) => typeof s.detourKm === "number") && !r.stops.some((s) => s.name === HIDDEN) && item?.label === "i Skjulbygda-området",
        "h5: the hidden producer is an approximate place on the route, never a stop with a distance", { stops: r.stops.map((s) => s.name), item });
      corridor.__clearRouteCacheForTesting();
    }

    // ── h6: fail closed ──
    {
      console.error = () => { /* the lookup logs its failure */ };
      enforce.__setEnforceRegistryForTesting([]);
      const r = marketplaceRegistry.discover({ role: "producer", categories: ["honey"], location: ORIGINS[0], maxDistanceKm: 50, limit: 20, offset: 0 } as any, undefined, { trackDiscovery: false });
      const km = (name: string) => r.find((x) => x.agent.id === ids.get(name))?.agent.location?.distanceKm;
      ok(r.length === 4 && km(HIDDEN) === undefined && km(VISIBLE) === undefined && typeof km("Nabogården Honning") === "number",
        "h6: the choices cannot be read: no distance for the profiles that can have made one, the others as before", r.map((x) => [x.agent.name, x.agent.location]));
    }
  } catch (err: any) {
    ok(false, "unexpected error", String(err?.stack || err));
  } finally {
    console.log = prevLog;
    console.error = prevError;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    enforce.__setEnforceRegistryForTesting(null);
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    geocoding.__setGeocodingFetchForTesting();
    geocoding.__clearGeocodeCacheForTesting();
    __setDbForTesting(prevDb as any);
    (require("../services/marketplace-registry") as any).marketplaceRegistry.invalidateCache?.();
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSkjultAdresseAvstandTests({ log: process.argv.includes("--log") }).then((r) => {
    for (const f of r.failures) console.log(f);
    console.log(`rfb-skjult-adresse-avstand: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
