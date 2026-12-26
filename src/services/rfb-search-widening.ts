/**
 * rfb-search-widening.ts — a search that finds few near the place looks further
 * out: MCP lokal_search (routes/mcp.ts) and A2A message/send (routes/a2a.ts).
 *
 * A2A dev-request 2026-12-25-rfb-ai-sok-utvider-omraadet. The search page and
 * GET /api/marketplace/search have long looked 50, 100 and 200 km out when they
 * found fewer than three, and then in all of Norway. The assistants got «Ingen
 * resultater for "bakeri Tynset"». Of 168 searches for goods and a place 41 were
 * empty there, all with an answer on the search page (measured 2026-12-25).
 *
 * The order is the search page's, as «Slik rangerer vi» says: discover()'s for the
 * wider circle. One thing differs. All of Norway is only for goods nobody has in
 * the widest circle: with one near the place, one across the country is no help,
 * and words no product near it has («juletre Lier») keep the answer that says so.
 */

import { marketplaceRegistry, type DiscoverMeta } from "./marketplace-registry";
import { discoveryQueryOf, type ParsedSearch } from "./rfb-search-reading";
import type { DiscoveryResult } from "../models/marketplace";

/** Fewer than this near the place, and the search looks further out (as rfb-sok-search.ts). */
const ENOUGH = 3;
const WIDER_KM = [50, 100, 200] as const;
/** How far out a search with few near the place has looked. */
export const WIDEST_KM = 200;

export interface WidenedSearch {
  /** Those near the place and those further out, in discover()'s order. */
  results: DiscoveryResult[];
  /** The ones of `results` near the place, in the same order. */
  near: DiscoveryResult[];
  /** What discover() said of the wider search. */
  meta: DiscoverMeta;
  /** The wider circle, or undefined for all of Norway. */
  radiusKm: number | undefined;
}

/** A row the name search found (its first match reason says so). */
export const isNameMatch = (r: DiscoveryResult | undefined) =>
  !!r?.matchReasons?.some((reason) => reason.startsWith("Navnematch") || reason.startsWith("Mulig navnematch"));

/** How many of `results` are matches near the place. In a search for a name, a neighbour with another name is none. */
export const countNear = (results: readonly DiscoveryResult[], nearIds: ReadonlySet<string>, nameQuery: string | undefined): number =>
  results.filter((r) => nearIds.has(r.agent.id) && (!nameQuery || isNameMatch(r))).length;

/**
 * The search `parsed` again, further out, when `near` (its own page, at most
 * `limit`) has too few. Null when there is nothing to add: enough near the
 * place, no place, a producer asked for by name (wherever it is: «hole kjøtt»
 * finds Hole Kjøtt in Ålesund), or nobody further out. A
 * position (`allOfNorway` false) stops at the widest circle: it can lie outside
 * Norway, and producers from all over are then no answer.
 * Counts nothing as discovered; the caller counts what it shows.
 */
export function widenSearch(
  parsed: ParsedSearch, near: readonly DiscoveryResult[], nearMeta: DiscoverMeta, limit: number, allOfNorway = true,
): WidenedSearch | null {
  // Producers near the place that match none of the words are no matches.
  const own = nearMeta.unmatchedTerms ? [] : near;
  if (!parsed.location || own.length >= Math.min(ENOUGH, limit) || isNameMatch(near[0]) || near.some((r) => nearMeta.named?.has(r.agent.id))) return null;

  const look = (radiusKm: number | undefined): WidenedSearch | null => {
    const meta: DiscoverMeta = {};
    const area = radiusKm === undefined ? { location: undefined, maxDistanceKm: undefined } : { maxDistanceKm: radiusKm };
    const found = marketplaceRegistry.discover(discoveryQueryOf(parsed, { ...area, limit, offset: 0 }), meta, { trackDiscovery: false, audience: "ai" });
    if (meta.unmatchedTerms) return null;
    // A tag («økologisk») nobody near had was dropped there. When someone
    // further out has it, those near are no matches.
    const matches = nearMeta.tagsRelaxed && !meta.tagsRelaxed ? [] : own;
    const nearIds = new Set(matches.map((r) => r.agent.id)), foundIds = new Set(found.map((r) => r.agent.id));
    // One near the place that the limit cuts off is kept, last, where it belongs in the order.
    const cut = matches.filter((r) => !foundIds.has(r.agent.id));
    const results = [...found.slice(0, limit - cut.length), ...cut];
    return results.length <= matches.length ? null : { results, near: results.filter((r) => nearIds.has(r.agent.id)), meta, radiusKm };
  };

  // A fylke has no wider circle (its producers are the same whatever the radius): its own, or all of Norway.
  const inFylke = !!(parsed as Record<string, unknown>)._fylker;
  let widened: WidenedSearch | null = null;
  for (const radiusKm of inFylke ? [] : WIDER_KM.filter((km) => km > (parsed.maxDistanceKm ?? 0))) {
    const wider = look(radiusKm);
    if (wider && wider.results.length > (widened?.results.length ?? 0)) widened = wider;
    if (widened && widened.results.length >= Math.min(ENOUGH, limit)) return widened;
  }
  return widened ?? (near.length > 0 || !allOfNorway ? null : look(undefined));
}

/**
 * The rows for all of Norway, with those the wider circles found first: a producer
 * near the place comes before one across the country («juletre Bergen»). Not those a
 * dropped tag let in («økologisk»), when someone in Norway has it. At most `limit`.
 */
export function nearFirst(near: readonly DiscoveryResult[], nearMeta: DiscoverMeta, all: readonly DiscoveryResult[], allMeta: DiscoverMeta, limit: number): DiscoveryResult[] {
  if (nearMeta.unmatchedTerms || nearMeta.tagsRelaxed && !allMeta.tagsRelaxed) return [...all];
  if (allMeta.unmatchedTerms) return [...near];
  const ids = new Set(near.map((r) => r.agent.id));
  return [...near, ...all.filter((r) => !ids.has(r.agent.id))].slice(0, limit);
}

/** What the answer says of a wider circle, Norwegian and English, as buildSearchNote() does for all of Norway. */
export function widenedNote(widened: WidenedSearch, place: { no: string; en: string }, nearKm: number | undefined): string {
  const n = widened.near.length;
  const within = nearKm === undefined ? "" : ` innen ${nearKm} km`;
  const withinEn = nearKm === undefined ? "" : ` within ${nearKm} km`;
  return (
    `${n === 0 ? "Ingen treff" : `Bare ${n} treff`}${within} fra ${place.no} — utvidet til ${widened.radiusKm} km. / ` +
    `${n === 0 ? "No matches" : `Only ${n} ${n === 1 ? "match" : "matches"}`}${withinEn} of ${place.en} — widened to ${widened.radiusKm} km.`
  );
}
