/**
 * shopping-trip.test.ts — shopping planner, slice S2: the choice of stops.
 *
 * 1 000 random baskets against a brute force written separately (every ordered
 * combination, the written rule applied as it reads), plus the fjord, ferry
 * and outage cases and a time limit for a dense area.
 *
 * Standalone: npx tsx src/services/shopping-trip.test.ts
 */
import {
  bestTrips, bitCount, keepNodes, planTrips, MINUTES_PER_ITEM, TRIP_GOALS, TRIP_NODES_MAX,
  type LegMinutes, type Trip, type TripGoal, type TripNode,
} from "./shopping-trip";

export interface TestSummary { passed: number; failed: number; failures: string[] }

/** Small seeded generator, so a failure can be repeated. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const HOME = { lat: 0, lng: 0 };
const plane: LegMinutes = (a, b) => Math.hypot((a ?? HOME).lat - (b ?? HOME).lat, (a ?? HOME).lng - (b ?? HOME).lng);

interface Found { items: number; stops: number; minutes: number }

/** The rule read straight from the module comment, over every ordered combination. */
function bruteForce(nodes: TripNode[], leg: LegMinutes, limits: { maxMinutes: number; maxStops: number }): Record<TripGoal, Found | null> {
  const all: Found[] = [];
  const visit = (chosen: TripNode[]): void => {
    if (chosen.length > 0) {
      const needed = chosen.every((c) => (c.exact & ~chosen.filter((o) => o !== c).reduce((m, o) => m | o.exact, 0)) !== 0);
      let minutes = 0;
      [null, ...chosen].forEach((p, i, stops) => { minutes += leg(p, stops[i + 1] ?? null); });
      if (needed && minutes <= limits.maxMinutes) all.push({ items: bitCount(chosen.reduce((m, o) => m | o.exact, 0)), stops: chosen.length, minutes });
    }
    if (chosen.length < limits.maxStops) for (const n of nodes) if (!chosen.includes(n)) visit([...chosen, n]);
  };
  visit([]);
  const top = (list: Found[]): Found | null => [...list].sort((a, b) => b.items - a.items || a.minutes - b.minutes)[0] ?? null;
  // One producer: the most items. Then a stop more, only when it is worth it.
  let recommended = top(all.filter((x) => x.stops === 1));
  for (const stops of [2, 3]) {
    const base = recommended;
    recommended = top(all.filter((x) => x.stops === stops && base && x.items > base.items && (x.minutes - base.minutes) / (x.items - base.items) <= MINUTES_PER_ITEM)) ?? recommended;
  }
  const mostItems = Math.max(0, ...all.map((x) => x.items));
  const fewest = Math.min(...all.filter((x) => x.items === mostItems).map((x) => x.stops));
  return { recommended, fewest_stops: top(all.filter((x) => x.stops === 1)), most_items: top(all.filter((x) => x.items === mostItems && x.stops === fewest)) };
}

