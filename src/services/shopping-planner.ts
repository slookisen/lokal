/**
 * Shopping planner, slice S2: a whole shopping list to the best round trip of
 * local producers. One implementation for POST
 * /api/marketplace/catalog/shopping-plan, the lokal_plan_shopping MCP tool and
 * the /handleliste page.
 *
 *   list line → food (utils/shopping-item-match.ts)
 *             → producers that list it nearby (catalog-offers.ts)
 *             → best stops and order (shopping-trip.ts)
 *             → real driving time (route-corridor-service.ts providers)
 *
 * What an answer may say:
 * - a producer «lists» an item. It is never said to be in stock unless the
 *   producer has confirmed the row (`confirmed`);
 * - an uncertain hit is under `ask`, never counted as covered;
 * - no plan is called cheapest and no plan has a sum: most rows have no price,
 *   and a price is per unit («kr/kg»), not for the amount in the list;
 * - driving time only from the road network. Without it `drive_minutes` is null
 *   and `drive_note` says so. When a stop is placed at a town and not at an
 *   address, the time is rounded to 5 minutes and marked approximate,
 *   and left out when the stops are in the start's own area;
 * - a price the producer has chosen to hide only on a row the customer can order
 *   here, where it must be seen before ordering;
 * - no e-mail addresses (the profile and lokal_info have them, with their own
 *   guard), and nothing is ordered here.
 *
 * Nothing is stored or logged: not the list, not the place, not the route
 * (Mapbox Product Terms 2.10.1 forbid storing the last).
 *
 * Flag: SHOPPING_PLANNER_ENABLED=1. Off by default.
 */

import { getDb } from "../database/init";
import { SHOPPING_LINE_MAX_LENGTH, type ShoppingItem } from "../utils/shopping-item-match";
import { readShoppingLine } from "../utils/shopping-list-lines";
import {
  itemCandidatesNear, offerProducerOf, orderDetailsOf, resolvePosition, LOCATION_NOT_FOUND_NOTE,
  type ItemCandidate, type OffersGeocodeFn, type OrderDetails,
} from "./catalog-offers";
import type { OwnerVisibilityAudience } from "./agent-visibility";
import { hidesPrices, productWithoutPrice, publicFieldChoicesForMany } from "../owner-features/enforce";
import { haversineDistanceKm } from "./geo-distance";
import { isExactPrecision } from "./geo-precision";
import { NoRouteError, resolveRouteProvider, type RouteProvider } from "./route-corridor-service";
import {
  bestTrips, bitCount, keepNodes, planTrips, TRIP_GOALS, TRIP_STOPS_MAX,
  type DriveTrip, type LegMinutes, type PlannedTrip, type TripGoal, type TripNode,
} from "./shopping-trip";

export const PLAN_ITEMS_MAX = 20;
export const PLAN_MINUTES_DEFAULT = 60;
/** Used when the customer set no limit and an hour reaches less than half of what the area has. */
export const PLAN_MINUTES_SPARSE = 90;
export const PLAN_MINUTES_MIN = 10;
export const PLAN_MINUTES_MAX = 240;
/** Driving routes asked for per answer, at most (shopping-trip.ts planTrips). */
export const PLAN_ROUTES_MAX = 8;
/** The planner's share of the monthly routing allowance; the rest is left for /reise. */
export const PLAN_BUDGET_SHARE = 0.7;
/** How far ahead of the calendar that share may be used: one busy day, or one client, cannot use up the month. */
const PLAN_BUDGET_DAYS_AHEAD = 3;
const ROUTE_TIMEOUT_MS = 2500;
/** For all the routes of one answer together. Past it, the answer is made with what is known. */
const ROUTES_TOTAL_MS = 3000;
const ASK_PER_ITEM = 2;
const DROPPED_NAMED_MAX = 30;

export function shoppingPlannerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SHOPPING_PLANNER_ENABLED === "1";
}

