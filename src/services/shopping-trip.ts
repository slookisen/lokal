/**
 * Shopping planner, slice S2: which stops, in which order.
 *
 * Pure: producers come in as points with the list items they have, and the
 * driving time between two points comes from a function. Nothing here knows
 * about the database or Mapbox.
 *
 * The rule (also on «Slik rangerer vi»):
 * - a round trip from the customer and back, at most `maxStops` stops and
 *   `maxMinutes` of driving;
 * - every stop must have at least one item that no other stop on the trip has;
 * - with one stop, the producer that lists the most items is recommended;
 * - one more stop is only recommended when the trip then covers more items and
 *   takes at most MINUTES_PER_ITEM more minutes per extra item. Of the trips
 *   that pass, the one with the most items;
 * - equal on items: less driving, then more uncertain hits, then the
 *   producers' ids. Nothing else counts. No producer can pay for or be given a
 *   better place.
 *
 * All combinations are tried, so the answer is the best one, not a guess.
 */

/** The most an extra stop may cost, in minutes of driving per extra item. */
export const MINUTES_PER_ITEM = 15;
export const TRIP_STOPS_MAX = 3;
/** More items than this does not fit the bit masks below (the callers cap at 20). */
export const TRIP_ITEMS_MAX = 30;
/** At most this many producers are combined (82 160 trips of three). See keepNodes(). */
export const TRIP_NODES_MAX = 80;

export interface TripNode {
  id: string;
  lat: number;
  lng: number;
  /** Bit i: the producer lists item i. */
  exact: number;
  /** Bit i: the producer has something close to item i. */
  uncertain: number;
}

export interface Trip {
  /** Node ids in driving order. */
  stops: string[];
  /** Round trip, by the leg times known when the trip was ranked. */
  minutes: number;
  exact: number;
  uncertain: number;
}

export type TripGoal = "recommended" | "fewest_stops" | "most_items";
export const TRIP_GOALS: readonly TripGoal[] = ["recommended", "fewest_stops", "most_items"];

/** Minutes between two nodes; null is the customer's own position. */
export type LegMinutes = (a: TripNode | null, b: TripNode | null) => number;

export function bitCount(mask: number): number {
  let n = 0;
  for (let m = mask; m; m &= m - 1) n++;
  return n;
}

interface Scored { nodes: TripNode[]; minutes: number; exact: number; uncertain: number; items: number }

function compareIds(a: readonly TripNode[], b: readonly TripNode[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i]!.id !== b[i]!.id) return a[i]!.id < b[i]!.id ? -1 : 1;
  }
  return a.length - b.length;
}

/** < 0 when `a` is better: more items, less driving, more uncertain hits, ids. For trips with the same number of stops. */
function compareTrips(a: Scored, b: Scored): number {
  return b.items - a.items || a.minutes - b.minutes || bitCount(b.uncertain) - bitCount(a.uncertain) || compareIds(a.nodes, b.nodes);
}

/**
 * The producers worth combining. With at most `max` that is all of them, and
 * the result is exact. In a dense area the ones kept are, for each item, the
 * nearest that list it, plus those that list the most items; ties by id.
 */
export function keepNodes(nodes: readonly TripNode[], itemCount: number, leg: LegMinutes, max = TRIP_NODES_MAX): TripNode[] {
  const useful = nodes.filter((n) => n.exact !== 0).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (useful.length <= max) return useful;
  const home = new Map(useful.map((n) => [n.id, leg(null, n)]));
  const byHome = (a: TripNode, b: TripNode): number => home.get(a.id)! - home.get(b.id)! || (a.id < b.id ? -1 : 1);
  const keep = new Set<string>();
  const byItems = [...useful].sort((a, b) => bitCount(b.exact) - bitCount(a.exact) || byHome(a, b));
  for (const n of byItems.slice(0, Math.floor(max / 2))) keep.add(n.id);
  const near = [...useful].sort(byHome);
  for (let round = 0; keep.size < max && round < useful.length; round++) {
    for (let i = 0; i < itemCount && keep.size < max; i++) {
      const next = near.filter((n) => n.exact & (1 << i))[round];
      if (next) keep.add(next.id);
    }
  }
  return useful.filter((n) => keep.has(n.id));
}

export interface BestTrips extends Record<TripGoal, Trip | null> {
  /** The shorter trips the recommended one was measured against. */
  steps: Trip[];
}