export async function runShoppingTripTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0, failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (cond) { passed++; if (opts.log) console.log(`  ✓ ${label}`); } else { failed++; failures.push(`✗ ${label}`); if (opts.log) console.log(`  ✗ ${label}`); } };
  const node = (id: string, lat: number, lng: number, exact: number, uncertain = 0): TripNode => ({ id, lat, lng, exact, uncertain });

  // ── 1 000 random baskets ──
  const r = random(20261231);
  let same = 0, overLimit = 0, stable = 0, withTrip = 0;
  const wrong: string[] = [];
  for (let run = 0; run < 1000; run++) {
    const items = 1 + Math.floor(r() * 10);
    const nodes: TripNode[] = Array.from({ length: 1 + Math.floor(r() * 12) }, (_, i) => {
      const bits = (p: number): number => Array.from({ length: items }, (_x, b) => (r() < p ? 1 << b : 0)).reduce((a, b) => a | b, 0);
      return node(`p${String(i).padStart(2, "0")}`, r() * 40 - 20, r() * 40 - 20, bits(0.3), bits(0.1));
    });
    const limits = { maxMinutes: 20 + r() * 80, maxStops: 1 + Math.floor(r() * 3) };
    const got = bestTrips(nodes, plane, limits);
    const again = bestTrips([...nodes].reverse(), plane, limits);
    let allSame = true;
    const wantAll = bruteForce(nodes, plane, limits);
    for (const goal of TRIP_GOALS) {
      const want = wantAll[goal];
      const t = got[goal];
      if (t && (t.minutes > limits.maxMinutes || t.stops.length > limits.maxStops)) overLimit++;
      const equal = want === null ? t === null : t !== null && bitCount(t.exact) === want.items && t.stops.length === want.stops && Math.abs(t.minutes - want.minutes) < 1e-6;
      if (!equal) { allSame = false; if (wrong.length < 3) wrong.push(`run ${run} ${goal}: want ${JSON.stringify(want)}, got ${JSON.stringify(t)}`); }
    }
    if (got.recommended) withTrip++;
    if (allSame) same++;
    const set = (t: Trip | null): string => (t ? [...t.stops].sort().join(",") : "-");
    if (TRIP_GOALS.every((g) => set(got[g]) === set(again[g]))) stable++;
  }
  ok(same === 1000, `1 000 random baskets: same best trips as brute force (${same}/1000) ${wrong.join(" | ")}`);
  ok(overLimit === 0, `never over the driving or stop limit (${overLimit})`);
  ok(stable === 1000, `the producers' order in the list changes nothing (${stable}/1000)`);
  ok(withTrip > 500, `the baskets are not trivially empty (${withTrip} with a trip)`);

  // ── The written rule ──
  const limits = { maxMinutes: 200, maxStops: 3 };
  const near = node("a", 5, 0, 0b0011);
  ok(bestTrips([near, node("b", 5, 14, 0b0100)], plane, limits).recommended!.stops.length === 1, "an extra stop that costs more than 15 minutes per item is not recommended");
  ok(bestTrips([near, node("b", 5, 4, 0b0100)], plane, limits).recommended!.stops.length === 2, "an extra stop that costs less is");
  ok(bestTrips([near, node("b", 5, 14, 0b0100)], plane, limits).most_items!.stops.length === 2, "«most items» still shows it");
  ok(bestTrips([near, node("b", 5, 0.1, 0b0001)], plane, limits).most_items!.stops.join() === "a", "a stop without a new item is never added");
  ok(bestTrips([node("a", 1, 0, 0, 0b1)], plane, limits).recommended === null, "an uncertain hit alone is no trip");

  // ── A dense area ──
  const dense = Array.from({ length: 400 }, (_, i) => node(`d${i}`, r() * 40 - 20, r() * 40 - 20, Math.floor(r() * 1024) & Math.floor(r() * 1024) & Math.floor(r() * 1024)));
  const t0 = performance.now();
  const kept = keepNodes(dense, 10, plane);
  const keptBest = bestTrips(kept, plane, { maxMinutes: 60, maxStops: 3 });
  const ms = performance.now() - t0;
  const full = bestTrips(dense, plane, { maxMinutes: 60, maxStops: 3 });
  ok(kept.length <= TRIP_NODES_MAX, `at most ${TRIP_NODES_MAX} producers are combined (${kept.length})`);
  ok(ms < 400, `400 producers are planned in under 400 ms (${ms.toFixed(0)} ms)`);
  const lost = TRIP_GOALS.map((g) => bitCount(full[g]!.exact) - bitCount(keptBest[g]!.exact));
  ok(lost.every((n) => n === 0), `the cut to ${TRIP_NODES_MAX} producers loses no item (${lost.join(", ")})`);

  // ── Real driving times ──
  const fjord = node("fjord", 2, 0, 0b11);
  const road = node("road", 0, 8, 0b11);
  const roads = (slow: Record<string, number>) => async (stops: readonly TripNode[]): Promise<number[]> =>
    [null, ...stops].map((p, i, all) => { const q = all[i + 1] ?? null; return slow[p?.id ?? ""] ?? slow[q?.id ?? ""] ?? plane(p, q); });
  const across = await planTrips([fjord, road], plane, roads({ fjord: 72 }), { maxMinutes: 60, maxStops: 3 });
  ok(across.trips.recommended!.stops.join() === "road" && across.trips.recommended!.driven, "a farm across the fjord falls out when the ferry takes 72 minutes");
  const none = await planTrips([fjord], plane, roads({ fjord: 72 }), { maxMinutes: 60, maxStops: 3 });
  ok(none.trips.recommended === null, "no trip at all is better than one over the limit");
  const down = await planTrips([fjord, road], plane, async () => { throw new Error("down"); }, { maxMinutes: 60, maxStops: 3 });
  ok(down.trips.recommended!.driven === false && down.routes <= 3, "a routing outage gives the estimate, marked as not driven, and does not keep asking");
  const off = await planTrips([road], plane, null, { maxMinutes: 60, maxStops: 3 });
  ok(off.trips.recommended!.driven === false && off.routes === 0, "without a routing service nothing is asked");
  // An island without a road: near in a straight line, and the network says there is no way there.
  const isle = node("isle", 1, 1, 0b111);
  const mainA = node("mainA", 4, 0, 0b01);
  const mainB = node("mainB", 5, 0, 0b10);
  const noRoadTo = (ids: string[]) => async (stops: readonly TripNode[]): Promise<number[] | "no_road"> =>
    stops.some((s) => ids.includes(s.id)) ? "no_road" : roads({})(stops);
  const alone = await planTrips([isle], plane, noRoadTo(["isle"]), { maxMinutes: 60, maxStops: 3 });
  ok(TRIP_GOALS.every((g) => alone.trips[g] === null), "an island without a road is never in a trip, also not as «time unknown»");
  const shore = await planTrips([isle, mainA, mainB], plane, noRoadTo(["isle"]), { maxMinutes: 60, maxStops: 3 });
  ok(shore.trips.recommended!.stops.join() === "mainA,mainB" && shore.trips.recommended!.driven, "the producers on the mainland are planned instead");
  const isleC = node("isleC", 2, 1, 0b100);
  const mixed = await planTrips([isleC, mainA, mainB], plane, noRoadTo(["isleC"]), { maxMinutes: 60, maxStops: 3 });
  ok(TRIP_GOALS.every((g) => mixed.trips[g]!.driven && !mixed.trips[g]!.stops.includes("isleC")) && bitCount(mixed.trips.recommended!.exact) === 2 && mixed.routes <= 8, `one island stop does not take the whole trip with it (${mixed.routes} routes)`);
  const rnd = random(20261231);
  let leaked = 0;
  let unplanned = 0;
  for (let a = 0; a < 300; a++) {
    const area = Array.from({ length: 12 }, (_, i) => node(`x${i}`, Math.round(rnd() * 24) - 12, Math.round(rnd() * 24) - 12, 1 + Math.floor(rnd() * 31)));
    const isles = area.filter(() => rnd() < 0.3).map((n) => n.id);
    const r = await planTrips(area, plane, noRoadTo(isles), { maxMinutes: 60, maxStops: 3 });
    for (const g of TRIP_GOALS) if (r.trips[g]?.stops.some((id) => isles.includes(id))) leaked++;
    if (isles.length < area.length && !r.trips.recommended) unplanned++;
  }
  ok(leaked === 0, `300 areas with islands: no island in any trip (${leaked})`);
  ok(unplanned <= 6, `and nearly every area still gets a plan (${unplanned} without)`);

  let calls = 0;
  const many = Array.from({ length: 40 }, (_, i) => node(`m${String(i).padStart(2, "0")}`, 1 + i / 100, 0, 0b11));
  const capped = await planTrips(many, plane, async (s) => { calls++; return s.length === 1 ? [90, 90] : [90, 90, 90]; }, { maxMinutes: 60, maxStops: 3 });
  ok(calls <= 8 && capped.routes === calls, `at most 8 routes per answer (${calls})`);
  let over = 0, undriven = 0;
  for (let run = 0; run < 300; run++) {
    const nodes = Array.from({ length: 8 }, (_, i) => node(`q${i}`, r() * 30 - 15, r() * 30 - 15, 1 + Math.floor(r() * 63)));
    const factor = new Map(nodes.map((n) => [n.id, 0.7 + r() * 3]));
    const real: LegMinutes = (a, b) => plane(a, b) * Math.max(factor.get(a?.id ?? "") ?? 0, factor.get(b?.id ?? "") ?? 0);
    const p = await planTrips(nodes, plane, async (s) => [null, ...s].map((x, i, all) => real(x, all[i + 1] ?? null)), { maxMinutes: 45, maxStops: 3 });
    for (const g of TRIP_GOALS) {
      const t = p.trips[g];
      if (!t) continue;
      if (!t.driven) { undriven++; continue; }
      const pts = [null, ...t.stops.map((id) => nodes.find((n) => n.id === id)!)];
      if (pts.reduce((m, x, i) => m + real(x, pts[i + 1] ?? null), 0) > 45 + 1e-6) over++;
    }
  }
  ok(over === 0, `300 areas with roads up to 3.7 times the estimate: no driven trip over the limit (${over})`);
  ok(undriven <= 90, `few of the 900 trips lack a driven time within 8 routes (${undriven})`);
  return { passed, failed, failures };
}

if (require.main === module) {
  runShoppingTripTests({ log: true }).then((s) => { console.log(`\n  shopping-trip: ${s.passed} passed, ${s.failed} failed`); process.exit(s.failed ? 1 : 0); });
}