export interface PlanItemInput { name: string; quantity?: string | null }

export interface PlanShoppingParams {
  items: readonly PlanItemInput[];
  near?: string | null;
  lat?: number | null;
  lng?: number | null;
  maxMinutes?: number | null;
  maxStops?: number | null;
  /** "delivery": only producers whose own text mentions delivery or shipping; no driving. */
  fulfilment?: "pickup" | "delivery" | null;
  audience?: OwnerVisibilityAudience;
}

/** With `can_order`, the fields a buyer must see before ordering follow (food information, stock, binding order). */
export interface PlanLine extends OrderDetails {
  item: string;
  quantity?: string;
  product: string;
  /** For one `unit`, not for the amount in the list. Absent also when the producer hides its prices. */
  price_nok?: number;
  unit?: string;
  /** The producer has confirmed the row itself. Absent: listed, not confirmed. */
  confirmed?: true;
  /** This row can be ordered here (lokal_cart_add_item). Absent: contact the producer. */
  can_order?: true;
  /** With can_order: what lokal_cart_add_item takes. */
  product_id?: string;
}

export interface PlanStop {
  producer_id: string;
  name: string;
  place: string | null;
  items: PlanLine[];
  /** Uncertain hits at this stop: ask before relying on them. */
  ask?: PlanLine[];
  /** True: at least one of the items can be ordered here. False: contact the producer. */
  can_order: boolean;
  phone?: string;
  delivery_text?: string;
  profile_url: string;
}

export interface ShoppingPlan {
  /** What this plan is best at; the first plan is always the recommended one. */
  best_for: TripGoal[];
  items_covered: number;
  stops: PlanStop[];
  /** Round trip from the customer and back. Null: not known (see drive_note). */
  drive_minutes: number | null;
  drive_approximate?: true;
  /** The stops are in the start's own area, and one is only known by its town: a time would be the distance between two town centres. */
  same_area?: true;
  drive_note?: string;
  missing: string[];
}

export interface NotCovered {
  item: string;
  /**
   * not_listed: no producer in the area lists it. ask_producer: only uncertain
   * hits. outside_plan: listed in the area, but it did not fit the driving time,
   * the number of stops, or was not worth the extra stop. `producers` says where.
   */
  reason: "not_listed" | "ask_producer" | "outside_plan";
  producers?: Array<{ producer_id: string; name: string; place: string | null; product: string; profile_url: string }>;
}

export interface ShoppingPlanResult {
  status: "ok" | "no_plan" | "needs_items" | "needs_place" | "place_not_found";
  items_total: number;
  limits?: { max_minutes: number; max_stops: number; extended?: true };
  plans: ShoppingPlan[];
  /** What the recommended plan does not cover. */
  not_covered: NotCovered[];
  /** Items not looked up, because the list was longer than PLAN_ITEMS_MAX. Ask again with these. */
  items_dropped?: string[];
  note?: string;
}

export interface PlanShoppingDeps {
  db?: any;
  geocode?: OffersGeocodeFn;
  now?: Date;
  /** Injectable for tests. null: no routing service. */
  route?: RouteProvider | null;
  /** Injectable for tests. Default ROUTES_TOTAL_MS. */
  routesTotalMs?: number;
}

/** A shorter round trip than this to a stop known only by its town says nothing about the drive. */
const SAME_AREA_MINUTES = 10;

