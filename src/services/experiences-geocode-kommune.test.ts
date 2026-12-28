/**
 * experiences-geocode-kommune.test.ts — dev-request
 * 2026-07-25-reisesok-korridor-discovery-og-naerhetssok, Fase 0a, end-to-end.
 *
 * geocoding-honesty.test.ts proves the LOOKUP now resolves «Flakstad» to
 * Flakstad kommune in Lofoten instead of the Navnegard «Flagstad» near Hamar.
 * This file proves the SYMPTOM Daniel actually saw is gone: OpplevAgent's
 * discover_experiences at the Elverum coordinates (60.9866, 11.4432,
 * radius_km 30) returned «Nusfjord Arctic Resort» — a Lofoten provider —
 * reporting distance_km 26.2 when the true distance is 788 km.
 *
 * Chain under test, exactly as it runs in production:
 *   experiencesGeocodeTick() Step C  →  geocodingService.geocodeKommune()
 *   →  experiences.loc_lat/loc_lon   →  discoverExperiences() radius filter.
 *
 * Real experiences schema in an in-memory DB (EXPERIENCES_DB_PATH=":memory:",
 * same setup as experiences-seo-sok-geo.test.ts). The Kartverket/Kommuneinfo
 * HTTP seam is injected with verbatim 2026-07-25 captures — no network.
 *
 * D2 (dev-request 2026-12-28-opplevagent-sok-forstaar-sporsmalet): points that
 * are already stored wrong are replaced by Step C2 (D2-1..D2-5 below).
 *
 * Exported runExperiencesGeocodeKommuneTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/services/experiences-geocode-kommune.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// Verbatim captures (trimmed to the fields the service reads), 2026-07-25.
const STEDSNAVN_FLAKSTAD = {
  metadata: { totaltAntallTreff: 8 },
  navn: [
    { navneobjekttype: "Navnegard", representasjonspunkt: { nord: 60.81836, øst: 11.10518 }, stedsnavn: [{ skrivemåte: "Flagstad" }] },
    { navneobjekttype: "Gard", representasjonspunkt: { nord: 69.19054, øst: 17.04435 }, stedsnavn: [{ skrivemåte: "Flakstad" }] },
    { navneobjekttype: "Gard", representasjonspunkt: { nord: 68.10598, øst: 13.30085 }, stedsnavn: [{ skrivemåte: "Flakstad" }] },
  ],
};

const KOMMUNEINFO_FLAKSTAD = {
  antallTreff: 1,
  kommuner: [{
    kommunenavn: "Flakstad", kommunenavnNorsk: "Flakstad", kommunenummer: "1859",
    fylkesnavn: "Nordland", gyldigeNavn: [{ navn: "Flakstad", prioritet: 1 }],
    punktIOmrade: { coordinates: [13.047428499262, 68.12146144533], type: "Point" },
    avgrensningsboks: {
      type: "Polygon",
      coordinates: [[
        [12.470102725795, 67.847965300586], [12.470102725795, 68.393178536783],
        [13.579708426956, 68.393178536783], [13.579708426956, 67.847965300586],
        [12.470102725795, 67.847965300586],
      ]],
    },
  }],
};

const KOMMUNEINFO_ELVERUM = {
  antallTreff: 1,
  kommuner: [{
    kommunenavn: "Elverum", kommunenavnNorsk: "Elverum", kommunenummer: "3420",
    fylkesnavn: "Innlandet", gyldigeNavn: [{ navn: "Elverum", prioritet: 1 }],
    punktIOmrade: { coordinates: [11.7345, 60.9728], type: "Point" },
    avgrensningsboks: {
      type: "Polygon",
      coordinates: [[
        [11.09, 60.61], [11.09, 61.20], [12.14, 61.20], [12.14, 60.61], [11.09, 60.61],
      ]],
    },
  }],
};

// The Elverum query point from the live bug report.
const ELVERUM = { lat: 60.9866, lng: 11.4432 };

export function runExperiencesGeocodeKommuneTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }

  return (async () => {
    const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
    process.env.EXPERIENCES_DB_PATH = ":memory:";

    const dbFactoryPath = require.resolve("../database/db-factory");
    const expStorePath = require.resolve("./experience-store");
    const workerPath = require.resolve("./experiences-geocode-worker");
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([dbFactoryPath, expStorePath, workerPath]);

    const geo = require("./geocoding-service") as typeof import("./geocoding-service");

    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body } as unknown as Response);
    const notFound = () => ({ ok: false, status: 404, json: async () => ({}) } as unknown as Response);
    geo.__setGeocodingFetchForTesting((async (input: any) => {
      const url = decodeURIComponent(String(input));
      if (url.includes("/kommuneinfo/")) {
        if (/knavn=flakstad/i.test(url) || /kommuner\/1859/.test(url)) return json(KOMMUNEINFO_FLAKSTAD);
        if (/knavn=elverum/i.test(url) || /kommuner\/3420/.test(url)) return json(KOMMUNEINFO_ELVERUM);
        return notFound();
      }
      if (url.includes("/stedsnavn/")) {
        if (/sok=flakstad(&|$)/i.test(url)) return json(STEDSNAVN_FLAKSTAD);
        return json({ metadata: { totaltAntallTreff: 0 }, navn: [] });
      }
      return notFound();
    }) as unknown as typeof fetch);
    geo.__clearGeocodeCacheForTesting();

    try {
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expStore = require("./experience-store") as typeof import("./experience-store");
      const { experiencesGeocodeTick } = require("./experiences-geocode-worker") as
        typeof import("./experiences-geocode-worker");
      const db = dbFactory.getDb("experiences");

      // A Lofoten provider + experience, kommune 'Flakstad' — no street
      // address, so Step A never runs and the kommune-centroid fallback
      // (Step C/D) is the only thing that can place them. This is the exact
      // shape of the 100 %-kommune-precision experiences catalogue.
      const lofotenProvider = expStore.createProvider({
        navn: "Nusfjord Arctic Resort", fylke: "Nordland", kommune: "Flakstad",
        kommunenummer: "1859", brreg_verified: 1, brreg_active: 1, verification_status: "verified",
      });
      expStore.createExperience({
        title: "Rorbuopphold i Nusfjord", provider_id: lofotenProvider,
        provider_match_status: "matched", kommune: "Flakstad", fylke: "Nordland",
        verification_status: "verified", confidence: "high",
      });

      // A genuinely nearby control, so a passing test cannot just be "the
      // radius filter returns nothing".
      const elverumProvider = expStore.createProvider({
        navn: "Elverum Opplevelser AS", fylke: "Innlandet", kommune: "Elverum",
        kommunenummer: "3420", brreg_verified: 1, brreg_active: 1, verification_status: "verified",
      });
      expStore.createExperience({
        title: "Skogstur i Elverum", provider_id: elverumProvider,
        provider_match_status: "matched", kommune: "Elverum", fylke: "Innlandet",
        verification_status: "verified", confidence: "high",
      });

      await experiencesGeocodeTick(50);

      // ── The stored position ────────────────────────────────────────
      const lofotenRow = db
        .prepare("SELECT loc_lat, loc_lon, geo_precision FROM experiences WHERE kommune = 'Flakstad'")
        .get() as { loc_lat: number | null; loc_lon: number | null; geo_precision: string | null };

      assertTrue(lofotenRow?.loc_lat != null && lofotenRow?.loc_lon != null,
        "0a: the Flakstad experience got a kommune-centroid position");
      assertTrue((lofotenRow?.loc_lat ?? 0) > 67,
        `0a: …and it is in LOFOTEN, not at Hamar (lat ${lofotenRow?.loc_lat}; the bug stored 60.81836)`);
      assertTrue(Math.abs((lofotenRow?.loc_lat ?? 0) - 68.12146) < 0.01 &&
                 Math.abs((lofotenRow?.loc_lon ?? 0) - 13.04743) < 0.01,
        `0a: …at Flakstad kommune's official representative point (got ${lofotenRow?.loc_lat}, ${lofotenRow?.loc_lon})`);
      assertTrue(lofotenRow?.geo_precision === "kommune",
        "0a: …honestly tagged geo_precision='kommune' (never claims street precision)");

      const provRow = db
        .prepare("SELECT lat, lon, geocode_confidence FROM experience_providers WHERE navn = 'Nusfjord Arctic Resort'")
        .get() as { lat: number | null; lon: number | null; geocode_confidence: string | null };
      assertTrue((provRow?.lat ?? 0) > 67,
        `0a: the PROVIDER row is in Lofoten too (Step D, lat ${provRow?.lat})`);
      assertTrue(provRow?.geocode_confidence === "approximate",
        "0a: …tagged 'approximate', not a real address-level geocode");

      // ── The reported symptom, through the real discovery path ──────
      const nearElverum = expStore.discoverExperiences(
        { lat: ELVERUM.lat, lng: ELVERUM.lng, radius_km: 30, sort: "distance" }, 50);
      const titles = nearElverum.map((e) => e.title);

      assertTrue(!titles.includes("Rorbuopphold i Nusfjord"),
        `0a: discover_experiences at Elverum (r=30) does NOT return the Lofoten provider (got: ${titles.join(", ") || "nothing"})`);
      assertTrue(titles.includes("Skogstur i Elverum"),
        `0a: …while the genuinely nearby Elverum experience IS returned (got: ${titles.join(", ") || "nothing"})`);

      const lofotenHit = nearElverum.find((e) => e.title === "Rorbuopphold i Nusfjord");
      assertTrue(lofotenHit === undefined,
        "0a: no result claims a 26.2 km distance for a provider 788 km away");

      // A wide-enough search still finds it, at an honest distance.
      const wide = expStore.discoverExperiences(
        { lat: ELVERUM.lat, lng: ELVERUM.lng, radius_km: 900, sort: "distance" }, 50);
      const wideHit = wide.find((e) => e.title === "Rorbuopphold i Nusfjord");
      assertTrue(!!wideHit, "0a: a 900 km search DOES find the Lofoten provider");
      assertTrue(!!wideHit && (wideHit.distance_km ?? 0) > 700,
        `0a: …and reports the real ~790 km, not 26.2 km (got ${wideHit?.distance_km})`);

      // ── D2: a wrong point that is already stored ───────────────────
      const FLISA = { lat: 60.61, lon: 12.01 };
      const MIDT_TELEMARK = { lat: 59.44, lon: 9.06 };
      const addRow = (title: string, kommune: string, fylke: string, at: { lat: number; lon: number },
        precision = "kommune", providerId?: string): string => {
        const id = expStore.createExperience({
          title, provider_id: providerId, provider_match_status: providerId ? "matched" : "unmatched",
          kommune, fylke, verification_status: "verified", confidence: "high",
        });
        db.prepare("UPDATE experiences SET loc_lat = ?, loc_lon = ?, geo_precision = ? WHERE id = ?")
          .run(at.lat, at.lon, precision, id);
        return id;
      };
      const stored = (id: string) => db
        .prepare("SELECT loc_lat, loc_lon, geo_precision, kommune, fylke FROM experiences WHERE id = ?")
        .get(id) as { loc_lat: number; loc_lon: number; geo_precision: string; kommune: string; fylke: string };
      const isAt = (id: string, at: { lat: number; lon: number }) =>
        stored(id).loc_lat === at.lat && stored(id).loc_lon === at.lon;
      type Audit = { experience_id: string; kommune: string; fylke: string; old_lat: number; old_lon: number; new_lat: number; new_lon: number };
      const audit = () => db.prepare("SELECT * FROM experience_kommune_point_audit").all() as Audit[];

      assertTrue(audit().length === 0, "D2: the first tick's own kommune points are not replaced");

      const nusfjord = (db.prepare("SELECT id FROM experiences WHERE title = 'Rorbuopphold i Nusfjord'").get() as { id: string }).id;
      db.prepare("UPDATE experiences SET loc_lat = ?, loc_lon = ? WHERE id = ?").run(FLISA.lat, FLISA.lon, nusfjord);

      // Right point, wrong fylke: a sibling of the same provider stands there.
      const sommarland = expStore.createProvider({
        navn: "Bø Sommarland", fylke: "Telemark", kommune: "Midt-Telemark",
        brreg_verified: 1, brreg_active: 1, verification_status: "verified",
      });
      const wrongKommune = addRow("Badeland", "Bø", "Nordland", MIDT_TELEMARK, "kommune", sommarland);
      const sibling = addRow("Klatrepark", "Midt-Telemark", "Telemark", MIDT_TELEMARK, "kommune", sommarland);

      const atAddress = addRow("Adresserad", "Flakstad", "Nordland", FLISA, "address");
      const atSted = addRow("Stedsrad", "Flakstad", "Nordland", FLISA, "sted");
      const NEAR_FLAKSTAD = { lat: 68.2, lon: 13.5 };
      const near = addRow("Nær kommunen", "Flakstad", "Nordland", NEAR_FLAKSTAD);

      const first = await experiencesGeocodeTick(50);
      const moved = stored(nusfjord);
      assertTrue(Math.abs(moved.loc_lat - 68.1) < 0.2 && Math.abs(moved.loc_lon - 13.3) < 0.4,
        `D2-1: Nusfjord's point at Flisa is now Flakstad's (got ${moved.loc_lat}, ${moved.loc_lon})`);
      assertTrue(moved.geo_precision === "kommune" && moved.kommune === "Flakstad" && moved.fylke === "Nordland",
        "D2-1: …still geo_precision='kommune', kommune and fylke unchanged");
      const rows = audit();
      assertTrue(first.experiences_kommune_point_repaired === 1 && rows.length === 1 && first.errors === 0,
        `D2-1: one point replaced, one audit row (got ${first.experiences_kommune_point_repaired}, ${rows.length}, errors ${first.errors})`);
      assertTrue(rows[0]?.experience_id === nusfjord && rows[0].kommune === "Flakstad" && rows[0].fylke === "Nordland" &&
        rows[0].old_lat === FLISA.lat && rows[0].old_lon === FLISA.lon &&
        rows[0].new_lat === moved.loc_lat && rows[0].new_lon === moved.loc_lon,
        "D2-1: …holding the old and the new point");
      assertTrue(isAt(wrongKommune, MIDT_TELEMARK) && isAt(sibling, MIDT_TELEMARK),
        "D2-2: Bø Sommarland (wrong fylke, right point, sibling there) is not touched");
      assertTrue(isAt(atAddress, FLISA) && isAt(atSted, FLISA), "D2-3: address and sted rows are not touched");
      assertTrue(isAt(near, NEAR_FLAKSTAD), "D2-3: a point within 50 km is not touched");

      const second = await experiencesGeocodeTick(50);
      assertTrue(second.experiences_kommune_point_repaired === 0 && audit().length === 1 &&
        stored(nusfjord).loc_lat === moved.loc_lat && stored(nusfjord).loc_lon === moved.loc_lon,
        "D2-4: a second tick changes nothing and writes no audit row");

      // The audit insert fails: the point stays, and the later steps still run.
      const failing = addRow("Feiler", "Flakstad", "Nordland", FLISA);
      const street = expStore.createProvider({
        navn: "Gateadresse AS", fylke: "Innlandet", kommune: "Elverum",
        brreg_verified: 1, brreg_active: 1, verification_status: "verified",
      });
      db.prepare("UPDATE experience_providers SET lat = 60.88, lon = 11.56, geocode_confidence = 'high' WHERE id = ?").run(street);
      const upgradable = addRow("Løftes i steg E", "Elverum", "Innlandet", { lat: 60.9, lon: 11.6 }, "kommune", street);
      db.exec(`CREATE TRIGGER d2_audit_fails BEFORE INSERT ON experience_kommune_point_audit
               BEGIN SELECT RAISE(ABORT, 'audit write fails'); END`);
      const broken = await experiencesGeocodeTick(50);
      assertTrue(broken.errors === 1 && broken.experiences_kommune_point_repaired === 0 && isAt(failing, FLISA),
        `D2-5: a failed audit write leaves the point as it was (errors ${broken.errors})`);
      assertTrue(broken.experiences_upgraded_to_address === 1 && stored(upgradable).geo_precision === "address",
        "D2-5: …and the later steps still run");
      db.exec("DROP TRIGGER d2_audit_fails");
    } catch (err: any) {
      failed++;
      failures.push("experiences-geocode-kommune: unexpected error: " + String(err?.message || err));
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
  runExperiencesGeocodeKommuneTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
