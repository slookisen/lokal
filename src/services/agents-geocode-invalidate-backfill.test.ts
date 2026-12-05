/**
 * agents-geocode-invalidate-backfill.test.ts — dev-request
 * 2026-09-11-rettet-adresse-oppdaterer-ikke-kartpunktet, item 2 ("Rydd
 * etterslepet" — the one-time backfill for the PRE-EXISTING backlog).
 *
 * Covers:
 *   b1-b7   the "Valens heimelaga" scenario: a row already at
 *           geo_precision='address' whose CURRENT address (Nordagutu)
 *           resolves ~210 km from the stored point (Haugesund-area) is
 *           RE-GEOCODE-FLAGGED and its geocode fields are CLEARED — never a
 *           new coordinate written, only invalidated
 *   b8-b10  a fresh re-check that agrees with the stored point within the
 *           50 km threshold is CONFIRMED PLAUSIBLE and left untouched
 *   b11-b13 a fresh re-check that Kartverket cannot resolve at all
 *           (no_match) is REJECTED AS UNCERTAIN — "never write an
 *           uncorroborated point" means never CLEARING one either when we
 *           cannot corroborate a problem — and the stored point survives
 *           byte-identical
 *   b14-b16 the 50 km threshold itself: ~44.5 km away stays plausible,
 *           ~55.6 km away is flagged (not just the extreme 210 km case)
 *   b17     aggregate counts across one tick match exactly (processed /
 *           re_geocode_flagged / confirmed_plausible / rejected_uncertain)
 *   b18-b20 eligibility: a row NOT at geo_precision='address' (e.g. 'city')
 *           is never selected; nor is an 'address'-precision row missing a
 *           postal_code
 *   b21-b23 dry_run: reports the SAME flagged outcome, writes NOTHING
 *   b24     agentsGeocodeInvalidateBackfillQueueStatus() counts exactly the
 *           eligible rows
 *   b25-b30 dev-request 2026-09-11-geo-pagination: a page where EVERY row is
 *           left unchanged (confirmed_plausible / rejected_uncertain — no
 *           geo_precision write either way) still ADVANCES on the next call
 *           via the `next_after` cursor, instead of the plain
 *           `ORDER BY id LIMIT ?` re-selecting the exact same rows forever
 *   c1-c16  dev-request 2026-12-04-rfb-kartpunkt-etterslep-etter-rettet-adresse
 *           (cohort "centroid"): a Romstad-shaped row (Molde point, postal
 *           7160 Bjugn, precision not 'address') is flagged and, on apply,
 *           reset; a row within 50 km is untouched; a Kartverket miss or an
 *           unknown postal code is rejected_uncertain; dry run writes nothing;
 *           'address'-precision rows are never selected by this cohort; the
 *           default cohort is unchanged. Network seam: the geocoding
 *           service's __setGeocodingFetchForTesting.
 *
 * Every scenario asserts the geocode-field RESET is the exact same
 * seven-field shape PUT /admin/knowledge's own invalidation uses (geo_
 * precision/lat/lng/geocode_source/geocode_outcome -> NULL, geocode_attempts
 * -> 0, geocode_attempted_at -> NULL), and that the freshly-looked-up
 * lat/lng from the mocked Kartverket response is NEVER written to the DB
 * anywhere — only used to compute the distance, then discarded.
 *
 * Setup mirrors agents-geocode-worker.test.ts: an in-memory DB running the
 * REAL production schema via __setDbForTesting/__initSchemaForTesting, the
 * singleton restored with __peekDbForTesting() in `finally`. The only
 * network seam is InvalidateBackfillDeps.fetchImpl and it is always
 * injected — nothing here touches the network.
 *
 * Exported runAgentsGeocodeInvalidateBackfillTests({log}) -> TestSummary;
 * wired into tests/test.ts.
 * Standalone: npx tsx src/services/agents-geocode-invalidate-backfill.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function addrHit(lat: number, lon: number) {
  return { adresser: [{ representasjonspunkt: { lat, lon } }] };
}
const EMPTY = { adresser: [] };

export function runAgentsGeocodeInvalidateBackfillTests(
  opts: { log?: boolean } = {},
): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(
      actual === expected,
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
    );
  }

  return (async () => {
    const prevDb = initMod.__peekDbForTesting();
    const db = new Database(":memory:");

    // ── The single injected network seam ──────────────────────────────
    // Routed by a distinctive token in each test address so each scenario
    // gets exactly the fixture it declared. An unrecognised query answers
    // EMPTY (no_match) — the safe direction, since it can only ever produce
    // a REJECTION, never a false confirm or a false flag.
    const calls: string[] = [];
    const fetchImpl = (async (input: any) => {
      const url = decodeURIComponent(String(input));
      calls.push(url);
      let body: any = EMPTY;
      if (/nordagutuvegen/i.test(url)) body = addrHit(59.43, 9.32);
      else if (/boundaryfarveien/i.test(url)) body = addrHit(60.5, 10.0);
      else if (/boundarynearveien/i.test(url)) body = addrHit(60.4, 10.0);
      else if (/agreeveien/i.test(url)) body = addrHit(60.0, 10.0);
      // "uncertainveien" and anything unrecognised fall through to EMPTY.
      return { ok: true, status: 200, json: async () => body } as unknown as Response;
    }) as unknown as typeof fetch;
    const deps = { fetchImpl, sleep: async () => {} };

    try {
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);

      const worker = require("./agents-geocode-invalidate-backfill") as
        typeof import("./agents-geocode-invalidate-backfill");

      const insertAgent = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key,
                             lat, lng, city, is_active, geo_precision,
                             geocode_source, geocode_outcome, geocode_attempts, geocode_attempted_at)
         VALUES (@id, @name, 'Lokal matprodusent', 'test', 'a@b.no', 'https://example.no',
                 'producer', @api_key, @lat, @lng, @city, 1, @geo_precision,
                 @geocode_source, @geocode_outcome, @geocode_attempts, @geocode_attempted_at)`,
      );
      const insertKnowledge = db.prepare(
        `INSERT INTO agent_knowledge (agent_id, address, postal_code) VALUES (?, ?, ?)`,
      );
      const seed = (o: {
        id: string; name: string; lat: number; lng: number; city?: string | null;
        geo_precision?: string | null; address?: string | null; postal_code?: string | null;
      }) => {
        insertAgent.run({
          id: o.id, name: o.name, api_key: `key-${o.id}`,
          lat: o.lat, lng: o.lng, city: o.city ?? null,
          geo_precision: o.geo_precision ?? "address",
          geocode_source: "kartverket_adresse", geocode_outcome: "high",
          geocode_attempts: 0, geocode_attempted_at: "2026-09-08T10:00:00.000Z",
        });
        if (o.address !== undefined || o.postal_code !== undefined) {
          insertKnowledge.run(o.id, o.address ?? null, o.postal_code ?? null);
        }
      };
      const rowOf = (id: string) => db
        .prepare(
          `SELECT lat, lng, geo_precision, geocode_source, geocode_outcome,
                  geocode_attempts, geocode_attempted_at
             FROM agents WHERE id = ?`,
        )
        .get(id) as any;

      // ── b1-b7, b14-b17: one controlled tick with a fully known cohort ──
      // "Valens heimelaga" scenario, the ~55.6 km / ~44.5 km threshold
      // boundary, and the no_match rejection, all in ONE tick so the
      // aggregate counts (b17) can be asserted exactly.
      seed({
        id: "valen-01", name: "Valens Heimelaga", lat: 59.69314, lng: 5.47994,
        geo_precision: "address", address: "Nordagutuvegen, 3820 Nordagutu", postal_code: "3820",
      });
      seed({
        id: "far-01", name: "Boundary Far Gård", lat: 60.0, lng: 10.0,
        geo_precision: "address", address: "Boundaryfarveien 1", postal_code: "1000",
      });
      seed({
        id: "near-01", name: "Boundary Near Gård", lat: 60.0, lng: 10.0,
        geo_precision: "address", address: "Boundarynearveien 1", postal_code: "1000",
      });
      seed({
        id: "unsure-01", name: "Uncertain Gård", lat: 63.0, lng: 10.0,
        geo_precision: "address", address: "Uncertainveien 5", postal_code: "9990",
      });
      // Not eligible: wrong precision tier, and missing postal_code.
      seed({
        id: "skip-city-01", name: "Skip City Gård", lat: 60.0, lng: 10.0,
        geo_precision: "city", address: "Agreeveien 9", postal_code: "1000",
      });
      seed({
        id: "skip-nopostal-01", name: "Skip No Postal Gård", lat: 60.0, lng: 10.0,
        geo_precision: "address", address: "Agreeveien 9", postal_code: "",
      });

      const r = await worker.agentsGeocodeInvalidateBackfillTick(50, deps);

      // ── b1-b7: Valens heimelaga — flagged and cleared ────────────────
      const valen = rowOf("valen-01");
      assertEq(valen.geo_precision, null, "b1: geo_precision cleared — the row leaves the ceiling agents-geocode-worker.ts would otherwise never revisit");
      assertEq(valen.lat, null, "b2: lat cleared — the stale Haugesund-area point is gone");
      assertEq(valen.lng, null, "b3: lng cleared");
      assertEq(valen.geocode_source, null, "b4: geocode_source cleared");
      assertEq(valen.geocode_outcome, null, "b5: geocode_outcome cleared");
      assertEq(valen.geocode_attempts, 0, "b6: geocode_attempts reset to 0");
      assertEq(valen.geocode_attempted_at, null, "b7: geocode_attempted_at cleared — selectable again next tick");
      const valenPlanned = r.planned.find((p) => p.agent_id === "valen-01");
      assertEq(valenPlanned?.outcome, "re_geocode_flagged", "b7b: reported outcome is re_geocode_flagged");
      assertTrue((valenPlanned?.distance_km ?? 0) > 200, `b7c: reported distance ~210 km (got ${valenPlanned?.distance_km})`);
      assertTrue(valenPlanned?.stored_lat === 59.69314 && valenPlanned?.stored_lng === 5.47994,
        "b7d: the planned entry names the STORED (old, wrong) point, not the fresh one — the fresh point is never persisted or presented as the answer");

      // ── b14-b16: the 50 km threshold itself ──────────────────────────
      const far = rowOf("far-01");
      assertEq(far.geo_precision, null, "b14a: ~55.6 km away — flagged and cleared, same as the extreme case");
      const near = rowOf("near-01");
      assertEq(near.geo_precision, "address", "b15a: ~44.5 km away — within threshold, left at address precision");
      assertEq(near.lat, 60.0, "b15b: …and its coordinate untouched");
      const farPlanned = r.planned.find((p) => p.agent_id === "far-01");
      const nearPlanned = r.planned.find((p) => p.agent_id === "near-01");
      assertTrue(!!farPlanned && farPlanned.distance_km! > 50, `b16a: far-01 distance > 50 km (got ${farPlanned?.distance_km})`);
      assertTrue(!!nearPlanned && nearPlanned.distance_km! < 50, `b16b: near-01 distance < 50 km (got ${nearPlanned?.distance_km})`);

      // ── b11-b13: no_match -> rejected, never guessed, never cleared ──
      const unsure = rowOf("unsure-01");
      assertEq(unsure.geo_precision, "address", "b11: a fresh re-check that finds nothing leaves the row exactly as it was");
      assertEq(unsure.lat, 63.0, "b12: …coordinate byte-identical");
      const unsurePlanned = r.planned.find((p) => p.agent_id === "unsure-01");
      assertEq(unsurePlanned?.outcome, "rejected_uncertain", "b13: reported as rejected_uncertain, not silently dropped");

      // ── b18-b20: ineligible rows were never even selected ────────────
      assertTrue(!r.planned.find((p) => p.agent_id === "skip-city-01"), "b18: geo_precision='city' row never appears in planned — not selected at all");
      assertTrue(!r.planned.find((p) => p.agent_id === "skip-nopostal-01"), "b19: an 'address'-precision row with no postal_code is never selected");
      const skipCity = rowOf("skip-city-01");
      assertEq(skipCity.geo_precision, "city", "b20: …and its row is completely untouched");

      // ── b17: aggregate counts, over exactly the 4 eligible rows above ──
      assertEq(r.processed, 4, "b17a: processed = exactly the 4 eligible rows (skip-* excluded)");
      assertEq(r.re_geocode_flagged, 2, "b17b: re_geocode_flagged = 2 (valen-01, far-01)");
      assertEq(r.confirmed_plausible, 1, "b17c: confirmed_plausible = 1 (near-01)");
      assertEq(r.rejected_uncertain, 1, "b17d: rejected_uncertain = 1 (unsure-01)");
      assertEq(r.errors, 0, "b17e: errors = 0");

      // ── b24: queue status reflects what is left (near/unsure still 'address') ──
      const status = worker.agentsGeocodeInvalidateBackfillQueueStatus();
      assertEq(status.eligible, 2, "b24: eligible = near-01 + unsure-01 (valen-01/far-01 dropped out after being cleared)");

      // ── b21-b23: dry_run reports the SAME flagged outcome, writes NOTHING ──
      seed({
        id: "dryrun-01", name: "Dry Run Gård", lat: 59.69314, lng: 5.47994,
        geo_precision: "address", address: "Nordagutuvegen, 3820 Nordagutu", postal_code: "3820",
      });
      const beforeDry = rowOf("dryrun-01");
      const dr = await worker.agentsGeocodeInvalidateBackfillTick(50, { ...deps, dryRun: true });
      const afterDry = rowOf("dryrun-01");
      const dryPlanned = dr.planned.find((p) => p.agent_id === "dryrun-01");
      assertEq(dryPlanned?.outcome, "re_geocode_flagged", "b21: dry run still IDENTIFIES the flagged row");
      assertEq(afterDry.geo_precision, beforeDry.geo_precision, "b22: …but geo_precision is byte-identical (nothing written)");
      assertEq(afterDry.lat, beforeDry.lat, "b23: …and lat is byte-identical");

      // ── b25-b30: pagination — a fully-unchanged page still ADVANCES ──
      // Explicit ids that sort AFTER every id used above ('z' > any of
      // v/f/n/u/s/d), so `after: "zz-cursor-00"` isolates this section from
      // however many rows above are still eligible, regardless of their ids.
      seed({
        id: "zz-cursor-01", name: "Cursor Gård 1", lat: 60.0, lng: 10.0,
        geo_precision: "address", address: "Uncertainveien 5", postal_code: "9990",
      });
      seed({
        id: "zz-cursor-02", name: "Cursor Gård 2", lat: 60.0, lng: 10.0,
        geo_precision: "address", address: "Uncertainveien 5", postal_code: "9990",
      });
      seed({
        id: "zz-cursor-03", name: "Cursor Gård 3", lat: 60.0, lng: 10.0,
        geo_precision: "address", address: "Uncertainveien 5", postal_code: "9990",
      });

      const cursorPage1 = await worker.agentsGeocodeInvalidateBackfillTick(2, { ...deps, after: "zz-cursor-00" });
      assertEq(cursorPage1.processed, 2, "b25: page 1 processes exactly `limit` rows");
      assertEq(cursorPage1.next_after, "zz-cursor-02", "b26: next_after is the id of the LAST row this call processed");
      const cursorPage1Ids = cursorPage1.planned.map((p) => p.agent_id);
      assertTrue(
        cursorPage1Ids.includes("zz-cursor-01") && cursorPage1Ids.includes("zz-cursor-02") && !cursorPage1Ids.includes("zz-cursor-03"),
        `b27: page 1 covers rows 1-2, not row 3 (got ${JSON.stringify(cursorPage1Ids)})`
      );
      // Neither row changed (fresh re-check misses -> rejected_uncertain, no
      // write) — both STILL eligible, exactly the condition that made a
      // cursor-less call re-select the same rows forever.
      assertEq(rowOf("zz-cursor-01").geo_precision, "address", "b28: row 1 left unchanged (rejected_uncertain, never guessed)");

      const cursorPage2 = await worker.agentsGeocodeInvalidateBackfillTick(2, { ...deps, after: cursorPage1.next_after ?? undefined });
      const cursorPage2Ids = cursorPage2.planned.map((p) => p.agent_id);
      assertTrue(
        !cursorPage2Ids.includes("zz-cursor-01") && !cursorPage2Ids.includes("zz-cursor-02"),
        `b29: page 2 does NOT re-process the rows page 1 already processed, even though neither changed (got ${JSON.stringify(cursorPage2Ids)})`
      );
      assertTrue(
        cursorPage2Ids.includes("zz-cursor-03") && cursorPage2.next_after === null,
        `b30: page 2 reaches row 3, and next_after is null once the page comes back shorter than \`limit\` — backlog exhausted (ids=${JSON.stringify(cursorPage2Ids)}, next_after=${cursorPage2.next_after})`
      );

      // ── c1-c16: cohort "centroid" ────────────────────────────────────
      const geoSvc = require("./geocoding-service") as typeof import("./geocoding-service");
      const stedUrls: string[] = [];
      let raceHook: (() => void) | null = null;
      geoSvc.__setGeocodingFetchForTesting((async (input: any) => {
        const url = decodeURIComponent(String(input));
        stedUrls.push(url);
        let navn: any[] = [];
        if (/sok=BJUGN/i.test(url)) {
          // Real Kartverket honours knr server-side: the hit is in Ørland (5057).
          if (!/knr=/.test(url) || /knr=5057/.test(url)) {
            navn = [{
              navneobjekttype: "Tettsted",
              stedsnavn: [{ skrivemåte: "Bjugn", navnestatus: "hovednavn" }],
              kommuner: [{ kommunenummer: "5057", kommunenavn: "Ørland" }],
              representasjonspunkt: { nord: 63.765, øst: 9.809 },
            }];
          }
          if (raceHook) { raceHook(); raceHook = null; }
        } else if (/sok=HUSBY/i.test(url) && !/knr=/.test(url)) {
          // Right name, WRONG kommune (Nesna is 1828): only an unfiltered search finds it.
          navn = [{
            navneobjekttype: "Tettsted",
            stedsnavn: [{ skrivemåte: "Husby", navnestatus: "hovednavn" }],
            kommuner: [{ kommunenummer: "3001", kommunenavn: "Halden" }],
            representasjonspunkt: { nord: 59.1, øst: 11.4 },
          }];
        }
        return { ok: true, status: 200, json: async () => ({ navn }) } as unknown as Response;
      }) as unknown as typeof fetch);
      try {
        // Isolate from the rows seeded above: ids sort after all of them.
        seed({ id: "zy-romstad", name: "Romstad Gård", lat: 62.7375, lng: 7.1591, geo_precision: "city", address: "Furunesvn. 396", postal_code: "7160" });
        seed({ id: "zy-null-prec", name: "Null Prec Gård", lat: 62.7375, lng: 7.1591, geo_precision: "city", address: null, postal_code: "7160" });
        db.prepare("UPDATE agents SET geo_precision = NULL WHERE id = 'zy-null-prec'").run(); // seed() maps null to 'address'
        seed({ id: "zy-near", name: "Near Gård", lat: 63.70, lng: 9.70, geo_precision: "city", address: "Nær 1", postal_code: "7160" });
        seed({ id: "zy-miss", name: "Miss Gård", lat: 62.7375, lng: 7.1591, geo_precision: "city", address: "Bom 1", postal_code: "9990" });
        seed({ id: "zy-badpostal", name: "Bad Postal Gård", lat: 62.7375, lng: 7.1591, geo_precision: "city", address: "Bom 2", postal_code: "0000" });
        seed({ id: "zy-addr", name: "Address Gård", lat: 62.7375, lng: 7.1591, geo_precision: "address", address: "Adr 1", postal_code: "7160" });
        seed({ id: "zy-husby", name: "Husby Gård", lat: 66.0, lng: 13.0, geo_precision: "city", address: "Hus 1", postal_code: "8723" });
        geoSvc.__clearGeocodeCacheForTesting();
        const cStatus = worker.agentsGeocodeCentroidBackfillQueueStatus();
        assertEq(cStatus.eligible, 7, "c1: queue status counts the 6 rows seeded here plus skip-city-01 (non-address, point, postal code)");

        const snap = (id: string) => JSON.stringify(rowOf(id));
        const romBefore = snap("zy-romstad");
        const dry = await worker.agentsGeocodeCentroidBackfillTick(200, { after: "zy-", dryRun: true });
        assertEq(dry.cohort, "centroid", "c2: result names the cohort");
        assertEq(dry.dry_run, true, "c3: dry_run echoed");
        assertEq(snap("zy-romstad"), romBefore, "c4: dry run writes nothing for the flagged row");
        const dRom = dry.planned.find((p) => p.agent_id === "zy-romstad");
        assertEq(dRom?.outcome, "re_geocode_flagged", "c5: Romstad-shaped row (Molde point, postal 7160) flagged");
        assertTrue((dRom?.distance_km ?? 0) > 150 && (dRom?.distance_km ?? 0) < 200, `c6: distance ~175 km (got ${dRom?.distance_km})`);
        assertEq(dRom?.postal_code, "7160", "c7: row reports the postal code");
        assertTrue(!Object.keys(dRom ?? {}).some((k) => /name|email|phone|address/i.test(k)), "c8: planned rows carry no name/contact/address fields");
        assertTrue(!dry.planned.some((p) => p.agent_id === "zy-addr") && !dry.planned.some((p) => !p.agent_id.startsWith("zy-")), "c9: 'address'-precision row and rows from earlier cohorts are never selected");

        geoSvc.__clearGeocodeCacheForTesting();
        const lookupsAfterDry = stedUrls.filter((u) => /sok=BJUGN/i.test(u)).length;
        const applied = await worker.agentsGeocodeCentroidBackfillTick(200, { after: "zy-", dryRun: false });
        const rom = rowOf("zy-romstad");
        assertTrue(rom.geo_precision === null && rom.lat === null && rom.lng === null && rom.geocode_attempts === 0 && rom.geocode_attempted_at === null,
          "c10: on apply the flagged row's geocode fields are reset");
        assertEq(rowOf("zy-null-prec").lat, null, "c11: NULL-precision row with a far point is also reset");
        assertEq(rowOf("zy-near").lat, 63.70, "c12: row within 50 km is untouched");
        assertEq(applied.planned.find((p) => p.agent_id === "zy-near")?.outcome, "confirmed_plausible", "c13: near row reported confirmed_plausible");
        assertEq(applied.planned.find((p) => p.agent_id === "zy-miss")?.outcome, "rejected_uncertain", "c14a: Kartverket miss -> rejected_uncertain");
        assertEq(applied.planned.find((p) => p.agent_id === "zy-badpostal")?.outcome, "rejected_uncertain", "c14b: unknown postal code -> rejected_uncertain");
        const husby = applied.planned.find((p) => p.agent_id === "zy-husby");
        assertEq(husby?.outcome, "rejected_uncertain", "c19: right name but wrong kommune -> rejected_uncertain");
        assertEq(rowOf("zy-husby").lat, 66.0, "c20: wrong-kommune row untouched (no false reset)");
        assertEq(dRom?.geo_precision, "city", "c21: planned rows carry geo_precision");
        assertEq(dry.planned.find((p) => p.agent_id === "zy-null-prec")?.geo_precision, null, "c21b: NULL precision reported as null");
        assertEq(rowOf("zy-miss").lat, 62.7375, "c15: uncertain rows are never reset");
        assertEq(applied.re_geocode_flagged, 2, "c16a: 2 flagged (zy-romstad, zy-null-prec)");
        assertEq(applied.errors, 0, "c16b: no errors");
        assertEq(stedUrls.filter((u) => /sok=BJUGN/i.test(u)).length - lookupsAfterDry, 1, "c16c: one Kartverket lookup per distinct place per call");
        assertEq(rowOf("zy-addr").geo_precision, "address", "c16d: address-precision row untouched by this cohort");

        // N2: the point changes while the lookup is in flight -> not reset.
        seed({ id: "zy-zrace", name: "Race Gård", lat: 62.7375, lng: 7.1591, geo_precision: "city", address: "Race 1", postal_code: "7160" });
        geoSvc.__clearGeocodeCacheForTesting();
        raceHook = () => { db.prepare("UPDATE agents SET lat = 63.7, lng = 9.8 WHERE id = 'zy-zrace'").run(); };
        const race = await worker.agentsGeocodeCentroidBackfillTick(200, { after: "zy-z", dryRun: false });
        assertEq(race.planned.find((p) => p.agent_id === "zy-zrace")?.outcome, "rejected_uncertain", "c22: concurrent change -> not reset");
        assertEq(rowOf("zy-zrace").lat, 63.7, "c23: concurrently updated point survives");
        seed({ id: "zy-zrace2", name: "Race2 Gård", lat: 62.7375, lng: 7.1591, geo_precision: "city", address: "Race 2", postal_code: "7160" });
        geoSvc.__clearGeocodeCacheForTesting();

        // N4: route level (router.handle with a fake req/res, like the sibling admin-route tests).
        const router = (require("../routes/marketplace") as any).default;
        const setKey = !(process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY);
        if (setKey) process.env.ADMIN_KEY = "geocode-invalidate-backfill-standalone-key";
        const key = (process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY) as string;
        const call = (body: any) => new Promise<{ status: number; body: any }>((resolve) => {
          const headers: Record<string, string> = { "x-admin-key": key };
          const req: any = { method: "POST", url: "/admin/agents/geocode-invalidate-backfill", originalUrl: "/admin/agents/geocode-invalidate-backfill",
            query: {}, headers, body, ip: "127.0.0.1", get: (n: string) => headers[n.toLowerCase()] };
          const res: any = { statusCode: 200,
            status(c: number) { this.statusCode = c; return this; },
            json(b: any) { resolve({ status: this.statusCode, body: b }); return this; },
            end() { resolve({ status: this.statusCode, body: undefined }); return this; },
            setHeader() { return this; }, set() { return this; } };
          router.handle(req, res, () => resolve({ status: 0, body: undefined }));
        });
        try {
          assertEq((await call({ cohort: "address" })).status, 400, "c24: cohort 'address' -> 400");
          assertEq((await call({ cohort: "bogus" })).status, 400, "c25: unknown cohort -> 400");
          assertEq((await call({ cohort: "centroid", dry_run: "true" })).status, 400, "c26: strict dry_run parser still applies to centroid");
          const before2 = JSON.stringify(rowOf("zy-zrace2"));
          const rr = await call({ cohort: "centroid", after: "zy-zrace-" });
          assertEq(rr.status, 200, "c27: centroid route call ok");
          assertEq(rr.body?.data?.dry_run, true, "c28: centroid defaults to dry run when dry_run omitted");
          assertEq(rr.body?.data?.cohort, "centroid", "c29: response names the cohort");
          assertEq(rr.body?.data?.planned?.find((p: any) => p.agent_id === "zy-zrace2")?.outcome, "re_geocode_flagged", "c30: flagged in dry run");
          assertEq(JSON.stringify(rowOf("zy-zrace2")), before2, "c31: omitted dry_run wrote nothing");
          geoSvc.__clearGeocodeCacheForTesting();
          const rd = await call({ limit: 1, after: "zz-" });
          assertEq(rd.status === 200 && rd.body?.data?.cohort === undefined, true, "c32: omitted cohort runs the default cohort");
        } finally {
          if (setKey) delete process.env.ADMIN_KEY;
        }

        const def = await worker.agentsGeocodeInvalidateBackfillTick(50, { ...deps, dryRun: true, after: "zy-" });
        const defIds = def.planned.map((p) => p.agent_id).filter((id) => id.startsWith("zy-"));
        assertEq(JSON.stringify(defIds), JSON.stringify(["zy-addr"]), "c17: default cohort still selects only the 'address' row among this section's rows");
      } finally {
        geoSvc.__setGeocodingFetchForTesting();
      }
    } finally {
      initMod.__setDbForTesting(prevDb);
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }

    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runAgentsGeocodeInvalidateBackfillTests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    // Importing the marketplace router (route-level cases) leaves timers open.
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