const NOTES = {
  needs_items: "Handlelisten er tom. / The shopping list is empty.",
  needs_place: "Spør kunden hvor de er (sted eller adresse). Ikke gjett. / Ask the customer where they are (place or address). Do not guess.",
  no_plan: "Ingen produsent innen rekkevidde fører varene. Prøv lengre kjøretid. / No producer in reach lists the items. Try a longer driving time.",
  no_delivery: "Ingen produsent som nevner levering eller frakt, har varene oppført. Henting kan gi flere treff. / No producer that mentions delivery or shipping lists the items. Pickup may find more.",
  listed: "Varene er oppført hos produsenten, ikke bekreftet på lager. Ring før dere kjører. / The items are listed by the producer, not confirmed in stock. Call before driving.",
  delivery: "Produsentene nevner levering eller frakt selv. Avtal vilkår og pris med dem. / The producers mention delivery or shipping themselves. Agree terms and price with them.",
  no_drive: "Kjøretiden er ikke kjent akkurat nå, så turen kan bli lengre enn grensen. / The driving time is not known right now, so the trip can be longer than the limit.",
  same_area: "Kjøretiden er ikke beregnet: stoppene ligger i samme område som startstedet, og minst ett er bare kjent på stedsnivå. / No driving time: the stops are in the same area as the start, and at least one is only known by its town.",
  approximate: "Omtrentlig: minst ett stopp er bare kjent på stedsnivå. / Approximate: at least one stop is only known by its town.",
} as const;

const DELIVERY = /lever(?:er|ing|es)|frakt|send(?:er|es|ing)|post(?:en|ordre|pakke)|hjemkjør|nettbutikk|bring\b|shipping|deliver/iu;

