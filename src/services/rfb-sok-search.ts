/**
 * rfb-sok-search.ts — the producer search of Rett fra Bonden's search page
 * (GET /sok, routes/seo.ts), as one function.
 *
 * A2A dev-request 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene
 * (S2): the WebMCP search tool on the front page and /sok must give the same
 * producers, in the same order, as the search page gives for the same words
 * («en annen dør til samme søk, ikke en egen rangering»). The search steps
 * that used to sit inline in the /sok handler moved here unchanged, and both
 * the page and the tool's endpoint (routes/rfb-webmcp.ts) call this function.
 * What the page does around the search (route intent, the total-count probe,
 * the logging, the conversation, the HTML) stays in the handler.
 */

import { marketplaceRegistry, type DiscoverMeta } from "./marketplace-registry";
import type { GeoResult } from "./geocoding-service";
import { marketsAskedFor, producersBesideMarkets, type Market } from "./rfb-market-search";
import { nearFirst } from "./rfb-search-widening";
import { readSearchText, geocodeSearchPlace, discoveryQueryOf, type ParsedSearch } from "./rfb-search-reading";

export interface SokSearchInput {
  /** The search text, already cut (capFreeText). May be "" when `coords` is given. */
  q: string;
  /** The visitor's position from the browser, when valid (isValidLatLng). */
  coords?: { lat: number; lng: number } | null;
  /** The radius asked for (resolveSearchRadiusKm), used with `coords`. */
  radiusKm: number;
  /** «Vis hele Norge»: no place filter. */
  heleNorge: boolean;
  /** Raise discovery counters (search-tracking.ts searchTrafficClass === "external"). */
  trackDiscovery: boolean;
}

export interface SokSearchResult {
  /** discover()'s rows, at most 30, in the page's order. */
  results: any[];
  /** The markets the text asks for by name («bondens marked oslo»), shown before `results`. */
  markets: Market[];
  /** The place outside Norway the text names, or null (then `results` is empty). */
  outsideNorway: string | null;
  /** parseNaturalQuery's reading, with the place filled in. */
  parsed: ParsedSearch;
  /** The geocoder's answer for the place in the text (null: none, or coords / hele Norge decided the area). */
  place: GeoResult | null;
  /** The text asked for something near the visitor. */
  proximityIntent: boolean;
  /** The name query of the reading, if any. */
  nameQuery: string | undefined;
  /** The DiscoverMeta of the first discover() call. */
  firstMeta: DiscoverMeta;
  /** The DiscoverMeta of the discover() call whose rows are `results`. */
  lastMeta: DiscoverMeta;
  /** Words that matched no product name, on the last step. */
  unmatchedTerms: readonly string[] | undefined;
  /** The geo filter was dropped (by discover() itself or by the ladder). */
  geoDropped: boolean;
  /** How many of `results` the search found near the place, before the ladder. */
  nearCount: number;
  /** A tag filter was dropped to show matches. */
  tagsDropped: boolean;
  /** The radius actually applied (undefined when the geo filter was dropped). */
  appliedRadiusKm: number | undefined;
}