/** The best trip for each goal, or null when no trip is within the limits. */
export function bestTrips(
  nodes: readonly TripNode[],
  leg: LegMinutes,
  limits: { maxMinutes: number; maxStops: number },
): BestTrips {
  const n = nodes.length;
  const home = nodes.map((a) => leg(null, a));
  const between: number[][] = nodes.map((a, i) => nodes.map((b, j) => (i < j ? leg(a, b) : 0)));
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) between[i]![j] = between[j]![i]!;

  // Per number of stops: the trip with the most items, and the best that passes the extra-stop rule.
  let current: Scored | null = null;
  let most: Scored | null = null;
  let first: Scored | null = null;
  const steps: Scored[] = [];
  let size: Scored | null = null;
  let passing: Scored | null = null;
  const offer = (order: number[], minutes: number, exact: number, uncertain: number): void => {
    if (minutes > limits.maxMinutes) return;
    const items = bitCount(exact);
    if (size && passing && items < size.items && items < passing.items) return;
    const s: Scored = { nodes: order.map((i) => nodes[i]!), minutes, exact, uncertain: uncertain & ~exact, items };
    if (!size || compareTrips(s, size) < 0) size = s;
    const extra = current ? items - current.items : 0;
    if (current && (extra < 1 || minutes - current.minutes > MINUTES_PER_ITEM * extra)) return;
    if (!passing || compareTrips(s, passing) < 0) passing = s;
  };
  const close = (): void => {
    // Typed again: the assignments happen inside offer().
    const bySize = size as Scored | null;
    const next = passing as Scored | null;
    if (bySize) {
      first ??= bySize;
      if (!most || bySize.items > most.items) most = bySize;
    }
    if (next) {
      if (current) steps.push(current);
      current = next;
    }
    size = null;
    passing = null;
  };

  for (let i = 0; i < n; i++) {
    const a = nodes[i]!;
    // Uncertain hits alone are no reason to drive anywhere.
    if (a.exact) offer([i], home[i]! * 2, a.exact, a.uncertain);
  }
  close();
  if (limits.maxStops >= 2) {
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const a = nodes[i]!;
      const b = nodes[j]!;
      const ab = a.exact | b.exact;
      if (ab !== a.exact && ab !== b.exact) offer([i, j], home[i]! + between[i]![j]! + home[j]!, ab, a.uncertain | b.uncertain);
    }
    close();
  }
  if (limits.maxStops >= 3) {
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const a = nodes[i]!;
      const b = nodes[j]!;
      const ab = a.exact | b.exact;
      if (ab === a.exact || ab === b.exact) continue;
      for (let k = j + 1; k < n; k++) {
        const c = nodes[k]!;
        // Each stop must have an item the two others do not.
        if (!(c.exact & ~ab) || !(a.exact & ~(b.exact | c.exact)) || !(b.exact & ~(a.exact | c.exact))) continue;
        const middleB = home[i]! + between[i]![j]! + between[j]![k]! + home[k]!;
        const middleC = home[i]! + between[i]![k]! + between[k]![j]! + home[j]!;
        const middleA = home[j]! + between[j]![i]! + between[i]![k]! + home[k]!;
        const min = Math.min(middleB, middleC, middleA);
        const order = min === middleB ? [i, j, k] : min === middleC ? [i, k, j] : [j, i, k];
        offer(order, min, ab | c.exact, a.uncertain | b.uncertain | c.uncertain);
      }
    }
    close();
  }
  const out = (s: Scored | null): Trip | null =>
    s && { stops: s.nodes.map((x) => x.id), minutes: s.minutes, exact: s.exact, uncertain: s.uncertain };
  return { recommended: out(current), fewest_stops: out(first), most_items: out(most), steps: steps.map((s) => out(s)!) };
}

/**
 * The driving time of a trip leg by leg, home and back. "no_road": the network
 * answered that there is no road. null: it did not answer.
 */
export type DriveTrip = (stops: readonly TripNode[]) => Promise<number[] | "no_road" | null>;

export interface PlannedTrip extends Trip {
  /** True: every leg's time comes from the road network. False: `minutes` is only our own estimate. */
  driven: boolean;
}

/**
 * bestTrips() with real driving times. The estimate ranks first; the best trips
 * are driven, what the road network says replaces the estimate leg by leg, and
 * the ranking runs again, until every trip chosen has been driven. A producer
 * across a fjord that looks near falls out this way.
 *
 * At most `maxRoutes` trips are driven per call. When that is used up, or the
 * network does not answer, a goal gets its best driven trip if there is one,
 * else the estimate with `driven: false`. Once the network has
 * said that some place here has no road, only driven trips are given.
 */
