/**
 * marketplace-tags-within-distance.test.ts — dev-request
 * 2026-12-17-rfb-sok-stikkord-proves-innenfor-avstanden.
 *
 * discover() (src/services/marketplace-registry.ts) preselects producers in
 * a square around the place (step 2, SQL bounding box), and tries the soft
 * tag filter (step 4) only after the exact distance (step 6). Before this
 * change the tag was tried among the square's rows: a tagged producer in a
 * corner of the square (inside it, outside the radius) kept the tag, the
 * exact distance then removed it, and «gård med fersk biff» near Oslo came
 * back empty without `tagsRelaxed`.
 *
 * Own in-memory DB via __setDbForTesting, producers made with register()
 * as in slik-rangerer-vi.test.ts. No network.
 *
 * Exported runTagsWithinDistanceTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/services/marketplace-tags-within-distance.test.ts
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runTagsWithinDistanceTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string): void => {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const same = (actual: unknown, expected: unknown, label: string): void =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);

  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  __setDbForTesting(db as any);
  __initSchemaForTesting(db as any);
  const prevLog = console.log;
  if (!log) console.log = () => { /* silence registry chatter */ };

  try {
    try { (require("../config/vertical-config") as any).loadConfigsAtBoot(); } catch { /* loaded already */ }
    const { marketplaceRegistry } = require("./marketplace-registry") as typeof import("./marketplace-registry");
    const { haversineDistanceKm: haversine } = require("./geo-distance") as typeof import("./geo-distance");
    const oslo = { lat: 59.9139, lng: 10.7522 };
    // km north/east of Oslo with the 111 km/degree the step-2 box uses.
    const at = (north: number, east: number) => ({
      lat: oslo.lat + north / 111.0,
      lng: oslo.lng + east / (111.0 * Math.cos((oslo.lat * Math.PI) / 180)),
    });
    const mk = (name: string, pos: { lat: number; lng: number }, tags: string[] = []): void => {
      const slug = name.replace(/[^a-zA-Z]/g, "").toLowerCase();
      const a = (marketplaceRegistry as any).register({
        name, description: "Kjøtt fra egne dyr, solgt direkte.", provider: name, contactEmail: `${slug}@example.invalid`,
        url: `https://${slug}.example.invalid`, role: "producer",
        location: { ...pos, city: "Oslo" }, categories: ["meat"], tags, skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      db.prepare("UPDATE agents SET trust_score = 0.3 WHERE id = ?").run(a.id);
    };
    // Three untagged meat producers within 20 km of Oslo.
    mk("Nordre Kjøttlag", at(5, 0));
    mk("Østre Slakteri", at(0, 8));
    mk("Søndre Kjøttbu", at(-12, 3));
    // One marked «fresh», 18.9 km north and 18.9 km east: inside the 20 km square, outside the 20 km circle.
    const corner = at(18.9, 18.9);
    mk("Hjørnet Kjøtt", corner, ["fresh"]);
    const cornerKm = haversine(oslo.lat, oslo.lng, corner.lat, corner.lng);
    ok(cornerKm > 26 && cornerKm < 27.5, `fixture: the marked producer is ${cornerKm.toFixed(1)} km from Oslo (about 26.7)`);
    (marketplaceRegistry as any).invalidateCache?.();

    const parsed = (marketplaceRegistry as any).parseNaturalQuery("gård med fersk biff");
    same(parsed.tags, ["fresh"], "fixture: «gård med fersk biff» carries the keyword «fresh»");
    const run = (extra: Record<string, unknown>): { names: string[]; meta: any } => {
      const meta: any = {};
      const names = marketplaceRegistry.discover({ ...parsed, ...extra, limit: 50, offset: 0 } as any, meta, { trackDiscovery: false })
        .map((r: any) => r.agent.name as string).sort();
      return { names, meta };
    };
    const untagged = ["Nordre Kjøttlag", "Søndre Kjøttbu", "Østre Slakteri"].sort();

    // AK1: within 20 km nobody is marked: the keyword is disregarded, and that is reported.
    const r20 = run({ location: oslo, maxDistanceKm: 20 });
    same(r20.names, untagged, "AK1: «gård med fersk biff», Oslo 20 km: the three unmarked producers inside the radius");
    ok(r20.meta.tagsRelaxed === true, `AK1: and tagsRelaxed is set (got ${JSON.stringify(r20.meta.tagsRelaxed)})`);

    // AK2: within 30 km the marked one is inside the radius, and only it is shown.
    const r30 = run({ location: oslo, maxDistanceKm: 30 });
    same(r30.names, ["Hjørnet Kjøtt"], "AK2: «gård med fersk biff», Oslo 30 km: only the marked producer");
    ok(!r30.meta.tagsRelaxed, "AK2: and tagsRelaxed is not set");

    // AK3: no place: the marked one.
    const rNone = run({});
    same(rNone.names, ["Hjørnet Kjøtt"], "AK3: «gård med fersk biff» without a place: the marked producer");
    ok(!rNone.meta.tagsRelaxed, "AK3: and tagsRelaxed is not set");

    // AK4: the lokal#823 guard — an empty list that the category (or the distance) made is not blamed on the keyword.
    const rFish = run({ categories: ["fish"], location: oslo, maxDistanceKm: 20 });
    same(rFish.names, [], "AK4: a category nobody near Oslo has gives nothing");
    ok(!rFish.meta.tagsRelaxed, "AK4: and tagsRelaxed is not set when the category emptied the list");
    const rFar = run({ location: { lat: 69.65, lng: 18.96 }, maxDistanceKm: 20 });
    same(rFar.names, [], "AK4: near Tromsø, where nobody is within the distance, nothing");
    ok(!rFar.meta.tagsRelaxed, "AK4: and tagsRelaxed is not set when the distance emptied the list");
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error: ${String(err?.stack || err)}`);
  } finally {
    console.log = prevLog;
    if (prevDb) __setDbForTesting(prevDb as any);
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runTagsWithinDistanceTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    if (s.failed > 0) process.exit(1);
  });
}
