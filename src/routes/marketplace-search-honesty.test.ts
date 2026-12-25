/**
 * marketplace-search-honesty.test.ts — dev-request
 * 2026-07-25-reisesok-korridor-discovery-og-naerhetssok, Fase 0 fixes
 * 0b / 0d / 0e / 0f / 0g(ii).
 *
 * Every case below is a search result that ACTIVELY MISLED users in
 * production on 2026-07-25 (all four symptoms measured live against
 * rettfrabonden.com that day):
 *
 *   0b  `honning Vadsø` → 0 hits in Vadsø → the auto-expand ladder dropped the
 *       geo filter entirely and returned Tønsberg / Melhus / Røros, while the
 *       response still said geoFiltered:true, geoSource:"hardcoded" and
 *       carried no note. The expansion built a NEW query object and never
 *       cleared `parsed.location`, so the reporting line could not know.
 *
 *   0d  `gårdsutsalg i Agder` → Sørum (277 km), Stange (318 km), Stavanger
 *       (120 km) all at relevanceScore 0.750, with the single real Agder
 *       producer ranked 6th. Any query containing gård/bakeri/marked/… set
 *       _nameQuery and took a branch that skipped geo SQL entirely and gave
 *       every hit the same flat score.
 *
 *   0e  `nær meg` → nationwide trust-ranked list, geoFiltered:false, no
 *       signal. «nær», «meg», «her», «hvor» are all stopwords, so the query
 *       parsed to nothing at all.
 *
 *   0f  Proximity search was impossible without typing text: the endpoint
 *       hard-400'd without ?q=.
 *
 *   0g(ii) SECURITY — the endpoint auto-started up to 2 seller conversations
 *       for every JSON-accepting client, i.e. for every MCP/AI caller, even
 *       though `lokal_search` / `lokal_discover` declare readOnlyHint:true.
 *
 * Harness mirrors admin-blocklist-manual-entry.test.ts (real init.ts schema in
 * an in-memory DB, the REAL router exercised through router.handle(), no
 * supertest, no network) — except the /search handler is async, so the caller
 * returns a promise resolved from res.json(). The geocoder's HTTP seam is
 * stubbed via __setGeocodingFetchForTesting so no Kartverket call is made.
 *
 * Exported runMarketplaceSearchHonestyTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/marketplace-search-honesty.test.ts
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import {
  __setGeocodingFetchForTesting,
  __clearGeocodeCacheForTesting,
} from "../services/geocoding-service";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface RouteResult {
  status: number;
  body: any;
}

function callRoute(
  router: any,
  opts: { method?: string; url: string; query?: Record<string, string>; headers?: Record<string, string>; body?: any },
): Promise<RouteResult> {
  return new Promise((resolve) => {
    const headers = opts.headers || {};
    const req: any = {
      method: opts.method || "GET",
      url: opts.url,
      query: opts.query || {},
      headers,
      // Router.handle() is driven directly here, bypassing express.json() —
      // POST /discover reads req.body, so a body-bearing call must set it
      // itself (mirrors what the real json() middleware would have parsed).
      body: opts.body,
      ip: "127.0.0.1",
      get(name: string) { return headers[name.toLowerCase()]; },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { resolve({ status: this.statusCode, body: payload }); return this; },
      setHeader() { return this; },
      send(payload: any) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    router.handle(req, res, (err?: any) => {
      if (err) resolve({ status: 500, body: { error: String(err) } });
    });
  });
}

// ── Test fixture: five producers whose positions reproduce the live bugs ──
// Coordinates are the real ones for these towns.
const AGDER = { lat: 58.5, lng: 7.5 };           // MAJOR_CITIES "agder", radius 90
const VADSO = { lat: 70.0803, lng: 29.7309 };    // MAJOR_CITIES "vadsø", radius 25

interface SeedAgent {
  id: string; name: string; city: string; lat: number | null; lng: number | null;
  categories: string[]; trust: number; tags?: string[];
}

const SEED: SeedAgent[] = [
  // 0d — one real Agder producer, three high-trust far-away namesakes.
  { id: "a-agder",     name: "Sørlandet Gårdsutsalg", city: "Lyngdal",   lat: 58.1376, lng: 7.0700,  categories: [],        trust: 0.40 },
  { id: "a-sorum",     name: "Sørum Gårdsutsalg",     city: "Sørum",     lat: 59.9833, lng: 11.2333, categories: [],        trust: 0.95 },
  { id: "a-stange",    name: "Stange Gårdsutsalg",    city: "Stange",    lat: 60.7167, lng: 11.1833, categories: [],        trust: 0.93 },
  { id: "a-stavanger", name: "Stavanger Gårdsutsalg", city: "Stavanger", lat: 58.9700, lng: 5.7331,  categories: [],        trust: 0.90 },
  // 0b — honey producers, none anywhere near Vadsø.
  { id: "a-honning-1", name: "Tønsberg Birøkt",       city: "Tønsberg",  lat: 59.2675, lng: 10.4076, categories: ["honey"], trust: 0.80 },
  { id: "a-honning-2", name: "Melhus Honning",        city: "Melhus",    lat: 63.2833, lng: 10.2833, categories: ["honey"], trust: 0.78 },
  { id: "a-honning-3", name: "Røros Honning",         city: "Røros",     lat: 62.5743, lng: 11.3834, categories: ["honey"], trust: 0.76 },
  // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter — fish
  // producers, none carrying the "fresh" tag (matches the live measurement:
  // almost no producer carries these descriptive tags).
  { id: "a-fisk-1", name: "Nordfjord Sjømat", city: "Nordfjordeid", lat: null, lng: null, categories: ["fish"], trust: 0.70 },
  { id: "a-fisk-2", name: "Lofoten Fiskeri",  city: "Svolvær",      lat: null, lng: null, categories: ["fish"], trust: 0.65 },
  // Dairy producers — one genuinely tagged "budget", so the hard filter must
  // still select it (real coverage, not everyone).
  { id: "a-meieri-budget", name: "Rimelig Gårdsost", city: "Gausdal", lat: null, lng: null, categories: ["dairy"], trust: 0.55, tags: ["budget"] },
  { id: "a-meieri-plain",  name: "Fjellgardens Ysteri", city: "Vågå", lat: null, lng: null, categories: ["dairy"], trust: 0.60 },
  // Organic — one genuinely tagged, so "økologisk"/"organic" keeps its
  // selective effect where the data is real (AC4). Debio-verified: since
  // økologi S0 (dev-request 2026-10-28-rfb-okologisk-merking-…) an organic tag
  // only counts for a producer with a valid Debio status (debio_verified = 1).
  { id: "a-fisk-organic", name: "Øko Fiskehus", city: "Kristiansund", lat: null, lng: null, categories: ["fish"], trust: 0.72, tags: ["organic"] },
  // Independent-review finding on PR #823: the geo auto-expand ladder must
  // re-capture tagsRelaxed per step, not just the first (narrow) call — an
  // untagged near producer + a genuinely "budget"-tagged far producer, so
  // the default-radius call sees only the untagged one (tags dropped) and
  // the widened ladder call sees both (tags genuinely applied).
  { id: "a-alta-near",  name: "Alta Nærmeieri",   city: "Alta", lat: 69.9789, lng: 23.2716, categories: ["dairy"], trust: 0.50 },
  { id: "a-alta-far",   name: "Fjernost Billig",  city: "Alta", lat: 70.3289, lng: 23.2716, categories: ["dairy"], trust: 0.50, tags: ["budget"] },
];

function seedAgents(db: Database.Database): void {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO agents
      (id, name, description, provider, contact_email, url, version, role, api_key,
       lat, lng, city, radius_km, categories, tags, skills, capabilities, languages,
       trust_score, is_active, is_verified, discovery_count, interaction_count,
       total_interactions, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, '1.0.0', 'producer', ?, ?, ?, ?, NULL, ?, ?, '[]', '{}', '["no"]',
            ?, 1, 0, 0, 0, 0, datetime('now'), datetime('now'))
  `);
  for (const a of SEED) {
    stmt.run(
      a.id, a.name, "Lokal produsent", "test", `${a.id}@example.no`, `https://${a.id}.example.no`,
      "key-" + a.id, a.lat, a.lng, a.city, JSON.stringify(a.categories), JSON.stringify(a.tags || []), a.trust,
    );
  }
  db.prepare("UPDATE agents SET debio_verified = 1 WHERE id = 'a-fisk-organic'").run();
}

/** Geocoder stub: only the two hardcoded places these tests need are ever hit. */
function stubGeocoder(): void {
  const notFound = () => ({ ok: false, status: 404, json: async () => ({}) } as unknown as Response);
  __setGeocodingFetchForTesting((async () => notFound()) as unknown as typeof fetch);
  __clearGeocodeCacheForTesting();
}

export async function runMarketplaceSearchHonestyTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(
      JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
    );
  }

  // Put the singleton back when we are done, so blocks that run after this
  // suite are not left reading our throwaway in-memory DB.
  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  __setDbForTesting(db as any);
  __initSchemaForTesting(db as any);
  seedAgents(db);
  stubGeocoder();

  const prevLogLevel = console.log;
  if (!log) console.log = () => { /* silence the registry's name-search chatter */ };

  try {
    const router = require("./marketplace").default;
    const { marketplaceRegistry } = require("../services/marketplace-registry") as
      typeof import("../services/marketplace-registry");
    const { isProximityIntent } = require("../services/marketplace-registry") as
      typeof import("../services/marketplace-registry");
    const { buildSearchNote, resolveSearchRadiusKm, isValidLatLng } = require("../utils/geo-query") as
      typeof import("../utils/geo-query");

    const convCount = () =>
      (db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n;

    // ════════════════════════════════════════════════════════════════
    // 0b — a geo-dropped result set must not claim to be geo-filtered
    // ════════════════════════════════════════════════════════════════
    {
      const r = await callRoute(router, { url: "/search", query: { q: "honning Vadsø" } });
      assertEq(r.status, 200, "0b: `honning Vadsø` → 200");
      assertTrue(r.body.count > 0, "0b: `honning Vadsø` returns the nationwide honey producers (the live symptom)");
      // THE regression: this was `true` on origin/main.
      assertEq(r.body.geoFiltered, false, "0b: geoFiltered is FALSE once the geo filter was dropped");
      assertEq(r.body.relaxed_filters, ["geo"], "0b: relaxed_filters names the dropped filter");
      assertTrue(typeof r.body.note === "string" && /hele Norge/.test(r.body.note),
        `0b: a human-readable note explains the widening (got ${JSON.stringify(r.body.note)})`);
      assertTrue(/Vadsø/.test(String(r.body.note)),
        "0b: the note names the place we found nothing near");
      assertEq(r.body.geoSource, "none", "0b: geoSource no longer advertises the abandoned geocode");
      assertEq(r.body.parsed.location, undefined, "0b: the echoed parsed block drops the location too");
      // Sanity: the far-away producers really are the ones returned.
      const names = r.body.results.map((x: any) => x.agent.name);
      assertTrue(names.some((n: string) => /Tønsberg|Melhus|Røros/.test(n)),
        `0b: the returned producers are the far-away ones (${names.join(", ")})`);
    }

    // A geo search that DOES find something locally stays honestly filtered.
    {
      const r = await callRoute(router, {
        url: "/search",
        query: { q: "gårdsutsalg", lat: String(AGDER.lat), lng: String(AGDER.lng), radius: "90" },
      });
      assertEq(r.body.geoFiltered, true, "0b: a genuinely geo-filtered search still reports geoFiltered:true");
      assertEq(r.body.relaxed_filters, undefined, "0b: …with no relaxed_filters");
      assertEq(r.body.note, undefined, "0b: …and no relaxation note");
    }

    // ════════════════════════════════════════════════════════════════
    // 0d — name search must not switch geo filtering off
    // ════════════════════════════════════════════════════════════════
    {
      // Since A2A dev-request 2026-12-25-rfb-sok-gardsbutikk-og-lokalmat-med-sted
      // «gårdsutsalg» next to a place is no name search; the expectations on its
      // answer below still hold. «gård i Agder» is the name search that keeps
      // the bug's precondition, and gets the same expectations.
      const parsed = marketplaceRegistry.parseNaturalQuery("gårdsutsalg i Agder");
      assertTrue(!(parsed as any)._nameQuery, "0d: `gårdsutsalg i Agder` is no longer a name search");
      const byName = marketplaceRegistry.parseNaturalQuery("gård i Agder");
      assertTrue(!!(byName as any)._nameQuery,
        "0d: `gård i Agder` really does take the _nameQuery branch (the bug's precondition)");
    }
    {
      const r = await callRoute(router, { url: "/search", query: { q: "gård i Agder" } });
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      const d = r.body.results[0]?.agent?.location?.distanceKm;
      assertEq(names[0], "Sørlandet Gårdsutsalg", `0d: name search: the in-region Agder producer ranks FIRST (got ${names.join(", ")})`);
      assertTrue(!names.includes("Sørum Gårdsutsalg") && !names.includes("Stange Gårdsutsalg"),
        `0d: name search: the 277 km / 318 km namesakes are gone (got ${names.join(", ")})`);
      // Since A2A dev-request 2026-12-25-rfb-fylke-fra-postregisteret-og-fylkessok
      // a fylke is no circle: the producers in it, and no distance from its middle.
      assertEq(d, undefined, "0d: name search: no distance from the middle of Agder");
    }
    {
      const r = await callRoute(router, { url: "/search", query: { q: "gårdsutsalg i Agder" } });
      assertEq(r.status, 200, "0d: `gårdsutsalg i Agder` → 200");
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      const scores: number[] = r.body.results.map((x: any) => x.relevanceScore);
      assertTrue(names.length > 0, "0d: returns results");
      assertEq(names[0], "Sørlandet Gårdsutsalg",
        `0d: the in-region Agder producer ranks FIRST (got ${names.join(", ")})`);
      assertTrue(!names.includes("Sørum Gårdsutsalg") && !names.includes("Stange Gårdsutsalg"),
        `0d: the 277 km / 318 km namesakes are gone (got ${names.join(", ")})`);
      assertTrue(new Set(scores).size === scores.length || scores.length === 1,
        `0d: scores are no longer a flat 0.750 tie (got ${JSON.stringify(scores)})`);
      const d = r.body.results[0]?.agent?.location?.distanceKm;
      assertEq([d, r.body.geoRadiusKm, r.body.geoFiltered], [undefined, undefined, true], "0d: … nor here, and no radius");
    }

    // …but a pure name lookup with NO location must still find the producer
    // wherever they are (the "Erga Gårdsutsalg" regression guard).
    {
      const r = await callRoute(router, { url: "/search", query: { q: "Stange Gårdsutsalg", heleNorge: "true" } });
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      assertTrue(names.includes("Stange Gårdsutsalg"),
        `0d: a name lookup with no location still finds the producer (got ${names.join(", ")})`);
    }
    // …and a name lookup whose target is far from the user is not silently
    // swallowed just because a location was resolved.
    {
      const r = await callRoute(router, {
        url: "/search",
        query: { q: "Stange Gårdsutsalg", lat: String(VADSO.lat), lng: String(VADSO.lng), radius: "25" },
      });
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      assertTrue(names.includes("Stange Gårdsutsalg"),
        `0d: a named producer far from the user is still returned, not hidden (got ${names.join(", ")})`);
    }

    // ════════════════════════════════════════════════════════════════
    // B1 (review follow-up) — the name-search carve-out must be HONEST
    // ════════════════════════════════════════════════════════════════
    // filterNameCandidatesByGeo() deliberately keeps far-away name matches when
    // nothing is in range (so "Erga Gårdsutsalg" is still findable from Oslo).
    // But `geoDropped` was only ever set inside the auto-expand ladder, and the
    // ladder never runs for a name match — so the response claimed
    // geoFiltered:true, geoRadiusKm:10 while listing producers 28 / 92 / 289 km
    // away, at a flat 0.700 each (the min(SPREAD, d/maxKm*SPREAD) grading
    // saturates once every candidate is out of range, so 0d's fix was undone
    // too). This is the exact request the reviewer reproduced.
    {
      const r = await callRoute(router, {
        url: "/search",
        query: { q: "gårdsutsalg", lat: "59.9139", lng: "10.7522", radius: "10" },
      });
      assertEq(r.status, 200, "B1: name query + tight radius → 200");
      assertTrue(r.body.count > 0, "B1: the far-away name matches are still returned (carve-out preserved)");

      const dists: number[] = r.body.results.map((x: any) => x.agent?.location?.distanceKm ?? 0);
      assertTrue(dists.every((d) => d > 10),
        `B1: every result really is outside the requested 10 km (got ${dists.map((d) => d.toFixed(0)).join(", ")})`);

      // THE regression: all four of these were wrong on the first branch pass.
      assertEq(r.body.geoFiltered, false,
        "B1: geoFiltered is FALSE — the 10 km filter was NOT applied to these results");
      assertEq(r.body.relaxed_filters, ["geo"], "B1: relaxed_filters names the dropped filter");
      assertEq(r.body.geoRadiusKm, undefined, "B1: geoRadiusKm no longer advertises the abandoned 10 km");
      assertTrue(typeof r.body.note === "string" && /hele Norge/.test(r.body.note),
        `B1: a note explains the widening (got ${JSON.stringify(r.body.note)})`);
      assertTrue(/gårdsutsalg/.test(String(r.body.note)),
        "B1: the note names what was searched for, not just the place");

      // Score saturation: 0.700 / 0.700 / 0.700 previously.
      const scores: number[] = r.body.results.map((x: any) => x.relevanceScore);
      assertTrue(new Set(scores).size === scores.length,
        `B1: scores are distinct again, not a saturated tie (got ${JSON.stringify(scores)})`);
      // …and still ordered nearest-first.
      const sortedByDist = [...dists].sort((a, b) => a - b);
      assertEq(dists, sortedByDist,
        `B1: results are ordered nearest-first (got ${dists.map((d) => d.toFixed(0)).join(", ")})`);
    }
    {
      // Control: when the name match IS in range, nothing is relaxed.
      const r = await callRoute(router, {
        url: "/search",
        query: { q: "gårdsutsalg", lat: String(AGDER.lat), lng: String(AGDER.lng), radius: "90" },
      });
      assertEq(r.body.geoFiltered, true, "B1 control: an in-range name match stays honestly geo-filtered");
      assertEq(r.body.relaxed_filters, undefined, "B1 control: …with no relaxed_filters");
      assertEq(r.body.geoRadiusKm, 90, "B1 control: …and the requested radius is reported");
    }
    {
      // The broadly-reachable shape the reviewer flagged: an indicator word
      // plus browser coordinates in a sparse area.
      const r = await callRoute(router, {
        url: "/search",
        query: { q: "gårdsutsalg nær meg", lat: String(VADSO.lat), lng: String(VADSO.lng), radius: "25" },
      });
      assertEq(r.body.geoFiltered, false,
        "B1: «gårdsutsalg nær meg» from Vadsø does not claim a geo filter it did not apply");
      // «gårdsutsalg nær meg» is the keyword «farm-shop» near a position (A2A
      // dev-request 2026-12-25-rfb-sok-gardsbutikk-og-lokalmat-med-sted), and
      // no producer in this fixture is marked as one, so both went.
      assertEq(r.body.relaxed_filters, ["geo", "tags"], "B1: …and says which filters went");
    }

    // ════════════════════════════════════════════════════════════════
    // 0e — «nær meg» is an intent, not a stopword
    // ════════════════════════════════════════════════════════════════
    assertTrue(isProximityIntent("nær meg"), "0e: 'nær meg' detected as proximity intent");
    assertTrue(isProximityIntent("hvor er nærmeste gårdsbutikk"), "0e: 'hvor er nærmeste …' detected");
    assertTrue(isProximityIntent("honning i nærheten"), "0e: 'i nærheten' detected");
    assertTrue(isProximityIntent("farms near me"), "0e: English 'near me' detected");
    assertTrue(!isProximityIntent("honning nær Oslo"),
      "0e: the PREPOSITION 'nær <sted>' is NOT hijacked into a position request");
    assertTrue(!isProximityIntent("grønnsaker oslo"), "0e: a plain place search is not proximity intent");
    {
      const r = await callRoute(router, { url: "/search", query: { q: "nær meg" } });
      assertEq(r.status, 200, "0e: `nær meg` → 200");
      assertEq(r.body.needs_location, true, "0e: response signals needs_location:true");
      assertEq(r.body.geoFiltered, false, "0e: …and does not pretend to be geo-filtered");
      assertTrue(typeof r.body.note === "string" && /lat\/lng/.test(r.body.note),
        `0e: the note tells the caller how to supply a position (got ${JSON.stringify(r.body.note)})`);
      assertEq(r.body.parsed._proximityIntent, true, "0e: the parsed block carries the intent");
    }
    {
      // Same words, but the caller DID give us coordinates → no nagging.
      const r = await callRoute(router, {
        url: "/search",
        query: { q: "nær meg", lat: String(AGDER.lat), lng: String(AGDER.lng), radius: "90" },
      });
      assertEq(r.body.needs_location, undefined, "0e: with coordinates supplied, needs_location is absent");
      assertEq(r.body.geoFiltered, true, "0e: …and the search really is geo-filtered");
    }

    // ════════════════════════════════════════════════════════════════
    // 0f — proximity search without typing anything
    // ════════════════════════════════════════════════════════════════
    {
      const r = await callRoute(router, {
        url: "/search",
        query: { lat: String(AGDER.lat), lng: String(AGDER.lng), radius: "90" },
      });
      assertEq(r.status, 200, "0f: coordinates-only search returns 200 (was 400 'Mangler ?q=')");
      assertTrue(r.body.count > 0, `0f: …with results (got ${r.body.count})`);
      assertEq(r.body.geoFiltered, true, "0f: …honestly reported as geo-filtered");
      assertEq(r.body.geoSource, "browser", "0f: …sourced from the supplied browser position");
      // Honest radius reporting: only one seeded producer sits inside 90 km,
      // so the auto-expand ladder widens — and geoRadiusKm says so. What it
      // must never do is report a radius NARROWER than the one requested
      // (the fixed [50,100,200] ladder used to start below a 90 km request).
      assertTrue(typeof r.body.geoRadiusKm === "number" && r.body.geoRadiusKm >= 90,
        `0f: geoRadiusKm reports the radius actually applied and never narrows below the request (got ${r.body.geoRadiusKm})`);
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      assertTrue(names.includes("Sørlandet Gårdsutsalg"),
        `0f: the nearby producer is found without any text query (got ${names.join(", ")})`);
      assertTrue(!names.includes("Sørum Gårdsutsalg"),
        "0f: …and a 500 km-away producer is not");
    }
    {
      const r = await callRoute(router, { url: "/search", query: {} });
      assertEq(r.status, 400, "0f: neither q nor coordinates is still a 400");
      assertTrue(/lat/.test(String(r.body.error)),
        "0f: …and the error now mentions the coordinates alternative");
    }
    {
      const r = await callRoute(router, { url: "/search", query: { lat: "999", lng: "10" } });
      assertEq(r.status, 400, "0f: an out-of-range latitude is rejected, not treated as a position");
    }
    // Radius is user-adjustable, clamped like OpplevAgent's 1–500 km.
    assertEq(resolveSearchRadiusKm(undefined), 30, "0f: default radius unchanged at 30 km");
    assertEq(resolveSearchRadiusKm("75"), 75, "0f: caller-supplied radius honoured");
    assertEq(resolveSearchRadiusKm("9999"), 500, "0f: radius clamped to 500 km");
    assertEq(resolveSearchRadiusKm("0"), 30, "0f: zero radius falls back to the default");
    assertEq(resolveSearchRadiusKm("abc"), 30, "0f: garbage radius falls back to the default");
    assertTrue(isValidLatLng(60, 10), "0f: isValidLatLng accepts a real coordinate pair");
    assertTrue(!isValidLatLng(NaN, 10), "0f: isValidLatLng rejects NaN");
    assertTrue(!isValidLatLng(60, 999), "0f: isValidLatLng rejects an out-of-range longitude");

    // ════════════════════════════════════════════════════════════════
    // 0g(ii) — SECURITY: a read-only search must not email farmers
    // ════════════════════════════════════════════════════════════════
    {
      const before = convCount();
      const r = await callRoute(router, {
        url: "/search",
        query: { q: "gårdsutsalg" },
        // Exactly the header shape every MCP/AI client sends — this is what
        // used to trip the auto-conversation branch.
        headers: { accept: "application/json", "user-agent": "Claude-User/1.0" },
      });
      assertTrue(r.body.count > 0, "0g(ii): the AI-shaped request still gets its results");
      assertEq(convCount(), before,
        "0g(ii): NO conversation row was written for a read-only search by an AI client");
      assertEq(r.body.conversations, [], "0g(ii): …and the response reports no conversations");
    }
    {
      // The opt-in path still works for a caller that explicitly wants contact.
      const before = convCount();
      await callRoute(router, {
        url: "/search",
        query: { q: "gårdsutsalg", start_conversation: "true" },
        headers: { accept: "application/json", "user-agent": "Claude-User/1.0" },
      });
      assertTrue(convCount() > before,
        "0g(ii): ?start_conversation=true is still honoured (explicit opt-in preserved)");
    }

    // ════════════════════════════════════════════════════════════════
    // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter —
    // a hverdagslig adjektiv (fersk/billig/sesong/lokal/økologisk) must
    // never stille tømme et ellers korrekt treffbilde.
    // ════════════════════════════════════════════════════════════════
    for (const [q, label] of [
      ["fersk fisk", "NO"],
      ["fresh fish", "EN"],
    ] as const) {
      const r = await callRoute(router, { url: "/search", query: { q } });
      assertEq(r.status, 200, `tags(${label}): \`${q}\` → 200`);
      assertTrue(r.body.count >= 2,
        `tags(${label}): \`${q}\` still returns the fish producers even though none carry the "fresh" tag (got ${r.body.count})`);
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      assertTrue(names.includes("Nordfjord Sjømat") && names.includes("Lofoten Fiskeri"),
        `tags(${label}): both untagged fish producers survive (got ${names.join(", ")})`);
      assertTrue(Array.isArray(r.body.relaxed_filters) && r.body.relaxed_filters.includes("tags"),
        `tags(${label}): relaxed_filters names "tags" as dropped (got ${JSON.stringify(r.body.relaxed_filters)})`);
      assertTrue(typeof r.body.note === "string" && /fresh|fersk/i.test(r.body.note),
        `tags(${label}): the response says explicitly that a word-filter was dropped (got ${JSON.stringify(r.body.note)})`);
    }

    for (const [q, label] of [
      ["billig ost", "NO"],
      ["budget cheese", "EN"],
    ] as const) {
      const r = await callRoute(router, { url: "/search", query: { q } });
      assertTrue(r.body.count > 0,
        `tags(${label}): \`${q}\` no longer returns zero (got ${r.body.count})`);
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      assertTrue(names.includes("Rimelig Gårdsost"),
        `tags(${label}): the genuinely "budget"-tagged producer is in the result (got ${names.join(", ")})`);
    }

    // Control: a tag with REAL, structured coverage (organic/Debio) keeps its
    // SELECTIVE effect — it must not be softened away just because it CAN be.
    {
      const r = await callRoute(router, { url: "/search", query: { q: "økologisk fisk" } });
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      assertTrue(names.includes("Øko Fiskehus"),
        `tags: organic query still finds the organic-tagged fish producer (got ${names.join(", ")})`);
      assertTrue(!names.includes("Nordfjord Sjømat") && !names.includes("Lofoten Fiskeri"),
        `tags: …and does NOT fall back to the untagged fish producers — real coverage stays a hard filter (got ${names.join(", ")})`);
      assertEq(r.body.relaxed_filters, undefined,
        "tags: a tag filter that legitimately narrowed the set reports no relaxation");
    }

    // Regression guard: `categories` (real coverage for every producer) must
    // stay a hard filter — this dev-request only touches `tags`.
    {
      const r = await callRoute(router, { url: "/search", query: { q: "fisk", heleNorge: "true" } });
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      assertTrue(!names.includes("Tønsberg Birøkt"),
        `tags: category filter (fish vs honey) is unaffected — a honey producer is still excluded (got ${names.join(", ")})`);
    }

    // Independent-review finding (PR #823): the geo auto-expand ladder must
    // re-capture tagsRelaxed at EVERY step, not just the first (narrow) call.
    // `billig ost` from right next to the untagged near producer, default
    // radius (30 km): the first call sees only the untagged producer (tags
    // genuinely dropped), then the ladder widens and finds real
    // "budget"-tagged producers — the FINAL response must not still claim
    // "tags" was dropped once a real tag match has been found.
    {
      const r = await callRoute(router, {
        url: "/search",
        query: { q: "billig ost", lat: "69.9789", lng: "23.2716" },
      });
      assertEq(r.status, 200, "tags(ladder): `billig ost` near Alta → 200");
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      assertTrue(names.includes("Fjernost Billig"),
        `tags(ladder): the genuinely "budget"-tagged far producer is found once the ladder widens (got ${names.join(", ")})`);
      assertTrue(!names.includes("Alta Nærmeieri"),
        `tags(ladder): the untagged near producer is correctly excluded once a real tag match exists (got ${names.join(", ")})`);
      assertTrue(!(Array.isArray(r.body.relaxed_filters) && r.body.relaxed_filters.includes("tags")),
        `tags(ladder): relaxed_filters must NOT still claim "tags" was dropped — a real tag match was found by the widened call (got ${JSON.stringify(r.body.relaxed_filters)})`);
      assertTrue(!(typeof r.body.note === "string" && /fresh|fersk/i.test(r.body.note)),
        `tags(ladder): no tags-dropped note once the widened call genuinely applied the tag filter (got ${JSON.stringify(r.body.note)})`);
    }

    // Regression guard: a query whose CATEGORY filter already emptied the
    // candidate set (no meat producer in the fixture at all) must not report
    // tagsRelaxed — the tag filter never even ran on a non-empty set, so it
    // is not what caused the zero and must not claim to have been dropped.
    {
      const r = await callRoute(router, { url: "/search", query: { q: "billig kjøtt", heleNorge: "true" } });
      assertEq(r.body.count, 0, "tags: `billig kjøtt` still returns 0 (no meat producer exists at all)");
      assertEq(r.body.relaxed_filters, undefined,
        `tags: relaxed_filters is NOT ["tags"] when categories, not tags, caused the empty set (got ${JSON.stringify(r.body.relaxed_filters)})`);
      assertTrue(!(typeof r.body.note === "string" && /fresh|fersk/i.test(r.body.note)),
        "tags: no tags-dropped note when tags were never the cause");
    }

    // ════════════════════════════════════════════════════════════════
    // PR #823 round 4 / round-3 review finding: POST /api/marketplace/
    // discover (structured REST) never read discoverMeta.tagsRelaxed — a
    // dropped tag filter went unreported here even though the route's own
    // docstring documents `tags` as caller input. Same fixture, same
    // dev-request as the /search cases above.
    // ════════════════════════════════════════════════════════════════
    {
      const r = await callRoute(router, {
        method: "POST",
        url: "/discover",
        body: { categories: ["fish"], tags: ["fresh"] },
      });
      assertEq(r.status, 200, "discover: {fish, fresh} → 200");
      assertTrue(r.body.count > 0,
        `discover: still returns the untagged fish producers even though none carry "fresh" (got ${r.body.count})`);
      const names: string[] = r.body.results.map((x: any) => x.agent.name);
      assertTrue(names.includes("Nordfjord Sjømat") && names.includes("Lofoten Fiskeri"),
        `discover: both untagged fish producers survive (got ${names.join(", ")})`);
      assertTrue(Array.isArray(r.body.relaxed_filters) && r.body.relaxed_filters.includes("tags"),
        `discover: relaxed_filters names "tags" as dropped (got ${JSON.stringify(r.body.relaxed_filters)})`);
      assertTrue(typeof r.body.note === "string" && /fresh|fersk/i.test(r.body.note),
        `discover: the response says explicitly that a word-filter was dropped (got ${JSON.stringify(r.body.note)})`);
    }
    {
      // Control: a tag with real, structured coverage stays a selective
      // hard filter — no relaxation, no note.
      const r = await callRoute(router, {
        method: "POST",
        url: "/discover",
        body: { categories: ["dairy"], tags: ["budget"] },
      });
      assertEq(r.status, 200, "discover: {dairy, budget} → 200");
      // Fixture has TWO "budget"-tagged dairy producers (a-meieri-budget,
      // a-alta-far) plus one untagged (a-meieri-plain) — only the untagged
      // one must be excluded by a genuinely-applied hard filter.
      const names: string[] = r.body.results.map((x: any) => x.agent.name).sort();
      assertEq(names, ["Fjernost Billig", "Rimelig Gårdsost"],
        `discover: only the genuinely "budget"-tagged dairy producers are returned (got ${names.join(", ")})`);
      assertEq(r.body.relaxed_filters, undefined,
        "discover: a tag filter that legitimately narrowed the set reports no relaxation");
      assertEq(r.body.note, undefined, "discover: …and no note");
    }
    {
      // Control: no `tags` at all in the request → byte-identical to the
      // pre-round-4 response shape (no relaxed_filters key, no note key).
      const r = await callRoute(router, {
        method: "POST",
        url: "/discover",
        body: { categories: ["fish"] },
      });
      assertEq(r.status, 200, "discover: {fish} with no tags → 200");
      // Byte-identical control: undefined (and so, over real JSON, an absent
      // key — same as /search's relaxed_filters/note when nothing relaxed).
      assertEq(r.body.relaxed_filters, undefined, "discover: no tags in the request → no relaxed_filters");
      assertEq(r.body.note, undefined, "discover: …and no note");
    }

    // ── pure helper: the note builder ────────────────────────────────
    assertEq(buildSearchNote({}), undefined, "note: nothing to say → undefined");
    assertTrue(/Vadsø/.test(String(buildSearchNote({ geoDropped: true, geoPlaceLabel: "Vadsø" }))),
      "note: geo-dropped note names the place");
    assertTrue(/lat\/lng/.test(String(buildSearchNote({ needsLocation: true }))),
      "note: needs-location note asks for coordinates");
    assertTrue(/fresh|fersk/i.test(String(buildSearchNote({ tagsDropped: true }))),
      "note: tags-dropped note explains the dropped word-filter");
  } finally {
    console.log = prevLogLevel;
    __setGeocodingFetchForTesting();
    __clearGeocodeCacheForTesting();
    // Restore the singleton, but deliberately do NOT db.close() — nothing
    // else in the process owns this handle, and closing it would break any
    // straggler that captured it mid-run.
    if (prevDb) __setDbForTesting(prevDb as any);
  }

  return { passed, failed, failures };
}

// Standalone runner
if (require.main === module) {
  runMarketplaceSearchHonestyTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    // Explicit exit: requiring the route modules leaves background timers open.
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
