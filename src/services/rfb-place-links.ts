// ─── Links between the place pages and the /mat pages on Rett fra Bonden ────
// A2A dev-request 2026-12-24-rfb-internlenker-og-landssider-per-vare.
//
// The place pages (/innlandet, /oslo) and the goods pages (/mat/honning/oslo)
// were reachable from the sitemap only: no page linked to them. This file
// decides which of them a page links to; routes/seo.ts gives it the producers
// and prints the blocks. Pure, so it is tested without a database.
//
// On unless RFB_STEDSLENKER_ENABLED is 0 / false / off / no.
//
// The producers' profiles, the front page and /kategori/<slug> link to the
// goods pages too (A2A dev-request 2026-09-24-ai-sok-bli-svaret-rfb, slice B9),
// behind RFB_VARELENKER_ENABLED: off unless it is 1 / true.

import { haversineDistanceKm, isPlausibleNorwayCoord } from "./geo-distance";
import type { MatCategory } from "./rfb-mat-landing";

export function isRfbPlaceLinksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["0", "false", "off", "no"].includes((env.RFB_STEDSLENKER_ENABLED ?? "").trim().toLowerCase());
}

/** The links to the goods pages from the profiles, the front page and /kategori/<slug>. They need the switch above as well. */
export function isRfbGoodsLinksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true"].includes((env.RFB_VARELENKER_ENABLED ?? "").trim().toLowerCase());
}

/** A place needs this many producers before other pages link to it. Its own page exists with one. */
export const PLACE_LINK_MIN_PRODUCERS = 2;
export const NEARBY_MAX_KM = 80;
export const NEARBY_MAX = 8;
export const PLACES_IN_FYLKE_MAX = 24;

export interface PlaceEntry {
  slug: string;
  name: string;
  fylke: boolean;
  /** Slug of the fylke page most of the place's producers are also on; null for a fylke, or when there is none. */
  parent: string | null;
  producers: number;
  /** See placePosition(). */
  lat: number | null;
  lng: number | null;
}