export async function planTrips(
  nodes: readonly TripNode[],
  estimate: LegMinutes,
  drive: DriveTrip | null,
  limits: { maxMinutes: number; maxStops: number },
  maxRoutes = 8,
): Promise<{ trips: Record<TripGoal, PlannedTrip | null>; routes: number }> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const known = new Map<string, number>();
  const legKey = (a: TripNode | null, b: TripNode | null): string => {
    const x = a?.id ?? "";
    const y = b?.id ?? "";
    return x < y ? `${x}\n${y}` : `${y}\n${x}`;
  };
  const leg: LegMinutes = (a, b) => known.get(legKey(a, b)) ?? estimate(a, b);
  const legsOf = (stops: readonly string[]): Array<[TripNode | null, TripNode | null]> => {
    const points = [null, ...stops.map((id) => byId.get(id)!), null];
    return points.slice(1).map((p, i) => [points[i]!, p]);
  };
  const isDriven = (t: Trip): boolean => legsOf(t.stops).every(([a, b]) => known.has(legKey(a, b)));

  let routes = 0;
  let answers = true;
  // Trips without a road: which stop is the reason is asked one stop at a time.
  const noRoad = new Set<string>();
  let current = bestTrips(nodes, leg, limits);
  while (drive && answers && routes < maxRoutes) {
    const wanted = new Map<string, Trip>();
    // Also the shorter trips an extra stop was measured against, or that comparison would rest on a guess.
    for (const t of [...TRIP_GOALS.map((goal) => current[goal]), ...current.steps]) {
      if (!t || isDriven(t)) continue;
      if (!noRoad.has(t.stops.join("\n"))) { wanted.set(t.stops.join("\n"), t); continue; }
      const unasked = t.stops.filter((id) => !known.has(legKey(null, byId.get(id)!)));
      for (const id of unasked) wanted.set(id, { stops: [id], minutes: 0, exact: 0, uncertain: 0 });
      // Every stop can be reached from home, so it is a leg between two of them.
      if (unasked.length === 0) for (const [a, b] of legsOf(t.stops)) if (!known.has(legKey(a, b))) known.set(legKey(a, b), Number.POSITIVE_INFINITY);
    }
    if (wanted.size === 0) {
      const next = bestTrips(nodes, leg, limits);
      if (JSON.stringify(next) === JSON.stringify(current)) break;
      current = next;
      continue;
    }
    const batch = [...wanted.values()].slice(0, maxRoutes - routes);
    routes += batch.length;
    const results = await Promise.all(batch.map(async (t) => {
      try { return await drive(t.stops.map((id) => byId.get(id)!)); } catch { return null; }
    }));
    results.forEach((minutes, i) => {
      const legs = legsOf(batch[i]!.stops);
      if (minutes === "no_road") {
        noRoad.add(batch[i]!.stops.join("\n"));
        if (legs.length === 2) known.set(legKey(...legs[0]!), Number.POSITIVE_INFINITY);
        return;
      }
      if (!minutes || minutes.length !== legs.length || !minutes.every((m) => Number.isFinite(m) && m >= 0)) { answers = false; return; }
      // Two directions of one road differ a little; the first answer stands, so the ranking cannot swing.
      legs.forEach(([a, b], l) => { if (!known.has(legKey(a, b))) known.set(legKey(a, b), minutes[l]!); });
    });
    current = bestTrips(nodes, leg, limits);
  }

  const trips = { recommended: null, fewest_stops: null, most_items: null } as Record<TripGoal, PlannedTrip | null>;
  let driven: BestTrips | null = null;
  for (const goal of TRIP_GOALS) {
    const t = current[goal];
    if (!t) continue;
    if (isDriven(t)) { trips[goal] = { ...t, driven: true }; continue; }
    if (known.size > 0) {
      // Only trips whose every leg is known.
      driven ??= bestTrips(nodes, (a, b) => known.get(legKey(a, b)) ?? Number.POSITIVE_INFINITY, limits);
      if (driven[goal]) { trips[goal] = { ...driven[goal]!, driven: true }; continue; }
    }
    if (noRoad.size === 0) trips[goal] = { ...t, driven: false };
  }
  return { trips, routes };
}
