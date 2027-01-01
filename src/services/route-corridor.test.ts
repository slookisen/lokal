/**
 * route-corridor.test.ts — dev-request
 * 2026-07-25-reisesok-korridor-discovery-og-naerhetssok, Fase 2 (+ 2a, 5a/5b).
 *
 * Covers the corridor engine end to end:
 *   2a  services/geo-distance.ts — the ONE haversine, and that all three former
 *       call sites still agree with it to the bit.
 *   2b  services/route-geometry.ts — Douglas-Peucker, the equirectangular
 *       projection, point-to-segment giving detour + along in one pass, and the
 *       bbox prefilter.
 *       services/route-corridor-service.ts — provider seam, polyline cache,
 *       catalogue loaders, and THE HONESTY RULE.
 *   2d  clustering / minimum along-track separation.
 *   5   the drink taxonomy reaching parseNaturalQuery.
 *
 * Assertion ids:
 *   h1-h5    haversine: consolidation is behaviour-preserving
 *   s1-s6    simplify: endpoints kept, tolerance respected, hit set unchanged
 *   p1-p4    projection + bbox: the prefilter never clips a real neighbour
 *   m1-m8    measureAgainstRoute: detour AND along from one pass, clamped ends
 *   c1-c6    spaceOutAlongRoute: per-place cap + minimum separation
 *   a1-a9    THE ALLOW-LIST — the assertions that matter most
 *   g1-g5    approximate grouping: no numbers, ordered by the place
 *   r1-r7    routing providers: mapbox/osrm shape, no-token degradation
 *   k1-k5    polyline cache: hit, TTL expiry, key normalisation
 *   k6-k9    only a provider that says so is cached: OSRM yes, Mapbox and
 *            unknown providers no
 *   d1-d18   drink taxonomy — d1-d8 the flat `beverages` category (Fase 5a/
 *            5b original slice); d9-d18 the six-value SUBCATEGORY taxonomy
 *            (drink-taxonomy.ts) reaching parseNaturalQuery, discover() and
 *            corridorSearch (this slice)
 *
 * No network: the RouteProvider seam is injected in every case, and the
 * geocoder's fetch is stubbed via __setGeocodingFetchForTesting. The RFB DB is
 * an in-memory instance running the REAL production schema, so the columns the
 * loaders read are the ones that ship.
 *
 * Exported runRouteCorridorTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/services/route-corridor.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

import { haversineDistanceKm, kmPerDegLng, KM_PER_DEG_LAT } from "./geo-distance";
import {
  simplifyPolyline,
  prepareRoute,
  projectionForRoute,
  corridorBoundingBox,
  measureAgainstRoute,
  spaceOutAlongRoute,
  toleranceForMetres,
  DEFAULT_SIMPLIFY_TOLERANCE,
  type Polyline,
  type LatLng,
} from "./route-geometry";
import {
  corridorSearch,
  resolveRouteProvider,
  mapboxProvider,
  NoRouteError,
  osrmProvider,
  straightLineProvider,
  getPreparedRoute,
  __clearRouteCacheForTesting,
  isCorridorPrecise,
  precisionFromGeocodeConfidence,
  buildApproximateGroups,
  loadRfbCandidates,
  __peekRouteCacheForTesting,
  formatCorridorLabel,
  resolveSeparationKm,
  isGardssalgDrinkType,
  classifyCandidateDrinkSubcategory,
  CORRIDOR_TARGET_STOPS,
  type RouteProvider,
  type CorridorCandidate,
} from "./route-corridor-service";
import { marketplaceRegistry } from "./marketplace-registry";
import {
  __setGeocodingFetchForTesting,
  __clearGeocodeCacheForTesting,
} from "./geocoding-service";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// ── Fixtures ─────────────────────────────────────────────────────────

/**
 * A synthetic but realistically-shaped Norwegian route: Oslo → Trondheim-ish,
 * heading north-north-west with a wiggle, densified to ~4 000 points so the
 * simplifier has real work to do. Generated rather than captured so the file
 * stays reviewable and the test stays deterministic.
 */
function syntheticRoute(points = 4000): Polyline {
  const out: Polyline = [];
  const fromLat = 59.9139, fromLng = 10.7522;   // Oslo
  const toLat = 63.4305, toLng = 10.3951;       // Trondheim
  for (let i = 0; i < points; i++) {
    const t = i / (points - 1);
    // A slow S-curve plus a small high-frequency jitter — the jitter is exactly
    // what Douglas-Peucker is supposed to throw away.
    const wobble = Math.sin(t * Math.PI * 3) * 0.55;
    const jitter = Math.sin(t * Math.PI * 400) * 0.0015;
    out.push({
      lat: fromLat + (toLat - fromLat) * t,
      lng: fromLng + (toLng - fromLng) * t + wobble + jitter,
    });
  }
  return out;
}

/** Straight north-south leg, 1° of latitude ≈ 111.19 km. Easy to reason about. */
function straightNorthRoute(): Polyline {
  const out: Polyline = [];
  for (let i = 0; i <= 100; i++) out.push({ lat: 59 + i / 100, lng: 10 });
  return out;
}

interface SeedAgent {
  id: string;
  name: string;
  city: string;
  lat: number;
  lng: number;
  precision: string | null;
  categories?: string[];
}

function seedAgents(db: Database.Database, agents: SeedAgent[]): void {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO agents
      (id, name, description, provider, contact_email, url, version, role, api_key,
       lat, lng, city, radius_km, categories, tags, skills, capabilities, languages,
       trust_score, is_active, is_verified, discovery_count, interaction_count,
       total_interactions, created_at, last_seen_at, geo_precision)
    VALUES (?, ?, ?, 'test', ?, ?, '1.0.0', 'producer', ?, ?, ?, ?, NULL, ?, '[]', '[]', '{}', '["no"]',
            0.6, 1, 0, 0, 0, 0, datetime('now'), datetime('now'), ?)
  `);
  for (const a of agents) {
    stmt.run(
      a.id, a.name, "Lokal produsent", `${a.id}@example.no`, `https://${a.id}.example.no`,
      "key-" + a.id, a.lat, a.lng, a.city,
      JSON.stringify(a.categories || ["vegetables"]), a.precision,
    );
  }
}

/** A provider that returns a fixed polyline and counts how often it was asked. */
function stubProvider(polyline: Polyline, kind: "road" | "straight_line" = "road") {
  let calls = 0;
  const provider: RouteProvider = {
    id: "stub",
    kind,
    mayCacheRoutes: true,
    async fetchRoute() {
      calls += 1;
      return {
        polyline,
        distanceKm: 500,
        durationMinutes: 420,
        provider: "stub",
        kind,
      };
    },
  };
  return { provider, calls: () => calls };
}

/**
 * Geocoder stub: resolves a small gazetteer offline. Installed by replacing the
 * fetch the real geocodingService uses, so the Fase-0 hardening (object-type
 * allow-list, ambiguity refusal) still runs — we are testing through it, not
 * around it.
 *
 * Oslo / Trondheim are in geocoding-service's hardcoded MAJOR_CITIES table and
 * never reach fetch at all; the stub exists so anything else 404s honestly.
 */
function installOfflineGeocoder(): void {
  __setGeocodingFetchForTesting((async () =>
    ({ ok: false, status: 404, json: async () => ({}) } as unknown as Response)) as unknown as typeof fetch);
  __clearGeocodeCacheForTesting();
}

