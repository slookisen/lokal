/**
 * experiences-geocode-rotation.test.ts — Geokoding fase 1 (2026-12-06).
 *
 * experiencesGeocodeTick() Step A used to select `lat IS NULL AND
 * geocode_confidence IS NULL` and never revisit a row, so a separate manual
 * backlog sweep (POST /admin/gardssalg-geocode-backlog-sweep, now removed)
 * existed only to re-attempt rows stuck at 'approximate'. The tick now drains
 * by itself, with the RFB worker's rotation (agents-geocode-worker.ts). This
 * file is the old backlog test, converted to prove the TICK does that work:
 *
 *   A — an 'approximate' place-name row is lifted to a corroborated
 *       Stedsnavn point ('sted') by the tick alone; the counter resets.
 *   B — a row the ladder cannot lift (name exists, but in another kommune)
 *       keeps its approximate point; the attempt is stamped and counted.
 *   C — rotation: a never-attempted row goes before an attempted one, even
 *       when its id sorts later; then the oldest attempt goes first.
 *   D — parking: after AGENTS_GEOCODE_MAX_ATTEMPTS attempts without a lift
 *       the row is no longer selected (no Kartverket call, no new stamp).
 *   E — a 'high' row is never selected.
 *   F — no downgrade: a row at 'sted' whose ladder only finds another 'sted'
 *       point keeps its own point; equal is not better.
 *   G — a never-geocoded row with no lift becomes 'no_match', and Step D then
 *       gives it the honest kommune centroid in the same tick.
 *   H — the cleaned street: a "c/o <name>," prefix makes the raw query miss,
 *       and the street parseAddressLike() extracts is tried next and lifts.
 *   I — the deleted sweep's helpers are gone from the worker's exports.
 *   J — race: an owner saves a new address while the tick waits on
 *       Kartverket. The stale lift, and the stale no_match, are both refused
 *       (compare-and-swap), the owner's values survive, providers_skipped_race
 *       counts it.
 *
 * HTTP seams: `deps.fetchImpl` (Kartverket adresse-API, used by geocodeOne()
 * and the kommune-scoped query) and geocodingService's
 * __setGeocodingFetchForTesting (/stedsnavn/v1 + /kommuneinfo/v1). No SMTP,
 * no admin key.
 *
 * Exported runExperiencesGeocodeRotationTests({log}) -> TestSummary; wired
 * into tests/test.ts. Standalone:
 *   npx tsx src/services/experiences-geocode-rotation.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// ── Fixtures (kommune: Rennebu, 5022 — reused from experiences-geocode-
// sted.test.ts's verbatim 2026-09-09 capture, for a realistic corroboration
// shape) ────────────────────────────────────────────────────────────────
const RENNEBU_CENTROID = { lat: 62.766110635459, lon: 9.887570019594 };

const STEDSNAVN_INNSET_KNR_5022 = {
  metadata: { totaltAntallTreff: 1 },
  navn: [
    {
      navneobjekttype: "Bygdelag (bygd)",
      representasjonspunkt: { nord: 62.72083, øst: 10.04259 },
      stedsnavn: [{ skrivemåte: "Innset", navnestatus: "hovednavn", språk: "Norsk" }],
      kommuner: [{ kommunenavn: "Rennebu", kommunenummer: "5022" }],
    },
  ],
};

// A real, acceptable Stedsnavn hit for "Solheim" — but in BERGEN (4601), not
// Rennebu (5022). Unfiltered search returns it; the knr=5022-filtered search
// (and the unfiltered corroboration check) both find nothing IN Rennebu, so
// this is the shape that must classify as "ambiguous", not "resolved".
const STEDSNAVN_SOLHEIM_UNFILTERED = {
  metadata: { totaltAntallTreff: 1 },
  navn: [
    {
      navneobjekttype: "Tettsted",
      representasjonspunkt: { nord: 60.35, øst: 5.3 },
      stedsnavn: [{ skrivemåte: "Solheim", navnestatus: "hovednavn", språk: "Norsk" }],
      kommuner: [{ kommunenavn: "Bergen", kommunenummer: "4601" }],
    },
  ],
};

const STEDSNAVN_EMPTY = { metadata: { totaltAntallTreff: 0 }, navn: [] };

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}
function notFoundResponse(): Response {
  return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
}

/** Shared Stedsnavn/Kommuneinfo stub — same URL-keyed shape as the sibling sted/kommune test files. */
function geocodingFetchStub(input: any): Promise<Response> {
  const url = decodeURIComponent(String(input));
  if (url.includes("/stedsnavn/")) {
    if (/sok=innset(&|$)/i.test(url) && /knr=5022/.test(url)) return Promise.resolve(jsonResponse(STEDSNAVN_INNSET_KNR_5022));
    if (/sok=solheim(&|$)/i.test(url) && /knr=5022/.test(url)) return Promise.resolve(jsonResponse(STEDSNAVN_EMPTY));
    if (/sok=solheim(&|$)/i.test(url) && !/knr=/.test(url)) return Promise.resolve(jsonResponse(STEDSNAVN_SOLHEIM_UNFILTERED));
    return Promise.resolve(jsonResponse(STEDSNAVN_EMPTY)); // "Tussestogo" and anything else — no hit, ever
  }
  if (url.includes("/kommuneinfo/v1/kommuner/5022")) {
    return Promise.resolve(jsonResponse({
      kommunenavn: "Rennebu", kommunenavnNorsk: "Rennebu", kommunenummer: "5022",
      fylkesnavn: "Trøndelag", gyldigeNavn: [{ navn: "Rennebu", prioritet: 1 }],
      punktIOmrade: { coordinates: [RENNEBU_CENTROID.lon, RENNEBU_CENTROID.lat], type: "Point" },
      avgrensningsboks: {
        type: "Polygon",
        coordinates: [[
          [9.421566254213, 62.558234767754], [9.421566254213, 62.974018146689],
          [10.325076717194, 62.974018146689], [10.325076717194, 62.558234767754],
          [9.421566254213, 62.558234767754],
        ]],
      },
    }));
  }
  return Promise.resolve(notFoundResponse());
}