/** One /mat/<goods>/<place> page that exists. */
export interface GoodsAtPlace {
  category: MatCategory;
  placeSlug: string;
  /** The place's name as the page's own title has it. */
  placeName: string;
  producers: number;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** Most producers of a place lie within this distance of its position; if not, it has none we can use. */
const PLACE_SPREAD_KM = 40;

/**
 * Median position of a place's producers, or null when most of them are not near it: with two
 * producers and one wrong coordinate (Suldal «in Oslo»), there is no telling which is right.
 */
function placePosition(coords: readonly { lat: number; lng: number }[]): { lat: number; lng: number } | null {
  const lat = median(coords.map((c) => c.lat));
  const lng = median(coords.map((c) => c.lng));
  if (lat === null || lng === null) return null;
  const near = coords.filter((c) => haversineDistanceKm(lat, lng, c.lat, c.lng) <= PLACE_SPREAD_KM).length;
  return near * 2 > coords.length ? { lat, lng } : null;
}

function mostCommon(values: readonly string[]): string | null {
  const count = new Map<string, number>();
  for (const v of values) count.set(v, (count.get(v) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "nb"))[0]?.[0] ?? null;
}

/**
 * Every place page and how many producers it lists. `slugsOf` is placeSlugsForCity(), the same
 * rule the route and the sitemap use; `fylkeOf` is fylkeForPlaceSlug().
 */
export function buildPlaceEntries<A>(
  agents: readonly A[],
  of: {
    city: (a: A) => string;
    coord: (a: A) => { lat?: number | null; lng?: number | null } | null | undefined;
    slugsOf: (a: A) => readonly string[];
    fylkeOf: (slug: string) => string | null;
  },
): Map<string, PlaceEntry> {
  const acc = new Map<string, { names: string[]; parents: string[]; coords: { lat: number; lng: number }[]; n: number }>();
  for (const a of agents) {
    const slugs = of.slugsOf(a);
    const fylkeSlug = slugs.find((s) => of.fylkeOf(s) !== null) ?? null;
    const c = of.coord(a);
    for (const slug of slugs) {
      let e = acc.get(slug);
      if (!e) acc.set(slug, (e = { names: [], parents: [], coords: [], n: 0 }));
      e.n++;
      e.names.push(of.city(a));
      if (fylkeSlug && fylkeSlug !== slug) e.parents.push(fylkeSlug);
      if (c && isPlausibleNorwayCoord(c.lat, c.lng)) e.coords.push({ lat: c.lat as number, lng: c.lng as number });
    }
  }
  const out = new Map<string, PlaceEntry>();
  for (const [slug, e] of acc) {
    const fylke = of.fylkeOf(slug);
    const position = placePosition(e.coords);
    out.set(slug, {
      slug,
      name: fylke ?? mostCommon(e.names) ?? slug,
      fylke: fylke !== null,
      parent: fylke ? null : mostCommon(e.parents),
      producers: e.n,
      lat: position?.lat ?? null,
      lng: position?.lng ?? null,
    });
  }
  return out;
}

const byName = (a: PlaceEntry, b: PlaceEntry) => a.name.localeCompare(b.name, "nb");

/** The fylke pages, and Oslo, whose page is a city page. */
export function fylkePlaces(places: ReadonlyMap<string, PlaceEntry>): PlaceEntry[] {
  return [...places.values()].filter((p) => p.fylke || p.slug === "oslo").sort(byName);
}

/** The places in a fylke with most producers, by name. */
export function placesInFylke(places: ReadonlyMap<string, PlaceEntry>, fylkeSlug: string, max = PLACES_IN_FYLKE_MAX): PlaceEntry[] {
  return [...places.values()]
    .filter((p) => p.parent === fylkeSlug && p.producers >= PLACE_LINK_MIN_PRODUCERS)
    .sort((a, b) => b.producers - a.producers || byName(a, b))
    .slice(0, max)
    .sort(byName);
}

/** The places nearest to a place, nearest first. Straight-line distance between producers' median positions. */
export function nearbyPlaces(
  places: ReadonlyMap<string, PlaceEntry>,
  slug: string,
  keep: (p: PlaceEntry) => boolean = () => true,
  max = NEARBY_MAX,
): PlaceEntry[] {
  const from = places.get(slug);
  if (!from || from.lat === null || from.lng === null) return [];
  return [...places.values()]
    .filter((p) => !p.fylke && p.slug !== slug && p.lat !== null && p.lng !== null && p.producers >= PLACE_LINK_MIN_PRODUCERS && keep(p))
    .map((p) => ({ p, km: haversineDistanceKm(from.lat!, from.lng!, p.lat!, p.lng!) }))
    .filter((x) => x.km <= NEARBY_MAX_KM)
    .sort((a, b) => a.km - b.km || byName(a.p, b.p))
    .slice(0, max)
    .map((x) => x.p);
}

export const GOODS_LINKS_PER_PRODUCER = 3;

/**
 * The goods pages a producer's profile links to: for each of its own goods the page for its own
 * place, or for its fylke when the place has none. When that gives fewer than `max`, the fylke
 * pages of the goods that got their own place. `placeSlugs` is placeSlugsForCity(): place, then fylke.
 */
export function goodsPagesForProducer(
  goods: readonly GoodsAtPlace[],
  categorySlugs: readonly string[],
  placeSlugs: readonly string[],
  max = GOODS_LINKS_PER_PRODUCER,
): GoodsAtPlace[] {
  const pages = categorySlugs.map((category) =>
    placeSlugs.flatMap((place) => goods.find((g) => g.category.slug === category && g.placeSlug === place) ?? []));
  return [...pages.flatMap((p) => p.slice(0, 1)), ...pages.flatMap((p) => p.slice(1))].slice(0, max);
}

/** Where else to find the same goods from a place: its own fylke, then the nearest places. From a fylke: the places in it, then the other fylker. */
export function sameGoodsElsewhere(places: ReadonlyMap<string, PlaceEntry>, goods: readonly GoodsAtPlace[], categorySlug: string, placeSlug: string): PlaceEntry[] {
  const has = new Set(goods.filter((g) => g.category.slug === categorySlug).map((g) => g.placeSlug));
  const from = places.get(placeSlug);
  if (!from) return [];
  if (from.fylke) {
    return [
      ...placesInFylke(places, placeSlug, Infinity).filter((p) => has.has(p.slug)).slice(0, PLACES_IN_FYLKE_MAX),
      ...fylkePlaces(places).filter((p) => p.slug !== placeSlug && has.has(p.slug)),
    ];
  }
  const parent = from.parent && has.has(from.parent) ? places.get(from.parent) : undefined;
  return [...(parent ? [parent] : []), ...nearbyPlaces(places, placeSlug, (p) => has.has(p.slug))];
}