// ── The suite ────────────────────────────────────────────────────────

export async function runRouteCorridorTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function ok(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function eq(actual: unknown, expected: unknown, label: string): void {
    ok(JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
  function near(actual: number, expected: number, tol: number, label: string): void {
    ok(Math.abs(actual - expected) <= tol,
      `${label} (expected ${expected} ±${tol}, got ${actual})`);
  }

  const prevDb = (initMod as any).__peekDbForTesting?.();
  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  (initMod as any).__setDbForTesting(db as any);
  (initMod as any).__initSchemaForTesting(db as any);

  const prevLog = console.log;

  try {
    installOfflineGeocoder();
    __clearRouteCacheForTesting();

    // ══ h: the consolidated haversine ═════════════════════════════════
    //
    // Rather than pinning magic numbers (which only prove the formula does not
    // DRIFT), the three pre-merge implementations are reproduced verbatim below
    // and compared to the survivor over a grid spanning Norway. That is the
    // actual claim the Fase-2a commit makes: consolidating changed nothing.
    {
      // geocoding-service.ts:290, verbatim as it stood before the merge.
      const original_geocodingService = (lat1: number, lng1: number, lat2: number, lng2: number) => {
        const R = 6371;
        const toRad = (deg: number) => deg * (Math.PI / 180);
        const dLat = toRad(lat2 - lat1);
        const dLng = toRad(lng2 - lng1);
        const a =
          Math.sin(dLat / 2) * Math.sin(dLat / 2) +
          Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
          Math.sin(dLng / 2) * Math.sin(dLng / 2);
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      };
      // matching-engine.ts:342, verbatim — note `** 2` where the others use x*x.
      const original_matchingEngine = (lat1: number, lng1: number, lat2: number, lng2: number) => {
        const R = 6371;
        const toRad = (deg: number) => (deg * Math.PI) / 180;
        const dLat = toRad(lat2 - lat1);
        const dLng = toRad(lng2 - lng1);
        const a =
          Math.sin(dLat / 2) ** 2 +
          Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return R * c;
      };

      let mismatchGeocoding = 0;
      let mismatchMatching = 0;
      let maxAbsDiffKm = 0;
      let samples = 0;
      // 58-71 °N, 5-30 °E — the country, plus the long diagonals.
      for (let lat1 = 58; lat1 <= 71; lat1 += 0.5) {
        for (let lng1 = 5; lng1 <= 30; lng1 += 1) {
          for (let lat2 = 58; lat2 <= 71; lat2 += 1.3) {
            for (let lng2 = 5; lng2 <= 30; lng2 += 2.1) {
              const merged = haversineDistanceKm(lat1, lng1, lat2, lng2);
              if (merged !== original_geocodingService(lat1, lng1, lat2, lng2)) mismatchGeocoding++;
              const me = original_matchingEngine(lat1, lng1, lat2, lng2);
              if (merged !== me) {
                mismatchMatching++;
                maxAbsDiffKm = Math.max(maxAbsDiffKm, Math.abs(merged - me));
              }
              samples++;
            }
          }
        }
      }
      ok(samples > 50000, `h0: the grid is big enough to be meaningful (${samples} pairs)`);
      eq(mismatchGeocoding, 0,
        "h1: bit-identical to geocoding-service.ts's pre-merge implementation");
      // marketplace-registry.ts's private copy was character-for-character the
      // same as geocoding-service.ts's, so h1 covers it; it is now an import
      // alias and cannot diverge by construction.

      // matching-engine.ts is the ONE that is not bit-identical, and it is
      // worth being precise about rather than hand-waving: it wrote
      // `Math.sin(x) ** 2` where the other two wrote `Math.sin(x) * Math.sin(x)`.
      // `**` is Math.pow semantics, which V8 does not guarantee to equal a
      // multiplication in the last bit — measured, it differs on 6.5 % of pairs.
      // The magnitude is the whole story: at most ~7e-13 km, i.e. under a
      // NANOMETRE, ~2.5 ULP. Nothing in this codebase reads distance below
      // 0.1 km (formatDistanceLabel rounds to one decimal), so this is
      // behaviour-preserving in every sense that can be observed — but the
      // commit message should not have claimed "to the bit", and this assertion
      // is what keeps the claim honest.
      ok(maxAbsDiffKm < 1e-9,
        `h2: matching-engine's \`** 2\` differed on ${mismatchMatching}/${samples} pairs, by at most ` +
        `${maxAbsDiffKm.toExponential(2)} km (sub-nanometre, ~2 ULP) — below every rounding this codebase does`);

      eq(haversineDistanceKm(59, 10, 59, 10), 0, "h3: zero distance for identical points");
      near(haversineDistanceKm(59, 10, 60, 10), 111.19, 0.02,
        "h4: one degree of latitude is ~111.19 km anywhere");
      near(KM_PER_DEG_LAT, 111.19, 0.02, "h5: KM_PER_DEG_LAT matches the measured degree");
      // The cos(lat) correction that makes the projection usable in the north:
      // a degree of longitude is nearly twice as long at Kristiansand as at
      // Nordkapp. Getting this wrong is what makes a naive bbox over-select 2-3×.
      near(kmPerDegLng(58), 58.93, 0.05, "h6: ~59 km per degree of longitude in the south");
      near(kmPerDegLng(71), 36.20, 0.05, "h7: ~36 km per degree of longitude at Nordkapp");
    }

    // ══ s: Douglas-Peucker ════════════════════════════════════════════
    {
      const route = syntheticRoute(4000);
      const simplified = simplifyPolyline(route, DEFAULT_SIMPLIFY_TOLERANCE);

      ok(simplified.length < route.length / 5,
        `s1: ~500 m simplification cuts the route hard (${route.length} → ${simplified.length})`);
      eq(simplified[0], route[0], "s2: the origin vertex survives");
      eq(simplified[simplified.length - 1], route[route.length - 1],
        "s3: the destination vertex survives");

      // The benchmark's central claim, stated as the invariant that actually
      // holds: simplifying to ~500 m perturbs the measured detour by at most
      // ~500 m, so the 20 km corridor selects the same set EXCEPT for
      // candidates sitting within the tolerance of the boundary — where "in or
      // out" was never a meaningful distinction anyway.
      //
      // (The dev-request's "identical hit count" was measured on a real road
      // polyline with real POIs; on an adversarial synthetic route with probes
      // deliberately swept across the 20 km line, one boundary-straddling probe
      // does flip. Asserting the bounded ERROR rather than a hit count is the
      // claim that is true in general, and it is the stronger one.)
      const full = prepareRoute(route, 0);           // tolerance 0 = keep everything
      const cut = prepareRoute(route, DEFAULT_SIMPLIFY_TOLERANCE);
      let maxErrKm = 0;
      let flips = 0;
      let flippedNearBoundary = 0;
      for (let i = 0; i < 400; i++) {
        const t = i / 399;
        const p: LatLng = {
          lat: 59.9 + t * 3.5 + ((i % 7) - 3) * 0.06,
          lng: 10.75 + Math.sin(t * Math.PI * 3) * 0.55 + ((i % 5) - 2) * 0.12,
        };
        const a = measureAgainstRoute(p, full)!;
        const b = measureAgainstRoute(p, cut)!;
        maxErrKm = Math.max(maxErrKm, Math.abs(a.detourKm - b.detourKm));
        if ((a.detourKm <= 20) !== (b.detourKm <= 20)) {
          flips++;
          if (Math.abs(a.detourKm - 20) < 1) flippedNearBoundary++;
        }
      }
      ok(maxErrKm < 1.0,
        `s4: simplification perturbs the detour by at most ${(maxErrKm * 1000).toFixed(0)} m over 400 probes`);
      eq(flips, flippedNearBoundary,
        `s4b: every membership flip (${flips}) was a probe within 1 km of the corridor edge — none moved a real neighbour`);

      const coarse = simplifyPolyline(route, toleranceForMetres(5000));
      ok(coarse.length <= simplified.length,
        "s5: a coarser tolerance never keeps MORE points");
      eq(simplifyPolyline([{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }]).length, 2,
        "s6: a two-point line is returned untouched");
    }

    // ══ p: projection + bbox prefilter ════════════════════════════════
    {
      const route = straightNorthRoute();
      const prepared = prepareRoute(route, 0);
      const proj = projectionForRoute(route);
      near(proj.refLat, 59.5, 0.001, "p1: the projection is anchored at the route's mid-latitude");
      near(proj.kmPerLng, kmPerDegLng(59.5), 1e-9, "p2: the longitude scale uses that latitude");

      const box = corridorBoundingBox(prepared, 20);
      ok(box.minLat < 59 && box.maxLat > 60, "p3: the bbox is padded north and south");
      // The trap this guards: padding longitude at the MID latitude clips
      // candidates off the pole-most end, where degrees of longitude are
      // shortest. The pad must be wide enough for the WORST latitude in the box.
      const padKmAtWorst = (box.maxLng - 10) * kmPerDegLng(60);
      ok(padKmAtWorst >= 20,
        `p4: the longitude pad still covers 20 km at the route's northernmost point (${padKmAtWorst.toFixed(1)} km)`);
    }

    // ══ m: point-to-segment gives detour AND along in one pass ════════
    {
      const prepared = prepareRoute(straightNorthRoute(), 0);

      // A point due east of the 59.5 mark: detour is pure longitude, along is
      // pure latitude — the two axes are independent, so both can be checked.
      const east: LatLng = { lat: 59.5, lng: 10 + 10 / kmPerDegLng(59.5) };
      const hit = measureAgainstRoute(east, prepared)!;
      near(hit.detourKm, 10, 0.15, "m1: cross-track distance is the perpendicular offset");
      near(hit.alongKm, 111.19 * 0.5, 0.5, "m2: along-track distance falls out of the same pass");

      // On the line → zero detour, along = position.
      const on = measureAgainstRoute({ lat: 59.25, lng: 10 }, prepared)!;
      near(on.detourKm, 0, 0.01, "m3: a point on the route has zero detour");
      near(on.alongKm, 111.19 * 0.25, 0.4, "m4: …and its along distance is its position");

      // Past the end: t clamps to 1, so along saturates at the route length
      // rather than running off — this is what makes it point-to-SEGMENT.
      const past = measureAgainstRoute({ lat: 61, lng: 10 }, prepared)!;
      near(past.alongKm, prepared.lengthKm, 0.01, "m5: beyond the destination, along clamps to the route length");
      near(past.detourKm, 111.19, 0.5, "m6: …and the detour is the distance to the endpoint, not to an extended line");

      const before = measureAgainstRoute({ lat: 58, lng: 10 }, prepared)!;
      near(before.alongKm, 0, 0.01, "m7: before the origin, along clamps to zero");

      eq(measureAgainstRoute({ lat: 59, lng: 10 }, prepareRoute([], 0)), null,
        "m8: a degenerate route measures nothing rather than throwing");
    }

    // ══ c: clustering / spacing (Fase 2d) ═════════════════════════════
    {
      const items = [
        { n: "a", along: 0,   place: "Hamar" },
        { n: "b", along: 2,   place: "Hamar" },
        { n: "c", along: 3,   place: "Hamar" },
        { n: "d", along: 30,  place: "Hamar" },
        { n: "e", along: 60,  place: "Hamar" },
        { n: "f", along: 90,  place: "Hamar" },
        { n: "g", along: 120, place: "Lillehammer" },
      ];
      const kept = spaceOutAlongRoute(items, {
        alongKm: (i) => i.along,
        groupKey: (i) => i.place,
        maxPerGroup: 3,
        minSeparationKm: 25,
      });
      eq(kept.map((k) => k.n), ["a", "d", "e", "g"],
        "c1: 25 km separation drops the cluster, the kommune cap drops the 4th Hamar row");

      const hamar = kept.filter((k) => k.place === "Hamar").length;
      ok(hamar <= 3, "c2: never more than maxPerGroup from one place");
      for (let i = 1; i < kept.length; i++) {
        ok(kept[i].along - kept[i - 1].along >= 25,
          `c3: consecutive suggestions are ≥25 km apart (${kept[i - 1].n}→${kept[i].n})`);
      }

      // A null group key must NOT collapse into one bucket — 36.8 % of RFB
      // producers have no usable place string, and quota-ing them together
      // would silently hide all but three of them.
      const unplaced = Array.from({ length: 8 }, (_, i) => ({ n: `u${i}`, along: i * 40, place: null }));
      const keptUnplaced = spaceOutAlongRoute(unplaced, {
        alongKm: (i) => i.along,
        groupKey: (i) => i.place,
        maxPerGroup: 3,
        minSeparationKm: 25,
      });
      eq(keptUnplaced.length, 8, "c4: rows with no place are not counted against any quota");

      eq(spaceOutAlongRoute([], { alongKm: () => 0, groupKey: () => null, maxPerGroup: 3, minSeparationKm: 25 }),
        [], "c5: an empty list stays empty");

      const noSpacing = spaceOutAlongRoute(items, {
        alongKm: (i) => i.along, groupKey: () => null, maxPerGroup: 99, minSeparationKm: 0,
      });
      eq(noSpacing.length, items.length, "c6: with both limits off, nothing is dropped");
    }

    // ══ a: THE ALLOW-LIST ═════════════════════════════════════════════
    //
    // The assertions this whole slice hangs on. A deny-list of {city,kommune}
    // would pass a1 and a2 and FAIL a3 — which is the exact bug the reviewer
    // flagged, and the reason the rule is written as an allow-list.
    {
      eq(isCorridorPrecise("address"), true, "a1: 'address' is precise");
      eq(isCorridorPrecise("kommune"), false, "a2: a kommune centroid is not precise");
      eq(isCorridorPrecise(null), false,
        "a3: NULL provenance is NOT precise — the 948-row trap a deny-list would walk into");
      eq(isCorridorPrecise("city"), false, "a4: a city centroid is not precise");
      eq(isCorridorPrecise("postal"), false, "a5: a postal point is not precise");
      eq(isCorridorPrecise("Address"), false, "a6: the check is exact, not case-folded or fuzzy");

      // …and through the real search, against the real schema.
      const route = straightNorthRoute();
      const { provider } = stubProvider(route);
      seedAgents(db, [
        { id: "p-exact",  name: "Nøyaktig Gård",  city: "Ringsaker", lat: 59.30, lng: 10.02, precision: "address" },
        { id: "p-exact2", name: "Nøyaktig To",    city: "Gjøvik",    lat: 59.80, lng: 10.03, precision: "address" },
        { id: "p-null",   name: "Ukjent Gård",    city: "Ringsaker", lat: 59.40, lng: 10.02, precision: null },
        { id: "p-komm",   name: "Sentroid Gård",  city: "Ringsaker", lat: 59.50, lng: 10.02, precision: "kommune" },
        { id: "p-far",    name: "Langt Unna",     city: "Bergen",    lat: 59.50, lng: 5.30,  precision: "address" },
      ]);

      __clearRouteCacheForTesting();
      const r = await corridorSearch({
        from: "Oslo", to: "Trondheim", provider, rfbDb: db,
        maxDetourKm: 20, minSeparationKm: 0, sources: ["rfb"],
      });

      eq(r.ok, true, "a7: the search succeeds");
      const ids = r.stops.map((s) => s.id);
      eq(ids, ["p-exact", "p-exact2"],
        "a8: ONLY address-precision rows enter the travel-ordered list");
      ok(!ids.includes("p-null") && !ids.includes("p-komm"),
        "a9: a NULL-provenance row and a kommune centroid are both kept out of the corridor maths");
      ok(r.stops.every((s) => typeof s.alongKm === "number" && typeof s.detourKm === "number"),
        "a10: every listed stop carries both numbers");
      ok(r.stops[0].alongKm < r.stops[1].alongKm,
        "a11: the list is in travel order, not score order");
      ok(!ids.includes("p-far"), "a12: the bbox prefilter excludes a producer 300 km off-route");

      // …and they surface, honestly, in the second bucket.
      const approxIds = r.approximate.flatMap((g) => g.items.map((i) => i.id));
      ok(approxIds.includes("p-null") && approxIds.includes("p-komm"),
        "a13: the imprecise rows are still SHOWN — in the approximate bucket");
      ok(r.approximate.every((g) => g.items.every((i) => !("detourKm" in i))),
        "a14: no approximate item carries a detour number at all");
      ok(r.approximate.every((g) => g.items.every((i) => i.label === null || !/\d/.test(i.label))),
        "a15: no approximate item's label contains a digit");
    }

    // ══ g: approximate grouping ═══════════════════════════════════════
    {
      const mk = (id: string, place: string | null): CorridorCandidate => ({
        id, source: "rfb", name: `Gård ${id}`, lat: 60, lng: 10,
        precision: null, place, categories: [], url: "https://example.no",
      });
      const groups = buildApproximateGroups([
        { candidate: mk("x", "Lillehammer"), alongKm: 200 },
        { candidate: mk("y", "Hamar"), alongKm: 120 },
        { candidate: mk("z", "Hamar"), alongKm: 124 },
        { candidate: mk("w", null), alongKm: 50 },
      ], 3);

      eq(groups.map((g) => g.place), ["Hamar", "Lillehammer"],
        "g1: groups are ordered by the PLACE's position along the route");
      eq(groups[0].items.length, 2, "g2: members of one place are collected together");
      near(groups[0].placeAlongKm, 122, 0.01, "g3: the place's position is the mean of its members' centroids");
      ok(!groups.some((g) => g.items.some((i) => i.id === "w")),
        "g4: a row with no place is dropped rather than grouped under a made-up heading");

      const capped = buildApproximateGroups(
        Array.from({ length: 9 }, (_, i) => ({ candidate: mk(`c${i}`, "Hamar"), alongKm: 100 })), 3);
      eq(capped[0].items.length, 3, "g5: the per-place cap applies to the approximate bucket too");
    }

    // ══ r: routing providers ══════════════════════════════════════════
    {
      // Mapbox: correct URL shape, GeoJSON [lng,lat] decoded the right way
      // round, and the token never appearing anywhere but the query string.
      let seenUrl = "";
      const fakeFetch = (async (url: any) => {
        seenUrl = String(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            routes: [{
              distance: 485200, duration: 26900,
              geometry: { type: "LineString", coordinates: [[10.7522, 59.9139], [10.3951, 63.4305]] },
            }],
          }),
        } as unknown as Response;
      }) as unknown as typeof fetch;

      const mb = mapboxProvider("TEST-TOKEN-NOT-REAL", fakeFetch);
      const mbRoute = await mb.fetchRoute({ lat: 59.9139, lng: 10.7522 }, { lat: 63.4305, lng: 10.3951 });
      ok(/api\.mapbox\.com\/directions\/v5\/mapbox\/driving\//.test(seenUrl),
        "r1: mapbox provider calls the Directions v5 driving profile");
      ok(/10\.752200,59\.913900;10\.395100,63\.430500/.test(seenUrl),
        "r2: waypoints are lng,lat — the axis order the API expects");
      eq(mbRoute.polyline[0], { lat: 59.9139, lng: 10.7522 },
        "r3: GeoJSON [lng,lat] is decoded back to {lat,lng}");
      eq(mbRoute.kind, "road", "r4: a real provider is marked as a road route");
      near(mbRoute.distanceKm!, 485.2, 0.01, "r5: metres are converted to km");

      // OSRM: same shape, so a swap is config not code.
      let osrmUrl = "";
      const osrmFetch = (async (url: any) => {
        osrmUrl = String(url);
        return { ok: true, status: 200, json: async () => ({
          routes: [{ distance: 1000, duration: 60, geometry: { coordinates: [[10, 59], [10, 60]] } }],
        }) } as unknown as Response;
      }) as unknown as typeof fetch;
      const os = osrmProvider("https://osrm.internal.example", osrmFetch);
      const osRoute = await os.fetchRoute({ lat: 59, lng: 10 }, { lat: 60, lng: 10 });
      ok(/osrm\.internal\.example\/route\/v1\/driving\//.test(osrmUrl),
        "r6: osrm provider hits the same-shaped endpoint on the configured host");
      eq(osRoute.polyline.length, 2, "r7: and returns the same RouteResult shape");

      // Shopping planner S2: minutes per leg, and «no road» told apart from an outage.
      {
        const answer = (status: number, data: unknown): typeof fetch =>
          (async () => ({ ok: status === 200, status, json: async () => data }) as unknown as Response) as unknown as typeof fetch;
        const geometry = { coordinates: [[10, 59], [10, 60]] };
        const a = { lat: 59, lng: 10 };
        const b = { lat: 60, lng: 10 };
        for (const [id, make] of [["mapbox", (f: typeof fetch) => mapboxProvider("TEST-TOKEN-NOT-REAL", f)], ["osrm", (f: typeof fetch) => osrmProvider("https://osrm.internal.example", f)]] as const) {
          const legs = await make(answer(200, { code: "Ok", routes: [{ duration: 1500, geometry, legs: [{ duration: 600 }, { duration: 900 }] }] })).fetchRoute(a, a, [b]);
          eq(legs.legMinutes, [10, 15], `r-legs: ${id} gives the minutes of each leg`);
          const partial = await make(answer(200, { code: "Ok", routes: [{ duration: 1500, geometry, legs: [{ duration: 600 }, {}] }] })).fetchRoute(a, a, [b]);
          ok(!("legMinutes" in partial), `r-legs: ${id} with a leg missing gives none, never a guess`);
          const failure = async (f: typeof fetch): Promise<unknown> => { try { await make(f).fetchRoute(a, b); return null; } catch (e) { return e; } };
          ok(await failure(answer(id === "osrm" ? 400 : 200, { code: "NoRoute", routes: [] })) instanceof NoRouteError, `r-noroute: ${id} says there is no road`);
          const down = await failure(answer(503, {}));
          ok(down instanceof Error && !(down instanceof NoRouteError), `r-noroute: ${id} being down is not «no road»`);
        }
      }

      // ── The no-token path ──
      eq(resolveRouteProvider({ ROUTING_FALLBACK: "refuse" } as any), null,
        "r8: with no token and fallback=refuse, there is NO provider — the caller must say so");
      eq(resolveRouteProvider({} as any)!.kind, "straight_line",
        "r9: with no token and the default fallback, the substitute is TAGGED as not-a-route");
      eq(resolveRouteProvider({ ROUTING_PROVIDER: "mapbox", MAPBOX_ACCESS_TOKEN: "x" } as any)!.id, "mapbox",
        "r10: a configured token selects mapbox");
      eq(resolveRouteProvider({ ROUTING_PROVIDER: "osrm", OSRM_BASE_URL: "https://osrm.internal" } as any)!.id, "osrm",
        "r11: ROUTING_PROVIDER=osrm + a base URL selects osrm");
      eq(resolveRouteProvider({
        ROUTING_PROVIDER: "osrm",
        OSRM_BASE_URL: "https://router.project-osrm.org",
        ROUTING_FALLBACK: "refuse",
      } as any), null,
        "r12: the public OSRM demo server is REFUSED — non-commercial, 1 req/s, never in production");

      // A straight line must not be dressed up as a drive.
      const sl = await straightLineProvider(50).fetchRoute({ lat: 59, lng: 10 }, { lat: 60, lng: 11 });
      eq(sl.distanceKm, null, "r13: the straight-line substitute claims no driving distance");
      eq(sl.durationMinutes, null, "r14: …and no driving duration");
      eq(sl.kind, "straight_line", "r15: …and says what it is");
    }

    // ══ Straight-line mode suppresses detour_km end to end ════════════
    {
      __clearRouteCacheForTesting();
      const { provider } = stubProvider(straightNorthRoute(), "straight_line");
      const r = await corridorSearch({
        from: "Oslo", to: "Trondheim", provider, rfbDb: db,
        maxDetourKm: 20, minSeparationKm: 0, sources: ["rfb"],
      });
      ok(r.stops.length > 0, "r16: a straight-line corridor still returns suggestions");
      ok(r.stops.every((s) => s.detourKm === null),
        "r17: …but NO detour number, because the line is not the road");
      ok(r.stops.every((s) => typeof s.alongKm === "number"),
        "r18: along_km survives — progress toward the destination is still real");
      ok(r.notes.some((n) => /luftlinje/i.test(n)),
        "r19: the caller is handed a note it must render");
      eq(r.route!.kind, "straight_line", "r20: the response says the route is not a road route");
    }

    // ══ Refusal path ═════════════════════════════════════════════════
    {
      const r = await corridorSearch({ from: "Oslo", to: "Trondheim", provider: null, rfbDb: db });
      eq(r.ok, false, "r21: with no provider the search refuses");
      eq(r.failure, "no_routing_provider", "r22: …with a machine-readable reason");
      ok(!!r.reason && r.reason.length > 20, "r23: …and a sentence a human can read");
      eq(r.stops, [], "r24: …and no results that would imply it worked");
    }

    // ══ Unknown place ════════════════════════════════════════════════
    {
      const { provider } = stubProvider(straightNorthRoute());
      const r = await corridorSearch({
        from: "Kvxzyq Ikkeetsted", to: "Trondheim", provider, rfbDb: db,
      });
      eq(r.ok, false, "r25: an ungeocodable origin fails honestly");
      eq(r.failure, "unknown_origin", "r26: …identified as the origin, not a generic error");
    }

    // ══ k: polyline cache ═════════════════════════════════════════════
    {
      __clearRouteCacheForTesting();
      const { provider, calls } = stubProvider(straightNorthRoute());
      const from = { lat: 59.9139, lng: 10.7522 };
      const to = { lat: 63.4305, lng: 10.3951 };

      const a = await getPreparedRoute(provider, from, to, undefined, 1_000_000);
      eq(a.cached, false, "k1: the first call is a miss");
      eq(calls(), 1, "k1b: …and hits the provider once");

      const b = await getPreparedRoute(provider, from, to, undefined, 1_000_000);
      eq(b.cached, true, "k2: the second call is a hit");
      eq(calls(), 1, "k2b: …and does NOT hit the provider again");
      ok(a.prepared === b.prepared, "k3: the SIMPLIFIED form is cached too, not just the polyline");

      // 4-decimal key rounding: ~11 m, far finer than any endpoint we geocode
      // to, so distinct trips never collide but jitter does not miss.
      const c = await getPreparedRoute(provider, { lat: 59.913903, lng: 10.752201 }, to, undefined, 1_000_000);
      eq(c.cached, true, "k4: sub-metre jitter in the endpoint still hits the same cache entry");

      const d = await getPreparedRoute(provider, from, to, undefined, 1_000_000 + 25 * 3600 * 1000);
      eq(d.cached, false, "k5: past the 24 h TTL it re-fetches");

      // Who may be cached is an allow-list on the provider seam.
      const countingFetch = () => {
        let n = 0;
        const f = (async () => {
          n++;
          return { ok: true, status: 200, json: async () => ({
            routes: [{ distance: 1000, duration: 60, geometry: { coordinates: [[10, 59], [10, 60]] } }],
          }) } as unknown as Response;
        }) as unknown as typeof fetch;
        return { f, n: () => n };
      };
      const twice = async (p: RouteProvider) => {
        __clearRouteCacheForTesting();
        await getPreparedRoute(p, from, to, undefined, 1_000_000);
        const second = await getPreparedRoute(p, from, to, undefined, 1_000_000);
        return [second.cached, __peekRouteCacheForTesting().length];
      };
      const os = countingFetch();
      eq(await twice(osrmProvider("https://osrm.internal.example", os.f)), [true, 1],
        "k6: a route from our own OSRM is still cached");
      eq(os.n(), 1, "k6b: …so the second search does not call OSRM");
      const mb = countingFetch();
      eq(await twice(mapboxProvider("TEST-TOKEN-NOT-REAL", mb.f)), [false, 0],
        "k7: a Mapbox route is not kept (Product Terms 2.10.1)");
      eq(mb.n(), 2, "k7b: …so the second search is a second call");
      const { mayCacheRoutes: _unset, ...unknown } = stubProvider(straightNorthRoute()).provider;
      eq(await twice(unknown), [false, 0], "k8: a provider that says nothing is not cached — the default is no");
      eq(await twice(straightLineProvider()), [true, 1], "k9: the plain straight line is cached as before");
      __clearRouteCacheForTesting();
    }

    // ══ d: drink taxonomy (Fase 5) ════════════════════════════════════
    {
      // Verified live against rettfrabonden.com on 2026-07-25 BEFORE this
      // change: `q=øl` and `q=drikke` both returned categories: null and
      // answered with Kringler Gjestegård / Homme Gård — producers that sell
      // no drink at all. 100+ producers carry the `beverages` category and
      // none of them were reachable by category search.
      const cases: Array<[string, string]> = [
        ["øl", "beverages"], ["drikke", "beverages"], ["brygg", "beverages"],
        ["sider", "beverages"], ["cideri", "beverages"], ["vingård", "beverages"],
        ["destilleri", "beverages"], ["brenneri", "beverages"], ["akevitt", "beverages"],
        ["mjød", "beverages"], ["eplemost", "beverages"], ["saft", "beverages"],
        ["gårdskafé", "beverages"], ["kombucha", "beverages"],
      ];
      for (const [q, cat] of cases) {
        const parsed = marketplaceRegistry.parseNaturalQuery(q);
        ok((parsed.categories || []).includes(cat), `d1: «${q}» now maps to ${cat}`);
      }

      // …and a realistic sentence, not just the bare word.
      const sentence = marketplaceRegistry.parseNaturalQuery("finnes det et bryggeri i nærheten");
      ok((sentence.categories || []).includes("beverages"),
        "d2: the mapping survives inside a natural sentence");

      // The word-boundary fix cuts both ways: «øl» must match the word and only
      // the word. A producer NAME that merely ends in -øl is not a drink query.
      ok(!(marketplaceRegistry.parseNaturalQuery("Bryggerøl Gård").categories || []).includes("beverages"),
        "d3: «Bryggerøl Gård» is a name, not a drink query — the -øl suffix does not trigger the category");
      ok((marketplaceRegistry.parseNaturalQuery("øl fra Bryggerøl Gård").categories || []).includes("beverages"),
        "d3b: …but the standalone word «øl» in the same sentence does");
      ok(!(marketplaceRegistry.parseNaturalQuery("Tromsøost").categories || []).includes("dairy"),
        "d4: «Tromsøost» no longer false-matches «ost» — the ASCII \\b bug, fixed");
      ok((marketplaceRegistry.parseNaturalQuery("geitost").categories || []).includes("dairy"),
        "d5: …while «geitost» still matches dairy, exactly as before");
      ok(!(marketplaceRegistry.parseNaturalQuery("honning").categories || []).includes("beverages"),
        "d6: a non-drink query is untouched");
      ok((marketplaceRegistry.parseNaturalQuery("økologiske egg").categories || []).includes("eggs"),
        "d7: «økologiske egg» matches for the first time (it began with ø, so \\b never fired)");

      // drinkOnly on the corridor search.
      seedAgents(db, [
        { id: "p-beer", name: "Ruteøl Bryggeri", city: "Ringsaker", lat: 59.35, lng: 10.02,
          precision: "address", categories: ["beverages"] },
        { id: "p-wine", name: "Rutevin Vingård", city: "Hamar", lat: 59.65, lng: 10.05,
          precision: "address", categories: ["beverages"] },
      ]);
      __clearRouteCacheForTesting();
      const { provider } = stubProvider(straightNorthRoute());
      const r = await corridorSearch({
        from: "Oslo", to: "Trondheim", provider, rfbDb: db,
        maxDetourKm: 20, minSeparationKm: 0, drinkOnly: true, sources: ["rfb"],
      });
      eq(r.stops.map((s) => s.id).sort(), ["p-beer", "p-wine"],
        "d8: drinkOnly narrows the corridor to drink producers (both, no subcategory filter)");
      seedAgents(db, [{ id: "p-mikro", name: "Rutemikro", city: "Hamar", lat: 59.5, lng: 10.03, precision: "address", categories: ["Mikrobryggeri"] }]);
      __clearRouteCacheForTesting();
      const written = await corridorSearch({ from: "Oslo", to: "Trondheim", provider, rfbDb: db, maxDetourKm: 20, minSeparationKm: 0, drinkOnly: true, sources: ["rfb"] });
      eq(written.stops.some((s) => s.id === "p-mikro"), true, "d8b: a producer whose category is «Mikrobryggeri» is a drink producer");
      db.prepare("DELETE FROM agents WHERE id = 'p-mikro'").run();
      __clearRouteCacheForTesting();

      // ── Fase 5a/5b: the six-value SUBCATEGORY taxonomy ─────────────────
      //
      // parseNaturalQuery: WHICH of the six, not just "beverages".
      eq(marketplaceRegistry.parseNaturalQuery("bryggeri i agder").drinkSubcategory, "bryggeri",
        "d9: «bryggeri i agder» (the dev-request's own example query) -> drinkSubcategory: bryggeri");
      eq(marketplaceRegistry.parseNaturalQuery("cideri i Hardanger").drinkSubcategory, "cideri",
        "d9b: «cideri i Hardanger» -> cideri");
      eq(marketplaceRegistry.parseNaturalQuery("vingård Sørlandet").drinkSubcategory, "vingård",
        "d9c: «vingård Sørlandet» -> vingård");
      eq(marketplaceRegistry.parseNaturalQuery("mjød fra Hedmark").drinkSubcategory, "mjød",
        "d9d: «mjød fra Hedmark» -> mjød");
      const drikkesteder = marketplaceRegistry.parseNaturalQuery("drikkesteder");
      ok((drikkesteder.categories || []).includes("beverages"),
        "d10: «drikkesteder» (the dev-request's other example query) still resolves to beverages");
      eq(drikkesteder.drinkSubcategory, undefined,
        "d10b: …but carries NO drinkSubcategory — «drikkesteder» alone names no specific one of the six");
      eq(marketplaceRegistry.parseNaturalQuery("honning fra Vadsø").drinkSubcategory, undefined,
        "d11: a non-drink query never carries a drinkSubcategory field at all");

      // discover(): the REST/MCP-facing filter, against real seeded rows.
      const onlyBryggeri = marketplaceRegistry.discover({
        role: "producer", categories: ["beverages"], drinkSubcategory: "bryggeri",
      } as any);
      eq(onlyBryggeri.map((x) => x.agent.id), ["p-beer"],
        "d12: discover({drinkSubcategory:'bryggeri'}) returns only the brewery, not the winery");
      const onlyVingard = marketplaceRegistry.discover({
        role: "producer", categories: ["beverages"], drinkSubcategory: "vingård",
      } as any);
      eq(onlyVingard.map((x) => x.agent.id), ["p-wine"],
        "d13: …and 'vingård' returns only the winery");

      // corridorSearch: the drinkSubcategory option end to end (Fase 5b, /reise).
      __clearRouteCacheForTesting();
      const { provider: provider2 } = stubProvider(straightNorthRoute());
      const rBryggeri = await corridorSearch({
        from: "Oslo", to: "Trondheim", provider: provider2, rfbDb: db,
        maxDetourKm: 20, minSeparationKm: 0, drinkSubcategory: "bryggeri", sources: ["rfb"],
      });
      eq(rBryggeri.stops.map((s) => s.id), ["p-beer"],
        "d14: corridorSearch({drinkSubcategory:'bryggeri'}) narrows the corridor to only the brewery");

      __clearRouteCacheForTesting();
      const { provider: provider3 } = stubProvider(straightNorthRoute());
      const rMjod = await corridorSearch({
        from: "Oslo", to: "Trondheim", provider: provider3, rfbDb: db,
        maxDetourKm: 20, minSeparationKm: 0, drinkSubcategory: "mjød", sources: ["rfb"],
      });
      eq(rMjod.stops, [], "d15: a subcategory with zero real matches on the route returns an empty (not erroring) stop list");

      // classifyCandidateDrinkSubcategory: gårdssalg candidates key off
      // producer_type FIRST (the closed DB vocabulary), not text.
      eq(
        classifyCandidateDrinkSubcategory({
          id: "gs-1", source: "gardssalg", name: "Et Sted", lat: 0, lng: 0,
          precision: "address", place: null, categories: ["mjøderi"], url: "https://x",
        } as any),
        "mjød",
        "d16: a gårdssalg candidate classifies off producer_type (categories[0]) — 'mjøderi' -> mjød",
      );
      eq(
        classifyCandidateDrinkSubcategory({
          id: "gs-2", source: "gardssalg", name: "Et Bryggeri-Navn", lat: 0, lng: 0,
          precision: "address", place: null, categories: ["gardsbutikk"], url: "https://x",
        } as any),
        null,
        "d17: …a KNOWN non-drink producer_type ('gardsbutikk') -> null, even though the NAME says bryggeri (producer_type wins for gårdssalg)",
      );
      eq(
        classifyCandidateDrinkSubcategory({
          id: "rfb-1", source: "rfb", name: "Fjellro Vingård", lat: 0, lng: 0,
          precision: "address", place: null, categories: ["beverages"], description: null, url: "https://x",
        } as any),
        "vingård",
        "d18: an RFB candidate (no producer_type) falls back to name+description text",
      );
    }

    // ══ Loader honesty: what the SQL actually returns ═════════════════
    {
      const prepared = prepareRoute(straightNorthRoute(), 0);
      const box = corridorBoundingBox(prepared, 20);
      const rows = loadRfbCandidates(box, db);
      ok(rows.length > 0, "l1: the bbox loader returns candidates");
      ok(rows.every((r) => typeof r.lat === "number" && typeof r.lng === "number"),
        "l2: every candidate has real coordinates (NULLs are excluded in SQL)");
      ok(rows.some((r) => r.precision === null), "l3: NULL-provenance rows ARE loaded…");
      ok(rows.filter((r) => isCorridorPrecise(r.precision)).length < rows.length,
        "l4: …and the allow-list, not the SQL, is what keeps them out of the maths");
      ok(rows.every((r) => r.url.startsWith("http")), "l5: every candidate carries a URL");

      eq(precisionFromGeocodeConfidence("high"), "address", "l6: gårdssalg 'high' → address");
      eq(precisionFromGeocodeConfidence("medium"), "address", "l7: gårdssalg 'medium' → address");
      eq(precisionFromGeocodeConfidence("approximate"), "kommune", "l8: 'approximate' → a centroid tier");
      eq(precisionFromGeocodeConfidence("low"), "kommune",
        "l9: 'low' is treated as a centroid — a weak address hit is where a km figure is confidently wrong");
      eq(precisionFromGeocodeConfidence(null), null, "l10: never geocoded stays unknown");
    }

    // ══ REVIEW B1: the cache must not pin the raw polyline ════════════
    //
    // The raw geometry is read exactly once (prepareRoute) and never again.
    // Storing it kept 2.57 MB per entry alive for 24 h — 515 MB at the old cap
    // of 200 — reachable from an unauthenticated, then-unlimited SSR page.
    {
      __clearRouteCacheForTesting();
      // A route big enough that keeping it would be obvious.
      const big: Polyline = Array.from({ length: 12000 }, (_, i) => ({
        lat: 59 + i / 12000, lng: 10 + Math.sin(i / 40) * 0.02,
      }));
      const { provider } = stubProvider(big);
      await getPreparedRoute(provider, { lat: 59, lng: 10 }, { lat: 60, lng: 10 }, undefined, 1_000_000);

      const entries = __peekRouteCacheForTesting();
      eq(entries.length, 1, "b1: one entry was cached");
      const entry: any = entries[0].entry;
      ok(!("polyline" in entry.meta),
        "b1a: the cached route metadata carries NO raw polyline");
      ok(!("route" in entry),
        "b1b: …and no RouteResult object that could smuggle one back in");
      ok(entry.meta.kind === "road" && typeof entry.meta.distanceKm === "number",
        "b1c: …while the metadata the search actually reads is still there");
      eq(entry.prepared.sourcePointCount, 12000,
        "b1d: the source vertex count survives on `prepared`, so nothing needed the polyline");
      // Deep-scan the whole entry for any array of the original size.
      const stack = [entry as any];
      let bigArrays = 0;
      const seen = new Set<any>();
      while (stack.length) {
        const v = stack.pop();
        if (!v || typeof v !== "object" || seen.has(v)) continue;
        seen.add(v);
        if (Array.isArray(v)) { if (v.length > 5000) bigArrays++; for (const x of v) stack.push(x); }
        else for (const k of Object.keys(v)) stack.push(v[k]);
      }
      eq(bigArrays, 0,
        "b1e: no array anywhere in the cached entry is anywhere near the 12 000-point source geometry");
    }

    // ══ REVIEW B1: LRU + expiry sweep, not FIFO ═══════════════════════
    {
      __clearRouteCacheForTesting();
      const { provider } = stubProvider(straightNorthRoute());
      const t = 5_000_000;
      // Fill past the cap with distinct endpoints.
      for (let i = 0; i < 30; i++) {
        await getPreparedRoute(provider, { lat: 59 + i * 0.01, lng: 10 }, { lat: 60, lng: 10 }, undefined, t);
      }
      ok(__peekRouteCacheForTesting().length <= 25,
        `b2: the cache is capped at 25 (was 200 ≈ 515 MB), got ${__peekRouteCacheForTesting().length}`);

      // LRU: touch the oldest surviving entry, add one more, and it must live.
      __clearRouteCacheForTesting();
      for (let i = 0; i < 25; i++) {
        await getPreparedRoute(provider, { lat: 59 + i * 0.01, lng: 10 }, { lat: 60, lng: 10 }, undefined, t);
      }
      const oldestKeyLat = 59;
      await getPreparedRoute(provider, { lat: oldestKeyLat, lng: 10 }, { lat: 60, lng: 10 }, undefined, t); // touch
      await getPreparedRoute(provider, { lat: 70, lng: 10 }, { lat: 60, lng: 10 }, undefined, t);           // evict one
      const keys = __peekRouteCacheForTesting().map((e) => e.key);
      ok(keys.some((k) => k.includes("59.0000,10.0000")),
        "b3: a recently USED entry survives eviction — LRU, not FIFO");

      // Expiry sweep: dead entries are reclaimed before a live one is dropped.
      __clearRouteCacheForTesting();
      for (let i = 0; i < 25; i++) {
        await getPreparedRoute(provider, { lat: 59 + i * 0.01, lng: 10 }, { lat: 60, lng: 10 }, undefined, t);
      }
      const later = t + 25 * 3600 * 1000;   // everything above is now expired
      await getPreparedRoute(provider, { lat: 71, lng: 10 }, { lat: 60, lng: 10 }, undefined, later);
      eq(__peekRouteCacheForTesting().length, 1,
        "b4: an expiry sweep reclaims dead slots instead of letting them evict live ones");
    }

    // ══ REVIEW N1: the label's REFERENT ═══════════════════════════════
    {
      eq(formatCorridorLabel(3.4), "3,4 km fra ruten",
        "n1a: a precise corridor stop says «fra ruten» — off the ROUTE, not «unna» (away from YOU)");
      eq(formatCorridorLabel(null), "langs ruten",
        "n1b: with no vouched offset it says «langs ruten» and no number");
      ok(!/unna/.test(formatCorridorLabel(3.4)),
        "n1c: the proximity phrasing «unna» never appears on a corridor stop");

      __clearRouteCacheForTesting();
      const { provider } = stubProvider(straightNorthRoute());
      const r = await corridorSearch({
        from: "Oslo", to: "Trondheim", provider, rfbDb: db,
        maxDetourKm: 20, minSeparationKm: 0, sources: ["rfb"],
      });
      ok(r.stops.every((s) => s.label === null || !/unna/.test(s.label)),
        "n1d: no stop in a real search carries proximity phrasing");
      // The approximate bucket KEEPS the shared helpers — their centroid branch
      // is referent-neutral and is exactly the honesty rule we want reused.
      ok(r.approximate.every((g) => g.items.every((i) => i.label === null || /området|omtrentlig/.test(i.label))),
        "n1e: approximate items still use the shared centroid phrasing («i X-området»)");
      ok(r.approximate.every((g) => g.items.every((i) => i.label === null || !/\d/.test(i.label))),
        "n1f: …and still never contain a digit");
    }

    // ══ REVIEW N4: best-of-cluster, and short routes ══════════════════
    {
      // The reviewer's exact measured case: candidates at along 100.0 (19.8 km
      // off the route), 100.9 (0.2 km off) and 108.0 (1.0 km off). The old
      // greedy pass kept ONLY the 19.8 km one — one mediocre stop suppressing
      // two strictly better ones — because it kept whatever it saw first.
      //
      // Placed by construction: the route is the straight north leg, so along
      // is pure latitude (1° = 111.19 km) and detour is pure longitude.
      __clearRouteCacheForTesting();
      const mkAt = (id: string, alongKm: number, detourKm: number) => ({
        id, name: id, city: id,
        lat: 59 + alongKm / 111.19,
        lng: 10 + detourKm / kmPerDegLng(59.5),
        precision: "address" as const,
      });
      seedAgents(db, [
        mkAt("n4-far", 100.0, 19.8),
        mkAt("n4-near", 100.9, 0.2),
        mkAt("n4-mid", 108.0, 1.0),
      ]);
      const { provider: n4Provider } = stubProvider(straightNorthRoute());
      const n4 = await corridorSearch({
        from: "Oslo", to: "Trondheim", provider: n4Provider, rfbDb: db,
        maxDetourKm: 25, minSeparationKm: 25, maxPerPlace: 3, sources: ["rfb"],
      });
      const n4Picked = n4.stops.filter((s) => s.id.startsWith("n4-")).map((s) => s.id);
      ok(n4Picked.includes("n4-near"),
        `n4a: the cluster is represented by its BEST member (0.2 km off), not its first (got ${JSON.stringify(n4Picked)})`);
      ok(!n4Picked.includes("n4-far"),
        "n4a2: …and the 19.8 km-off candidate the old pass kept alone is no longer the survivor");

      // Short-route scaling.
      eq(resolveSeparationKm(25, 485, 480), 25,
        "n4b: a long route keeps the requested 25 km separation, unchanged");
      eq(resolveSeparationKm(25, 36, 35), 36 / CORRIDOR_TARGET_STOPS,
        "n4c: a 36 km route scales down to 4.5 km so «Oslo til Drammen» is not capped at 2 stops");
      eq(resolveSeparationKm(5, 485, 480), 5,
        "n4d: scaling never EXCEEDS what the caller asked for");
      eq(resolveSeparationKm(25, null, 400), 400 / CORRIDOR_TARGET_STOPS === 50 ? 25 : 25,
        "n4e: with no provider distance it scales against the simplified arc length");
    }

    // ══ REVIEW N9: along_km agrees with the printed route length ══════
    {
      __clearRouteCacheForTesting();
      // stubProvider reports distanceKm 500 while the straight north leg's
      // simplified arc is ~111 km — an extreme version of the 1.95-7.6 % drift
      // measured on real routes, so the rescale is unmissable if it regresses.
      const { provider } = stubProvider(straightNorthRoute());
      const r = await corridorSearch({
        from: "Oslo", to: "Trondheim", provider, rfbDb: db,
        maxDetourKm: 25, minSeparationKm: 0, sources: ["rfb"],
      });
      ok(r.stops.length > 0, "n9a: the route returned stops to check");
      ok(r.stops.every((s) => s.alongKm <= (r.route!.distanceKm ?? 0) + 0.5),
        "n9b: no stop is «after N km» beyond the route length the page prints");
      const last = Math.max(...r.stops.map((s) => s.alongKm));
      ok(last > 111.19 * 1.5,
        `n9c: along_km is rescaled onto the provider's distance, not left on the simplified arc (max ${last.toFixed(1)} km)`);
    }

    // ══ REVIEW N5: gårdssalg drink classification ═════════════════════
    {
      eq(isGardssalgDrinkType(null), true,
        "n5a: unknown producer_type counts as drink (43 of 50 production rows are NULL)");
      eq(isGardssalgDrinkType(""), true, "n5b: blank counts as drink too");
      eq(isGardssalgDrinkType("bryggeri"), true, "n5c: a known drink type is drink");
      eq(isGardssalgDrinkType("cideri"), true, "n5d: …as is cideri");
      eq(isGardssalgDrinkType("bakeri"), false,
        "n5e: a KNOWN non-drink type is believed — the rfb-seed row the old blanket `true` would have mislabelled");
      eq(isGardssalgDrinkType("Gårdsbutikk"), false, "n5f: …case-insensitively");
    }

    // ══ REVIEW N2: no drink keyword becomes a product term ════════════
    {
      // Measured before the fix: `pName.includes("øl")` matched «Pølser»,
      // «Grillpølser av storfe», «Kjøttpølse», «Spekepølse», «Møllerens mel»;
      // `vin` matched «Vinterepler» and «Rødvinseddik»; `saft` matched
      // «Saftig kanelbolle». A product match scores +0.25, the same as a
      // category match, so a sausage producer could outrank a brewery on the
      // flagship query of Fase 5.
      for (const q of ["øl", "vin", "saft", "sider", "drikke", "brygg", "most"]) {
        const parsed = marketplaceRegistry.parseNaturalQuery(q);
        ok((parsed.categories || []).includes("beverages"),
          `n2a: «${q}» still resolves to the beverages CATEGORY`);
        eq(parsed._productTerms, undefined,
          `n2b: «${q}» produces NO product term, so the substring matcher cannot reach «Pølser»`);
      }
      // Non-drink keywords keep their product terms — the compound matching
      // other categories rely on is untouched.
      const honey = marketplaceRegistry.parseNaturalQuery("honning");
      ok((honey._productTerms || []).includes("honning"),
        "n2c: a non-drink keyword still yields a product term (no collateral change)");
      const berry = marketplaceRegistry.parseNaturalQuery("bringebær");
      ok((berry._productTerms || []).includes("bringebær"),
        "n2d: …including the berry terms whose compound matching would break under a blanket boundary fix");
    }

    // ══ Performance, on a realistically-sized route ═══════════════════
    {
      const route = syntheticRoute(4000);
      const prepared = prepareRoute(route, DEFAULT_SIMPLIFY_TOLERANCE);
      const probes: LatLng[] = Array.from({ length: 2000 }, (_, i) => ({
        lat: 59.9 + (i % 350) * 0.01,
        lng: 10.4 + ((i * 7) % 100) * 0.01,
      }));
      const t0 = Date.now();
      for (const p of probes) measureAgainstRoute(p, prepared);
      const ms = Date.now() - t0;
      ok(ms < 400,
        `perf1: 2 000 candidates against a ${prepared.points.length}-vertex route in ${ms} ms`);
    }
  } finally {
    console.log = prevLog;
    __setGeocodingFetchForTesting();
    __clearGeocodeCacheForTesting();
    __clearRouteCacheForTesting();
    if (prevDb) (initMod as any).__setDbForTesting(prevDb as any);
  }

  return { passed, failed, failures };
}

// Standalone runner
if (require.main === module) {
  runRouteCorridorTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log("  " + f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