/** The producer search of GET /sok. Never redirects; the route-intent step is the caller's. */
export async function runSokSearch(input: SokSearchInput): Promise<SokSearchResult> {
  const { q, coords, radiusKm, heleNorge, trackDiscovery } = input;
  // Slice I-AA (dev-request 2026-10-17-integrasjonstest-oppfolging): read as
  // MCP lokal_search reads it (services/rfb-search-reading.ts): a place
  // outside Norway gets no producers («cheese in Stockholm» listed Norwegian
  // dairies), and the place in the text is geocoded as before (e.g.
  // "honning oslo" → Oslo coords), unless the visitor's position or «hele
  // Norge» decides the area.
  const { outsideNorway, parsed } = readSearchText(q);
  const proximityIntent = !outsideNorway && !!(parsed as any)._proximityIntent;
  let place: GeoResult | null = null;

  if (!outsideNorway && !heleNorge) {
    if (coords) {
      parsed.location = { lat: coords.lat, lng: coords.lng };
      parsed.maxDistanceKm = radiusKm;
    } else if (q) {
      place = await geocodeSearchPlace(parsed, q);
    }
  }

  // Preserve internal fields through Zod parsing (Zod strips unknown keys):
  // discoveryQueryOf puts the parser's words back on every query below.
  // _nameQuery is critical: when present, discover() returns name-matched
  // agents anywhere in Norway and skips geo. Without this re-attach, /sok
  // silently fell back to geo-rank fallback and surfaced unrelated nearby
  // producers when the user typed a producer name not present locally.
  // Slice I-AA: _unknownTerms too, so discover() step 3c looks the words
  // up in the product names: «kransekake» showed the standard list.
  const nameQuery = (parsed as any)._nameQuery as string | undefined;
  const query = discoveryQueryOf(parsed, { limit: 30, offset: 0 });

  // REVIEW FOLLOW-UP B1: same out-param as /api/marketplace/search —
  // discover() can widen a NAME search past our radius by itself, and the
  // ladder below never runs in that case (wasNameMatch short-circuits it).
  const discoverMeta: DiscoverMeta = {};
  const markets = outsideNorway ? [] : marketsAskedFor(q, coords, "all");
  // Slice I-AA: a page whose unknown words match no product name
  // (meta.unmatchedTerms) is the producers near the place, not results: it
  // is shown as none, so the ladder below widens as for an empty page, and
  // it is not counted as discovered. unmatchedTerms is the last step's.
  const search = (stepQuery: typeof query, meta: DiscoverMeta) => {
    const found = marketplaceRegistry.discover(stepQuery, meta, { trackDiscovery: trackDiscovery && markets.length === 0, countUnmatched: false });
    return meta.unmatchedTerms ? [] : found;
  };
  let results: any[] = outsideNorway ? [] : search(query, discoverMeta);
  let unmatchedTerms = discoverMeta.unmatchedTerms;
  if (markets.length > 0) {
    results = producersBesideMarkets(results, query, discoverMeta);
    unmatchedTerms = undefined;
  }
  let lastMeta = discoverMeta;
  const nearIds = new Set<string>(discoverMeta.geoRelaxed ? [] : results.map((r) => r.agent.id));

  // If discover returned name-matched results (relevanceScore≥0.9 +
  // matchReasons starts with "Navnematch"), don't run the geo-fallback —
  // we already have the user's actual target. Mirrors /api/marketplace/search.
  const wasNameMatch = !!nameQuery && results.length > 0 &&
    results[0]?.matchReasons?.some((r: string) => r.startsWith("Navnematch"));

  // Auto-expanding radius if too few results.
  // Skip entirely when the first pass was a name match — name matches are
  // exact targets the user typed; widening geo would dilute them with
  // unrelated nearby producers (the bug Daniel hit on 2026-04-30 with
  // "Erga Gårdsutsalg": 7 random Trondheim hits instead of the 1 in Kleppe).
  // A fylke (place.fylker) has no wider circle to try: its own producers,
  // however few, or all of Norway when there are none.
  const inFylke = !!place?.fylker;
  const MIN_RESULTS = inFylke ? 1 : 3;
  let geoDropped = !!discoverMeta.geoRelaxed && markets.length === 0;
  // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter: seeded
  // from the first call, but RE-CAPTURED at every ladder step below — see
  // the matching comment in /api/marketplace/search (marketplace.ts) for
  // why a stale first-call flag is wrong once the ladder actually widens.
  // Slice I-AA: a tag dropped for a page shown as none is no news.
  let tagsDropped = !unmatchedTerms && !!discoverMeta.tagsRelaxed;
  let appliedRadiusKm = parsed.maxDistanceKm;
  if (parsed.location && results.length < MIN_RESULTS && !heleNorge && !wasNameMatch && markets.length === 0) {
    // REVIEW FOLLOW-UP item 6: only ever WIDEN. This ladder is fixed at
    // [50,100,200], so a user who picked 100 km in the new radius control was
    // silently narrowed to 50 km on the first step. /api/marketplace/search
    // already got this guard; /sok is where the control actually lives.
    const steps = inFylke ? [] : [50, 100, 200].filter((r) => r > (parsed.maxDistanceKm ?? 0));
    for (const radius of steps) {
      if (results.length >= MIN_RESULTS) break;
      const expandedMeta: DiscoverMeta = {};
      results = search(discoveryQueryOf(parsed, { maxDistanceKm: radius, limit: 30, offset: 0 }), expandedMeta);
      unmatchedTerms = expandedMeta.unmatchedTerms;
      lastMeta = expandedMeta;
      appliedRadiusKm = radius;
      tagsDropped = !unmatchedTerms && !!expandedMeta.tagsRelaxed;
    }
    if (results.length < MIN_RESULTS) {
      const noGeoMeta: DiscoverMeta = {};
      const all = search(discoveryQueryOf(parsed, { location: undefined, maxDistanceKm: undefined, limit: 30, offset: 0 }), noGeoMeta);
      results = nearFirst(results, lastMeta, all, noGeoMeta, 30);
      unmatchedTerms = noGeoMeta.unmatchedTerms;
      lastMeta = noGeoMeta;
      geoDropped = true;
      tagsDropped = !unmatchedTerms && !!noGeoMeta.tagsRelaxed;
    }
  }
  if (geoDropped || inFylke) appliedRadiusKm = undefined;

  return {
    results, markets, outsideNorway, parsed, place, proximityIntent, nameQuery,
    firstMeta: discoverMeta, lastMeta, unmatchedTerms, geoDropped, tagsDropped, appliedRadiusKm,
    nearCount: results.filter((r) => nearIds.has(r.agent.id)).length,
  };
}