/** A clamped whole number, or `fallback` when `raw` is not a number. */
function whole(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number.NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

/**
 * Our own guess at driving minutes, used to rank before the road network is
 * asked. Never shown. On the fast side on purpose: a trip that turns out to be
 * slower is dropped when the real time arrives, but one that is guessed too
 * slow is never asked about.
 */
export function estimateMinutes(km: number): number {
  const road = km * 1.25;
  return (road / Math.min(80, 35 + road)) * 60;
}

interface Line { read: ShoppingItem; label: string; quantity: string | null }

/** The list as read: empty lines out, the same food once, at most PLAN_ITEMS_MAX. */
function readLines(items: readonly PlanItemInput[]): { lines: Line[]; dropped: string[] } {
  const lines: Line[] = [];
  const seen = new Set<string>();
  const dropped: string[] = [];
  for (const input of items) {
    const name = String(input?.name ?? "").trim().slice(0, SHOPPING_LINE_MAX_LENGTH);
    const read = readShoppingLine(name);
    if (!read.product) continue;
    const same = `${read.key ?? read.product.toLowerCase()}|${read.organic}|${read.requires.join()}`;
    if (seen.has(same)) continue;
    seen.add(same);
    if (lines.length >= PLAN_ITEMS_MAX) {
      if (dropped.length < DROPPED_NAMED_MAX) dropped.push(read.product);
      continue;
    }
    const quantity = String(input?.quantity ?? "").trim().slice(0, 20) || read.quantity;
    lines.push({ read, label: read.product, quantity });
  }
  return { lines, dropped };
}

/** The items of a list as the planner reads them, for a page that also lets the customer choose per item. */
export function readPlanItems(items: readonly PlanItemInput[]): Array<{ item: string; quantity?: string }> {
  return readLines(items).lines.map((l) => ({ item: l.label, ...(l.quantity ? { quantity: l.quantity } : {}) }));
}

function driveWith(provider: RouteProvider | null, home: { lat: number; lng: number }, totalMs: number): DriveTrip | null {
  if (!provider || provider.kind !== "road") return null;
  const until = Date.now() + totalMs;
  return async (stops) => {
    const left = Math.min(ROUTE_TIMEOUT_MS, until - Date.now());
    if (left <= 0) return null;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), left); });
    try {
      const route = await Promise.race([provider.fetchRoute(home, home, stops.map(({ lat, lng }) => ({ lat, lng }))), timeout]);
      // A straight line (monthly cap reached) has no driving time.
      return route && route.kind === "road" && route.legMinutes ? route.legMinutes : null;
    } catch (err) {
      return err instanceof NoRouteError ? "no_road" : null;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** How many of the month's `cap` routes may be used by now for the planner to ask for another. It opens day by day (UTC, as the count). */
export function planRoutesByNow(cap: number, now: Date): number {
  const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  return Math.floor(cap * PLAN_BUDGET_SHARE * Math.min(1, (now.getUTCDate() + PLAN_BUDGET_DAYS_AHEAD) / days));
}

/** The routing service, within the planner's share of the allowance (mapbox-budget.ts). */
function defaultProvider(): RouteProvider | null {
  return resolveRouteProvider(process.env, fetch, {
    consumeBudget: () => {
      const { mapboxBudgetState, tryConsumeMapboxCall } = require("./mapbox-budget") as typeof import("./mapbox-budget");
      const { used, cap } = mapboxBudgetState();
      return used < planRoutesByNow(cap, new Date()) && tryConsumeMapboxCall();
    },
  });
}

/** Plans a shopping list. Never throws for bad input; the status says what is missing. */
export async function planShopping(params: PlanShoppingParams, deps: PlanShoppingDeps = {}): Promise<ShoppingPlanResult> {
  const { lines, dropped } = readLines(params.items ?? []);
  const base = { items_total: lines.length, plans: [], not_covered: [], ...(dropped.length ? { items_dropped: dropped } : {}) };
  if (lines.length === 0) return { status: "needs_items", ...base, note: NOTES.needs_items };

  const { position, nearUnresolved } = await resolvePosition(params, deps.geocode);
  if (!position) {
    return nearUnresolved
      ? { status: "place_not_found", ...base, note: LOCATION_NOT_FOUND_NOTE }
      : { status: "needs_place", ...base, note: NOTES.needs_place };
  }

  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const delivery = params.fulfilment === "delivery";
  const ownLimit = typeof params.maxMinutes === "number" && Number.isFinite(params.maxMinutes);
  const maxStops = whole(params.maxStops, 1, TRIP_STOPS_MAX, TRIP_STOPS_MAX);
  let maxMinutes = whole(params.maxMinutes, PLAN_MINUTES_MIN, PLAN_MINUTES_MAX, PLAN_MINUTES_DEFAULT);
  // As far as anyone drives one way within the limit, in a straight line.
  const radiusKm = delivery ? 50 : 0.6 * (ownLimit ? maxMinutes : PLAN_MINUTES_SPARSE);

  // ── Who lists what ──
  const found: ItemCandidate[][] = lines.map((l) => itemCandidatesNear(db, l.read, position, radiusKm, { audience: params.audience, now }));
  const nodes = new Map<string, TripNode>();
  const rowOf = new Map<string, ItemCandidate>();
  found.forEach((rows, i) => {
    for (const c of rows) {
      const node = nodes.get(c.agent_id) ?? { id: c.agent_id, lat: c.lat, lng: c.lng, exact: 0, uncertain: 0 };
      if (c.verdict === "exact") node.exact |= 1 << i; else node.uncertain |= 1 << i;
      nodes.set(c.agent_id, node);
      rowOf.set(`${c.agent_id}\n${i}`, c);
    }
  });
  const anyRow = (id: string): ItemCandidate => rowOf.get(`${id}\n${lines.findIndex((_, i) => rowOf.has(`${id}\n${i}`))}`)!;
  const choices = publicFieldChoicesForMany([...nodes.keys()], { db });
  const producers = new Map<string, ReturnType<typeof offerProducerOf>>();
  const producerOf = (id: string): ReturnType<typeof offerProducerOf> => {
    let p = producers.get(id);
    if (!p) producers.set(id, p = offerProducerOf(db, anyRow(id), null, choices.get(id)));
    return p;
  };

  let candidates = [...nodes.values()];
  if (delivery) candidates = candidates.filter((n) => DELIVERY.test(producerOf(n.id).delivery_text ?? ""));

  const candidateIds = new Set(candidates.map((n) => n.id));

  // ── Which stops ──
  const leg: LegMinutes = delivery
    ? () => 0
    : (a, b) => estimateMinutes(haversineDistanceKm((a ?? position).lat, (a ?? position).lng, (b ?? position).lat, (b ?? position).lng));
  const kept = keepNodes(candidates, lines.length, leg);
  const reachable = bitCount(kept.reduce((m, n) => m | n.exact, 0));
  let extended = false;
  if (!delivery && !ownLimit) {
    const hour = bestTrips(kept, leg, { maxMinutes, maxStops }).most_items;
    if (reachable > 0 && (hour ? bitCount(hour.exact) : 0) * 2 < reachable) { maxMinutes = PLAN_MINUTES_SPARSE; extended = true; }
  }
  const provider = deps.route !== undefined ? deps.route : defaultProvider();
  const drive = delivery ? null : driveWith(provider, position, deps.routesTotalMs ?? ROUTES_TOTAL_MS);
  let { trips, routes } = await planTrips(kept, leg, drive, { maxMinutes, maxStops }, PLAN_ROUTES_MAX);
  if (!trips.recommended && !delivery && !ownLimit && !extended && routes < PLAN_ROUTES_MAX) {
    // The roads were slower than the estimate: nothing within the hour after all.
    maxMinutes = PLAN_MINUTES_SPARSE;
    extended = true;
    ({ trips } = await planTrips(kept, leg, drive, { maxMinutes, maxStops }, PLAN_ROUTES_MAX - routes));
  }

  // ── The answer ──
  const hidden = (c: ItemCandidate): boolean => hidesPrices(choices.get(c.agent_id));
  // A hidden price can also be in the name («Salami – kr 275/kg»).
  const nameOf = (c: ItemCandidate): string => (hidden(c) ? String(productWithoutPrice(c.product_name)) : c.product_name);
  const lineOf = (i: number, c: ItemCandidate, order: OrderDetails | null = null): PlanLine => {
    const price = c.price_nok != null && (order || !hidden(c)) ? c.price_nok : null;
    return {
      item: lines[i]!.label,
      ...(lines[i]!.quantity ? { quantity: lines[i]!.quantity! } : {}),
      product: nameOf(c),
      ...(price !== null ? { price_nok: price } : {}),
      ...(price !== null && c.unit ? { unit: c.unit } : {}),
      ...(c.producer_confirmed ? { confirmed: true as const } : {}),
      ...(order ? { can_order: true as const, product_id: c.product_id, ...order } : {}),
    };
  };
  const planOf = (goal: TripGoal, trip: PlannedTrip): ShoppingPlan => {
    // Each item at one stop only: the confirmed row first, then one with a price, then driving order.
    // No stop ends up empty: each has an item the others do not (shopping-trip.ts).
    const at = lines.map((_, i) => {
      const rows = trip.stops.map((id) => rowOf.get(`${id}\n${i}`)).filter((c): c is ItemCandidate => c?.verdict === "exact");
      return rows.sort((a, b) => Number(b.producer_confirmed) - Number(a.producer_confirmed) || Number(b.price_nok != null) - Number(a.price_nok != null)
        || trip.stops.indexOf(a.agent_id) - trip.stops.indexOf(b.agent_id))[0] ?? null;
    });
    const stops = trip.stops.map((id): PlanStop => {
      const p = producerOf(id);
      const ask = lines.flatMap((_, i) => {
        const c = rowOf.get(`${id}\n${i}`);
        return !at[i] && c?.verdict === "variant" ? [lineOf(i, c)] : [];
      });
      const items = at.flatMap((c, i): PlanLine[] => {
        if (!c || c.agent_id !== id) return [];
        return [lineOf(i, c, p.can_order ? orderDetailsOf(db, c, now) : null)];
      });
      return {
        producer_id: id, name: p.name, place: p.city,
        items,
        ...(ask.length ? { ask } : {}),
        can_order: items.some((l) => l.can_order),
        ...(p.phone ? { phone: p.phone } : {}),
        ...(p.delivery_text ? { delivery_text: p.delivery_text.slice(0, 160) } : {}),
        profile_url: p.profile_url,
      };
    });
    const approximate = trip.stops.some((id) => !isExactPrecision(anyRow(id).geo_precision));
    const sameArea = trip.driven && approximate && trip.minutes < SAME_AREA_MINUTES;
    // Rounding never takes the shown time past the limit the trip is within.
    const minutes = !trip.driven || sameArea ? null : Math.min(maxMinutes, approximate ? Math.round(trip.minutes / 5) * 5 : Math.round(trip.minutes));
    return {
      best_for: [goal],
      items_covered: bitCount(trip.exact),
      stops,
      drive_minutes: minutes,
      ...(minutes !== null && approximate ? { drive_approximate: true as const, drive_note: NOTES.approximate } : {}),
      ...(sameArea ? { same_area: true as const, drive_note: NOTES.same_area } : minutes === null && !delivery ? { drive_note: NOTES.no_drive } : {}),
      missing: lines.filter((_, i) => !at[i]).map((l) => l.label),
    };
  };

  const plans: ShoppingPlan[] = [];
  const shown = new Map<string, ShoppingPlan>();
  const top = trips.recommended;
  for (const goal of TRIP_GOALS) {
    const t = trips[goal];
    if (!t || !top) continue;
    const same = shown.get([...t.stops].sort().join("\n"));
    if (same) { same.best_for.push(goal); continue; }
    // Another plan is only worth reading when it is a real choice.
    if (goal === "fewest_stops" && (t.stops.length >= top.stops.length || bitCount(t.exact) * 2 < bitCount(top.exact))) continue;
    if (goal === "most_items" && bitCount(t.exact) <= bitCount(top.exact)) continue;
    const plan = planOf(goal, t);
    shown.set([...t.stops].sort().join("\n"), plan);
    plans.push(plan);
  }

  const covered = top?.exact ?? 0;
  const not_covered: NotCovered[] = lines.flatMap((l, i): NotCovered[] => {
    if (covered & (1 << i)) return [];
    const usable = found[i]!.filter((c) => candidateIds.has(c.agent_id));
    const listed = usable.filter((c) => c.verdict === "exact");
    // Nearest first (itemCandidatesNear).
    const producers = (listed.length ? listed.slice(0, 1) : usable.slice(0, ASK_PER_ITEM)).map((c) => ({
      producer_id: c.agent_id, name: c.agent_name, place: c.city, product: nameOf(c), profile_url: producerOf(c.agent_id).profile_url,
    }));
    if (producers.length === 0) return [{ item: l.label, reason: "not_listed" }];
    return [{ item: l.label, reason: listed.length ? "outside_plan" : "ask_producer", producers }];
  });

  const limits = delivery ? {} : { limits: { max_minutes: maxMinutes, max_stops: maxStops, ...(extended ? { extended: true as const } : {}) } };
  if (plans.length === 0) return { ...base, status: "no_plan", ...limits, not_covered, note: delivery ? NOTES.no_delivery : NOTES.no_plan };
  return { ...base, status: "ok", ...limits, plans, not_covered, note: delivery ? NOTES.delivery : NOTES.listed };
}

/**
 * /handleliste with a list filled in, for a person to open. The list and the
 * place are after «#»: a browser never sends that part, so they reach neither
 * our server nor its logs, and the page takes them out of the address at once.
 */
export function shoppingListUrl(baseUrl: string, lines: readonly string[], place?: string | null): string {
  const list = lines.slice(0, PLAN_ITEMS_MAX).map((l) => l.trim().slice(0, SHOPPING_LINE_MAX_LENGTH)).filter(Boolean).join("\n");
  return `${baseUrl}/handleliste#varer=${encodeURIComponent(list)}${place?.trim() ? `&sted=${encodeURIComponent(place.trim())}` : ""}`;
}