/** Adresse-API stub: a hit only when the query STARTS with `prefix`; records every query. */
function adresseFetch(prefix: RegExp | null, hit = { lat: 62.75, lon: 9.9 }) {
  const calls: string[] = [];
  const impl = (async (input: any) => {
    const url = decodeURIComponent(String(input));
    calls.push(url);
    const adresser = prefix && prefix.test(url) ? [{ representasjonspunkt: hit }] : [];
    return { ok: true, status: 200, json: async () => ({ adresser }) } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

export function runExperiencesGeocodeRotationTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(actual === expected, `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }

  return (async () => {
    const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
    process.env.EXPERIENCES_DB_PATH = ":memory:";

    const dbFactoryPath = require.resolve("../database/db-factory");
    const expStorePath = require.resolve("./experience-store");
    const workerPath = require.resolve("./experiences-geocode-worker");
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([dbFactoryPath, expStorePath, workerPath]);

    const geo = require("./geocoding-service") as typeof import("./geocoding-service");
    geo.__setGeocodingFetchForTesting(geocodingFetchStub as unknown as typeof fetch);
    geo.__clearGeocodeCacheForTesting();

    try {
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expStore = require("./experience-store") as typeof import("./experience-store");
      const worker = require("./experiences-geocode-worker") as typeof import("./experiences-geocode-worker");
      const { AGENTS_GEOCODE_MAX_ATTEMPTS: MAX } = require("./agents-geocode-worker") as typeof import("./agents-geocode-worker");
      const db = dbFactory.getDb("experiences");

      function seedProvider(id: string, adresse: string, state?: { lat: number; lon: number; confidence: string }): string {
        expStore.createProvider({
          id, navn: `Gård ${id}`, fylke: "Trøndelag", kommune: "Rennebu", kommunenummer: "5022", adresse,
          brreg_verified: 1, brreg_active: 1, verification_status: "verified",
        } as any);
        if (state) {
          db.prepare(
            `UPDATE experience_providers SET lat = ?, lon = ?, geocode_source = 'kommune_fallback', geocode_confidence = ? WHERE id = ?`
          ).run(state.lat, state.lon, state.confidence, id);
        }
        return id;
      }
      const approximate = { lat: RENNEBU_CENTROID.lat, lon: RENNEBU_CENTROID.lon, confidence: "approximate" };
      function read(id: string) {
        return db.prepare(
          `SELECT lat, lon, geocode_confidence, geocode_source, geocode_attempts, geocode_attempted_at
             FROM experience_providers WHERE id = ?`
        ).get(id) as {
          lat: number | null; lon: number | null; geocode_confidence: string | null; geocode_source: string | null;
          geocode_attempts: number | null; geocode_attempted_at: string | null;
        };
      }
      /** Park every provider except `ids`, so a tick works on exactly those rows. */
      function only(...ids: string[]): void {
        db.prepare(
          `UPDATE experience_providers SET geocode_attempts = 99 WHERE id NOT IN (${ids.map(() => "?").join(",")})`
        ).run(...ids);
      }
      const tick = (limit: number, fetchImpl: typeof fetch) => worker.experiencesGeocodeTick(limit, { fetchImpl, sleep: async () => {} });
      const miss = adresseFetch(null).impl;

      // ═══ A — the tick alone lifts an 'approximate' place-name row to 'sted' ═══
      const idInnset = seedProvider("p-a-innset", "Innset", approximate);
      {
        db.prepare("UPDATE experience_providers SET geocode_attempts = 2 WHERE id = ?").run(idInnset);
        only(idInnset);
        const stats = await tick(50, miss);
        const row = read(idInnset);
        assertTrue(Math.abs((row.lat ?? 0) - 62.72083) < 0.01 && Math.abs((row.lon ?? 0) - 10.04259) < 0.01,
          `A1: lifted to the corroborated Stedsnavn point, not left at the centroid (got ${row.lat}, ${row.lon})`);
        assertEq(row.geocode_confidence, "sted", "A2: geocode_confidence='sted'");
        assertEq(row.geocode_source, "stedsnavn_kommune", "A3: the tick's own Stedsnavn source label");
        assertEq(stats.providers_sted_fallback, 1, "A4: counted as a Stedsnavn lift");
        assertEq(row.geocode_attempts, 0, "A5: a lift resets the attempt counter");
        assertTrue(row.geocode_attempted_at != null, "A6: …and stamps the attempt");
      }

      // ═══ B — an unlifted row keeps its point, gets stamped and counted ═══
      const idSolheim = seedProvider("p-b-solheim", "Solheim", approximate);
      {
        only(idSolheim);
        const stats = await tick(50, miss);
        const row = read(idSolheim);
        assertEq(row.geocode_confidence, "approximate", "B1: not corroborated to Rennebu — confidence unchanged");
        assertEq(row.lat, RENNEBU_CENTROID.lat, "B2: …and the stored point untouched");
        assertEq(row.geocode_source, "kommune_fallback", "B3: …and the source untouched");
        assertEq(row.geocode_attempts, 1, "B4: the attempt is counted");
        assertTrue(row.geocode_attempted_at != null, "B5: the attempt is stamped");
        assertEq(stats.providers_processed, 1, "B6: one row processed");
      }

      // ═══ C — rotation: never-attempted first, then oldest attempt ═══
      const idFresh = seedProvider("p-z-tussestogo", "Tussestogo", approximate);
      {
        only(idSolheim, idFresh);
        const solheimBefore = read(idSolheim);
        await tick(1, miss);
        assertTrue(read(idFresh).geocode_attempted_at != null,
          "C1: limit=1 picks the never-attempted row although its id sorts after the attempted one");
        assertEq(read(idSolheim).geocode_attempted_at, solheimBefore.geocode_attempted_at, "C2: the attempted row waited its turn");
        await tick(1, miss);
        assertEq(read(idSolheim).geocode_attempts, 2, "C3: next tick takes the oldest attempt (the row from B)");
        assertEq(read(idFresh).geocode_attempts, 1, "C4: …not the one just tried");
      }

      // ═══ D — parking after MAX attempts ═══
      {
        only(idSolheim);
        let parkedNow = 0;
        for (let i = read(idSolheim).geocode_attempts ?? 0; i < MAX; i++) {
          parkedNow += (await tick(50, miss)).providers_parked_now;
        }
        const parked = read(idSolheim);
        assertEq(parked.geocode_attempts, MAX, `D1: attempts reached AGENTS_GEOCODE_MAX_ATTEMPTS (${MAX})`);
        assertEq(parkedNow, 1, "D2: providers_parked_now reported the transition once");
        const probe = adresseFetch(null);
        const stats = await tick(50, probe.impl);
        assertEq(stats.providers_processed, 0, "D3: a parked row is no longer selected");
        assertEq(probe.calls.length, 0, "D4: …and costs no Kartverket call");
        assertEq(read(idSolheim).geocode_attempted_at, parked.geocode_attempted_at, "D5: …and is not re-stamped");
        assertEq(read(idSolheim).geocode_confidence, "approximate", "D6: a parked row keeps its honest centroid");
      }

      // ═══ E — a 'high' row is never selected ═══
      const idHigh = seedProvider("p-e-high", "Berkåkvegen 1, 7391 Rennebu", { lat: 62.82, lon: 10.0, confidence: "high" });
      {
        only(idHigh);
        const probe = adresseFetch(/./, { lat: 62.9, lon: 10.1 });
        const stats = await tick(50, probe.impl);
        assertEq(stats.providers_processed, 0, "E1: a 'high' row is not selected");
        assertTrue(!probe.calls.some((u) => /Berkåkvegen/.test(u)), "E2: …no Kartverket call for it");
        const row = read(idHigh);
        assertEq(row.lat, 62.82, "E3: …and its point is untouched");
        assertEq(row.geocode_attempted_at, null, "E4: …and it is not stamped");
      }

      // ═══ F — no downgrade, and equal is not better ═══
      const idSted = seedProvider("p-f-sted", "Innset", { lat: 62.7, lon: 10.0, confidence: "sted" });
      {
        only(idSted);
        const stats = await tick(50, miss);
        const row = read(idSted);
        assertEq(row.geocode_confidence, "sted", "F1: confidence unchanged");
        assertEq(row.lat, 62.7, "F2: an equal-rank 'sted' answer does not overwrite the stored point");
        assertEq(stats.providers_sted_fallback, 0, "F3: nothing counted as lifted");
        assertEq(row.geocode_attempts, 1, "F4: the attempt is counted, so the row parks eventually");
        assertTrue(worker.providerLiftRank("approximate") < worker.providerLiftRank("sted")
          && worker.providerLiftRank("sted") < worker.providerLiftRank("low")
          && worker.providerLiftRank("medium") < worker.providerLiftRank("high")
          && worker.providerLiftRank("exact") === worker.providerLiftRank("high"),
          "F5: rank order no_match < approximate < sted < low < medium < high; an unknown value ranks as high (never overwritten)");
      }

      // ═══ G — no lift on a never-geocoded row: no_match, then Step D's centroid ═══
      const idNew = seedProvider("p-g-new", "Tussestogo");
      {
        only(idNew);
        const stats = await tick(50, miss);
        const row = read(idNew);
        assertEq(stats.providers_no_match, 1, "G1: counted as an adresse-API no_match");
        assertEq(row.geocode_confidence, "approximate", "G2: Step D gave it the kommune centroid in the same tick");
        assertEq(row.lat, RENNEBU_CENTROID.lat, "G3: …at the Rennebu centroid");
        assertEq(row.geocode_attempts, 1, "G4: the Step A attempt was counted");
      }

      // ═══ H — the cleaned street lifts a c/o row the raw query misses ═══
      const idCareOf = seedProvider("p-h-careof", "c/o Josef Flatlandsmo, Åbyfaret 12B", approximate);
      {
        only(idCareOf);
        const probe = adresseFetch(/sok=Åbyfaret 12B/i);
        const stats = await tick(50, probe.impl);
        const row = read(idCareOf);
        assertTrue(Math.abs((row.lat ?? 0) - 62.75) < 1e-6, `H1: lifted to the address-tier hit (got ${row.lat})`);
        assertEq(row.geocode_source, "kartverket", "H2: by the adresse-API ladder");
        assertEq(row.geocode_confidence, "high", "H3: at its first-step confidence");
        assertEq(stats.providers_high, 1, "H4: counted as a high lift");
        assertTrue(probe.calls.some((u) => /sok=c\/o Josef/i.test(u)), "H5: the raw text was tried first");
      }

      // ═══ I — the sweep is gone ═══
      {
        const exported = Object.keys(worker);
        assertTrue(!exported.some((k) => /Backlog/i.test(k)), `I1: no backlog-sweep export remains (got ${exported.filter((k) => /Backlog/i.test(k))})`);
      }

      // ═══ J — race: the row changes while the tick waits on Kartverket ═══
      const saveOwnerAddress = (id: string) => db.prepare(
        `UPDATE experience_providers
            SET adresse = 'Berkåkvegen 7', postnummer = '7391', poststed = 'Rennebu',
                lat = 62.83, lon = 10.01, geocode_source = 'kartverket', geocode_confidence = 'high'
          WHERE id = ?`
      ).run(id);
      function racingFetch(id: string, hitPrefix: RegExp | null) {
        let saved = false;
        return (async (input: any) => {
          if (!saved) { saved = true; saveOwnerAddress(id); } // mid-tick, before the answer returns
          const url = decodeURIComponent(String(input));
          const adresser = hitPrefix && hitPrefix.test(url) ? [{ representasjonspunkt: { lat: 62.75, lon: 9.9 } }] : [];
          return { ok: true, status: 200, json: async () => ({ adresser }) } as unknown as Response;
        }) as unknown as typeof fetch;
      }
      function assertOwnerSurvived(id: string, tag: string) {
        const row = db.prepare(
          `SELECT lat, lon, geocode_confidence, geocode_source, postnummer, poststed, geocode_attempts FROM experience_providers WHERE id = ?`
        ).get(id) as any;
        assertEq(row.lat, 62.83, `${tag}: the owner's point survives`);
        assertEq(row.geocode_confidence, "high", `${tag}: …and its confidence`);
        assertEq(row.geocode_source, "kartverket", `${tag}: …and its source`);
        assertEq(row.postnummer, "7391", `${tag}: …and postnummer`);
        assertEq(row.poststed, "Rennebu", `${tag}: …and poststed`);
        assertTrue(!row.geocode_attempts, `${tag}: …and no attempt is counted against the new address`);
      }
      const idRaceLift = seedProvider("p-j-race-lift", "c/o Kari Nordmann, Åbyfaret 12B", approximate);
      {
        only(idRaceLift);
        const stats = await tick(50, racingFetch(idRaceLift, /sok=Åbyfaret 12B/i));
        assertOwnerSurvived(idRaceLift, "J1 (lift)");
        assertEq(stats.providers_skipped_race, 1, "J1: the stale lift is counted as a race");
        assertEq(stats.providers_high, 0, "J1: …and not as a lift");
      }
      const idRaceNoMatch = seedProvider("p-j-race-nomatch", "Tussestogo");
      {
        only(idRaceNoMatch);
        const stats = await tick(50, racingFetch(idRaceNoMatch, null));
        assertOwnerSurvived(idRaceNoMatch, "J2 (no_match)");
        assertEq(stats.providers_skipped_race, 1, "J2: the stale no_match is counted as a race");
      }
    } catch (err: any) {
      failed++;
      failures.push("experiences-geocode-rotation: unexpected error: " + String(err?.message || err) + (err?.stack ? `\n${err.stack}` : ""));
    } finally {
      geo.__setGeocodingFetchForTesting();
      geo.__clearGeocodeCacheForTesting();
      try {
        (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
      } catch { /* nothing to reset */ }
      if (prevExperiencesDbPath === undefined) delete process.env.EXPERIENCES_DB_PATH;
      else process.env.EXPERIENCES_DB_PATH = prevExperiencesDbPath;
      restoreModuleCache();
    }

    return { passed, failed, failures };
  })();
}

// Standalone runner
if (require.main === module) {
  runExperiencesGeocodeRotationTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
