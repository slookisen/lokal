// ─── Geocoding Service ───────────────────────────────────────
// Resolves Norwegian place names → lat/lng coordinates.
//
// Strategy (fastest first):
//   1. In-memory cache (instant)
//   2. Top-20 major cities hardcoded (no API call needed)
//   3. Agent database lookup (cities where we have agents)
//   4. Kartverket Stedsnavn API (covers ALL Norwegian places)
//
// Kartverket API: https://ws.geonorge.no/stedsnavn/v1/
// Free, no API key, no rate limit issues at our scale.

import { getDb } from "../database/init";
import { publicPositionsOn, withPublicPositions } from "../owner-features/hidden-position";
import { MAX_NAME_CHARS } from "../utils/free-text";
import { COUNTRY_WORDS, FILLER_WORDS, isFillerNoPlaceAt } from "./search-intent/rfb-filler-words";
import { PLACE_PREPOSITIONS } from "./search-intent/norwegian-query";
import { isOnlyTownPart, officialPlacesIn, searchAreaIn, searchDistrict } from "./rfb-search-area";
import { isSharedKommuneName } from "./fylke-2024-migration";
import {
  isLooseSpelling, kommunePoint, namesInAreas, placeAreaIn, placeNameParts, placePoint, placePointWithin, settledPlaceIn, type PlacePoint,
} from "./norway-place-points";
import { RFB_TOWN_PARTS } from "../config/rfb-search-districts";

export interface GeoResult {
  lat: number;
  lng: number;
  name: string;        // canonical name from source
  radiusKm: number;    // suggested search radius
  source: "cache" | "hardcoded" | "register" | "database" | "kartverket" | "kommuneinfo";
  /** Kartverket navneobjekttype the point came from (kartverket source only). */
  placeType?: string;
  /** extractAndGeocode() only: the text names these fylker, so a producer counts by its fylke, not by distance. */
  fylker?: readonly string[];
}

// ── In-memory cache (survives request cycle, clears on restart) ──
// At most CACHE_MAX entries, the least recently used evicted first (cacheGet
// and cacheResult; a Map keeps insertion order). dev-request
// 2026-10-17-integrasjonstest-oppfolging, slice I-Y2 (FUNN
// rfb-geokoding-ordkombinasjoner-uten-tak): it used to evict the oldest entry
// even when it was used all the time, so one long search (thousands of word
// combinations, each cached as a miss) emptied it of every place others
// looked up. geocode(), the lookup searches reach, caches no place name
// longer than MAX_NAME_CHARS, so a search bounds the cache in size as well
// as in entries (a 1 MB `near` used to be one key).
const geoCache = new Map<string, GeoResult | null>();
const CACHE_MAX = 500;

/**
 * extractAndGeocode() reads at most this many words of a query (slice I-Y2).
 * It tries every run of 3, 2 and 1 words, each a lookup that can reach
 * Kartverket twice (Stedsnavn, then Kommuneinfo), so a 2000 character search
 * of short unknown words made about 3000 outbound requests. 20 words make at
 * most 57 lookups (114 requests). The longest prompt in the ChatGPT test sets
 * has 15.
 */
export const MAX_GEOCODE_WORDS = 20;

/** A town this far from a part of a town is another place than the one it is a part of. */
const OTHER_TOWN_KM = 40;

/** «Voll gård Trondheim»: the word before is a farm's name, so another place in the text is where it is. */
const FARM_WORDS: ReadonlySet<string> = new Set(["gård", "gard", "gaard", "gardsbutikk", "gårdsbutikk", "gårdsutsalg"]);

/** «Sandvika, Bærum»: at most this many of the kommuner named after the comma are asked about the place. */
const MAX_AREA_LOOKUPS = 2;

/** A place this near a town in MAJOR_CITIES with its name is that town: «Frogner» in Oslo, not the one in Lillestrøm 25 km away. */
const SAME_TOWN_KM = 15;

/** An official place (services/norway-place-points.ts) as a lookup's answer: MAJOR_CITIES' own point and radius when it is that town. */
function officialResult(p: PlacePoint, typed = p.name): GeoResult {
  const city = MAJOR_CITIES[typed.toLowerCase()];
  return city && haversineDistanceKm(city.lat, city.lng, p.lat, p.lng) < SAME_TOWN_KM
    ? { lat: city.lat, lng: city.lng, name: typed, radiusKm: city.radius, source: "hardcoded" }
    : { lat: p.lat, lng: p.lng, name: p.name, radiusKm: p.radiusKm, source: "register" };
}

/**
 * Separate cache for geocodePlaceForBackfill(). Deliberately NOT geoCache: the
 * two functions legitimately return DIFFERENT answers for the same string (the
 * backfill path skips the local-DB tier and prefers a same-named kommune over a
 * hamlet), so a shared key would let a backfill answer leak into user-facing
 * search and vice versa depending on which ran first.
 */
const backfillGeoCache = new Map<string, GeoResult | null>();

/**
 * Radius at which a MAJOR_CITIES entry stops being a town and starts being a
 * region/fylke. See geocodePlaceForBackfill() for the enumeration this is
 * derived from; it is the table's own documented heuristic, not a guess.
 */
const CURATED_REGION_MIN_RADIUS_KM = 50;

// ── Injectable fetch (tests) ──────────────────────────────────────
// Same seam shape as dental-geocode-worker.ts's GeocodeDeps.fetchImpl, but
// module-level because geocodingService is a singleton every route imports
// directly. Production never calls the setter, so the default is the global
// fetch exactly as before.
let fetchImpl: typeof fetch = (...args: Parameters<typeof fetch>) => fetch(...args);

/** Test-only: swap the fetch used for all Kartverket/Kommuneinfo calls. Pass nothing to restore. */
export function __setGeocodingFetchForTesting(impl?: typeof fetch): void {
  fetchImpl = impl || ((...args: Parameters<typeof fetch>) => fetch(...args));
}

/** Test-only: drop the in-memory geocode caches so each case starts clean. */
export function __clearGeocodeCacheForTesting(): void {
  geoCache.clear();
  backfillGeoCache.clear();
}

/** Test-only: geoCache's keys, least recently used first, and its bound. */
export function __peekGeoCacheForTesting(): { keys: string[]; max: number } {
  return { keys: [...geoCache.keys()], max: CACHE_MAX };
}

// ── Major Norwegian places hardcoded for speed (no API call needed) ──
// Expanded in PR-75 (28 → ~100 entries). Covers >95% of common queries.
// Coordinates verified against Kartverket Stedsnavn API (EPSG:4258).
// Radius heuristic: storby 25-30 km, medium 20-25 km, tettsted 15-20 km,
// region/dal 40-60 km, fylke 80-120 km. ASCII-aliaser for ø/å/æ.
const MAJOR_CITIES: Record<string, { lat: number; lng: number; radius: number }> = {
  // ── Storbyer (original 4) ──
  "oslo":         { lat: 59.9139, lng: 10.7522, radius: 25 },
  "bergen":       { lat: 60.3913, lng: 5.3221,  radius: 30 },
  "trondheim":    { lat: 63.4305, lng: 10.3951, radius: 30 },
  "stavanger":    { lat: 58.9700, lng: 5.7331,  radius: 30 },

  // ── Andre store byer (original) ──
  "tromsø":       { lat: 69.6496, lng: 18.9560, radius: 30 },
  "tromso":       { lat: 69.6496, lng: 18.9560, radius: 30 },
  "kristiansand": { lat: 58.1599, lng: 8.0182,  radius: 30 },
  "drammen":      { lat: 59.7441, lng: 10.2045, radius: 25 },
  "fredrikstad":  { lat: 59.2181, lng: 10.9298, radius: 25 },
  "bodø":         { lat: 67.2804, lng: 14.4049, radius: 40 },
  "bodo":         { lat: 67.2804, lng: 14.4049, radius: 40 },
  "ålesund":      { lat: 62.4722, lng: 6.1495,  radius: 30 },
  "alesund":      { lat: 62.4722, lng: 6.1495,  radius: 30 },
  "tønsberg":     { lat: 59.2675, lng: 10.4076, radius: 25 },
  "tonsberg":     { lat: 59.2675, lng: 10.4076, radius: 25 },
  "haugesund":    { lat: 59.4138, lng: 5.2680,  radius: 25 },
  "sandnes":      { lat: 58.8524, lng: 5.7352,  radius: 25 },
  "lillestrøm":   { lat: 59.9550, lng: 11.0493, radius: 20 },
  "lillestrom":   { lat: 59.9550, lng: 11.0493, radius: 20 },
  "hamar":        { lat: 60.7945, lng: 11.0680, radius: 25 },
  "lillehammer":  { lat: 61.1153, lng: 10.4662, radius: 30 },
  "sandefjord":   { lat: 59.1314, lng: 10.2166, radius: 25 },
  "sarpsborg":    { lat: 59.2839, lng: 11.1096, radius: 25 },
  "skien":        { lat: 59.2099, lng: 9.6089,  radius: 25 },
  "molde":        { lat: 62.7375, lng: 7.1591,  radius: 30 },
  "moss":         { lat: 59.4346, lng: 10.6588, radius: 20 },
  "asker":        { lat: 59.8371, lng: 10.4348, radius: 20 },
  "kongsberg":    { lat: 59.6630, lng: 9.6501,  radius: 25 },

  // ── Østlandet — nye i PR-75 ──
  "ski":          { lat: 59.7195, lng: 10.8358, radius: 20 },
  "bærum":        { lat: 59.8901, lng: 10.5267, radius: 25 },
  "barum":        { lat: 59.8901, lng: 10.5267, radius: 25 },
  "drøbak":       { lat: 59.6633, lng: 10.6297, radius: 15 },
  "drobak":       { lat: 59.6633, lng: 10.6297, radius: 15 },
  "spydeberg":    { lat: 59.6171, lng: 11.0856, radius: 15 },
  "halden":       { lat: 59.1246, lng: 11.3874, radius: 25 },
  "holmestrand":  { lat: 59.4876, lng: 10.3176, radius: 20 },
  "larvik":       { lat: 59.0533, lng: 10.0352, radius: 25 },
  "porsgrunn":    { lat: 59.1317, lng: 9.6467,  radius: 25 },
  "notodden":     { lat: 59.5594, lng: 9.2585,  radius: 20 },
  "kragerø":      { lat: 58.8693, lng: 9.4149,  radius: 20 },
  "kragero":      { lat: 58.8693, lng: 9.4149,  radius: 20 },
  "hønefoss":     { lat: 60.1659, lng: 10.2558, radius: 25 },
  "honefoss":     { lat: 60.1659, lng: 10.2558, radius: 25 },
  "jevnaker":     { lat: 60.2398, lng: 10.3871, radius: 15 },
  "gran":         { lat: 60.3592, lng: 10.5728, radius: 15 },
  "eidsvoll":     { lat: 60.3305, lng: 11.2616, radius: 20 },
  "råholt":       { lat: 60.2751, lng: 11.1790, radius: 15 },
  "raholt":       { lat: 60.2751, lng: 11.1790, radius: 15 },
  "lena":         { lat: 60.6739, lng: 10.8132, radius: 15 },
  "moelv":        { lat: 60.9283, lng: 10.7010, radius: 15 },

  // ── Innlandet — nye ──
  "brumunddal":   { lat: 60.8836, lng: 10.9449, radius: 20 },
  "gjøvik":       { lat: 60.7957, lng: 10.6916, radius: 25 },
  "gjovik":       { lat: 60.7957, lng: 10.6916, radius: 25 },
  "elverum":      { lat: 60.8819, lng: 11.5623, radius: 20 },
  "kongsvinger":  { lat: 60.1905, lng: 11.9977, radius: 25 },
  "trysil":       { lat: 61.3162, lng: 12.2594, radius: 30 },
  "otta":         { lat: 61.7712, lng: 9.5353,  radius: 20 },
  "tynset":       { lat: 62.2752, lng: 10.7855, radius: 20 },
  "røros":        { lat: 62.5743, lng: 11.3834, radius: 20 },
  "roros":        { lat: 62.5743, lng: 11.3834, radius: 20 },

  // ── Buskerud/dalfører ──
  "hol":          { lat: 60.6151, lng: 8.2940,  radius: 25 },
  "hallingdal":   { lat: 60.6670, lng: 8.7778,  radius: 50 },

  // ── Sørlandet — nye ──
  "arendal":      { lat: 58.4612, lng: 8.7670,  radius: 25 },
  "grimstad":     { lat: 58.3405, lng: 8.5934,  radius: 20 },
  "risør":        { lat: 58.7206, lng: 9.2342,  radius: 20 },
  "risor":        { lat: 58.7206, lng: 9.2342,  radius: 20 },
  "tvedestrand":  { lat: 58.6227, lng: 8.9311,  radius: 15 },
  "mandal":       { lat: 58.0268, lng: 7.4535,  radius: 20 },
  "lyngdal":      { lat: 58.1376, lng: 7.0700,  radius: 20 },
  "lindesnes":    { lat: 58.0264, lng: 7.4502,  radius: 25 },
  "setesdal":     { lat: 59.0546, lng: 7.5746,  radius: 50 },

  // ── Vestlandet — nye ──
  "florø":        { lat: 61.5996, lng: 5.0329,  radius: 20 },
  "floro":        { lat: 61.5996, lng: 5.0329,  radius: 20 },
  "førde":        { lat: 61.4522, lng: 5.8572,  radius: 20 },
  "forde":        { lat: 61.4522, lng: 5.8572,  radius: 20 },
  "sogndal":      { lat: 61.2291, lng: 7.0967,  radius: 20 },
  "lærdal":       { lat: 61.0984, lng: 7.4810,  radius: 20 },
  "lerdal":       { lat: 61.0984, lng: 7.4810,  radius: 20 },
  "aurland":      { lat: 60.9055, lng: 7.1873,  radius: 25 },
  "voss":         { lat: 60.6278, lng: 6.4183,  radius: 25 },
  "ulvik":        { lat: 60.5679, lng: 6.9165,  radius: 15 },
  "stord":        { lat: 59.7808, lng: 5.4997,  radius: 20 },
  "etne":         { lat: 59.6653, lng: 5.9371,  radius: 15 },
  "stryn":        { lat: 61.9026, lng: 6.7179,  radius: 25 },
  "geiranger":    { lat: 62.1019, lng: 7.2072,  radius: 20 },
  "sandane":      { lat: 61.7770, lng: 6.2164,  radius: 15 },
  "bryne":        { lat: 58.7354, lng: 5.6477,  radius: 15 },
  "egersund":     { lat: 58.4525, lng: 6.0018,  radius: 20 },

  // ── Trøndelag — nye ──
  "stjørdal":     { lat: 63.4669, lng: 10.9126, radius: 20 },
  "stjordal":     { lat: 63.4669, lng: 10.9126, radius: 20 },
  "levanger":     { lat: 63.7464, lng: 11.2996, radius: 20 },
  "verdal":       { lat: 63.7914, lng: 11.4768, radius: 20 },
  "steinkjer":    { lat: 64.0148, lng: 11.4954, radius: 25 },
  "tingvoll":     { lat: 62.9131, lng: 8.2056,  radius: 20 },
  "rennebu":      { lat: 62.8287, lng: 10.0089, radius: 20 },

  // ── Nord-Norge — nye ──
  "mosjøen":      { lat: 65.8370, lng: 13.1914, radius: 25 },
  "mosjoen":      { lat: 65.8370, lng: 13.1914, radius: 25 },
  "brønnøysund":  { lat: 65.4681, lng: 12.2075, radius: 20 },
  "bronnoysund":  { lat: 65.4681, lng: 12.2075, radius: 20 },
  "mo i rana":    { lat: 66.3128, lng: 14.1428, radius: 25 },
  "fauske":       { lat: 67.2595, lng: 15.3933, radius: 20 },
  "narvik":       { lat: 68.4383, lng: 17.4278, radius: 30 },
  "sortland":     { lat: 68.6982, lng: 15.4138, radius: 25 },
  "stamsund":     { lat: 68.1301, lng: 13.8493, radius: 15 },
  "vesterålen":   { lat: 68.8364, lng: 14.5414, radius: 50 },
  "vesteralen":   { lat: 68.8364, lng: 14.5414, radius: 50 },
  "lofoten":      { lat: 68.0453, lng: 13.3824, radius: 50 },
  "alta":         { lat: 69.9689, lng: 23.2716, radius: 30 },
  "hammerfest":   { lat: 70.6634, lng: 23.6821, radius: 25 },
  "kirkenes":     { lat: 69.7271, lng: 30.0450, radius: 25 },
  "vadsø":        { lat: 70.0803, lng: 29.7309, radius: 25 },
  "vadso":        { lat: 70.0803, lng: 29.7309, radius: 25 },

  // ── Fylker / regioner — nye (bred radius) ──
  "vestland":     { lat: 60.7000, lng: 6.3000,  radius: 100 },
  "vestfold":     { lat: 59.3000, lng: 10.2000, radius: 80 },
  "telemark":     { lat: 59.2161, lng: 9.6112,  radius: 90 },
  "agder":        { lat: 58.5000, lng: 7.5000,  radius: 90 },
  "innlandet":    { lat: 61.5000, lng: 11.0000, radius: 120 },
  "trøndelag":    { lat: 63.7000, lng: 11.0000, radius: 120 },
  "trondelag":    { lat: 63.7000, lng: 11.0000, radius: 120 },
  "nordland":     { lat: 67.5000, lng: 14.0000, radius: 120 },
  "troms":        { lat: 69.5000, lng: 19.0000, radius: 100 },
  "finnmark":     { lat: 70.0000, lng: 25.0000, radius: 120 },

  // ── Parts of a town («Oppsal», «Grønland») ──
  // Fixes Kartverket Stedsnavn ambiguity: the first match for "Oppsal" is Lier, not Oslo.
  ...Object.fromEntries(RFB_TOWN_PARTS.flatMap((d) => [d.name, ...(d.aliases ?? [])].map((n) =>
    [n.toLocaleLowerCase("nb-NO"), { lat: d.lat, lng: d.lng, radius: d.radiusKm }] as const))),
};

/** The middle of a town in the table above, without a lookup; null for any other place. */
export function townPosition(name: string): { lat: number; lng: number } | null {
  const key = name.trim().toLocaleLowerCase("nb-NO");
  const hit = Object.hasOwn(MAJOR_CITIES, key) ? MAJOR_CITIES[key] : undefined;
  return hit ? { lat: hit.lat, lng: hit.lng } : null;
}

// ── Shared distance helper (dev-request 2026-07-04-opplevagent-naer-meg-
// geosok, item 2) ──────────────────────────────────────────────────
// MOVED (dev-request 2026-07-25-reisesok…, Fase 2a — «konsolider de tre
// duplikate haversine-implementasjonene til én delt modul»): the formula now
// lives ONCE in services/geo-distance.ts, a PURE module (no DB, no network, no
// vertical) that marketplace-registry.ts, matching-engine.ts and the corridor
// engine can all import without coupling.
//
// This file used to document why marketplace-registry.ts kept a private
// duplicate rather than importing from here: geocoding-service pulls in
// database/init's getDb, and the rfb registry is deliberately vertical-isolated.
// geo-distance.ts has no such dependency, so that reason is gone and so is the
// duplicate.
//
// RE-exported (not merely moved) so the existing OpplevAgent call sites —
// experience-store.ts does `import { haversineDistanceKm } from
// "./geocoding-service"` — keep resolving unchanged.
import { haversineDistanceKm } from "./geo-distance";
export { haversineDistanceKm };

// ── Kartverket navneobjekttype allowlist (dev-request 2026-07-25 fix 0c) ──
//
// Before this, lookupKartverket() preferred a populated-place type but fell
// back to `data.navn[0]` when none of the top-3 hits matched. Kartverket's
// `sok` is fuzzy, so ANY string that resembles a registered name produced a
// point — and the caller had no way to tell a real town from a holiday cabin.
// Live proof (measured 2026-07-25): `blåskjell` returns exactly one hit, the
// FRITIDSBOLIG «Blåskjell» in Larvik (58.9699, 9.89022). extractAndGeocode()
// therefore geocoded `blåskjell Kautokeino` to Larvik — 1 400 km wrong — and
// never even tried the word «Kautokeino» (which resolves correctly to the
// Tettsted Guovdageaidnu, 69.01243/23.04101).
//
// The fix is a STRICT, exact-match (case-insensitive) allowlist, checked in
// three tiers so a genuine settlement always beats a mere administrative or
// landscape polygon. Types are the literal `navneobjekttype` strings from
// https://ws.geonorge.no/stedsnavn/v1/navneobjekttyper (291 of them). Exact
// match, not substring: the old `.includes("By")` also accepted
// «Bygg for jordbruk, fiske og fangst» and friends.
//
// Anything outside all three tiers is REJECTED — no navn[0] fallback. A
// rejected lookup falls through to the kommune-register lookup below, and
// failing that returns null so the caller can be honest about having no geo
// rather than confidently pointing at the wrong end of the country.

// Tier 1 — towns and cities: the biggest settlement that can carry a name.
const MAJOR_SETTLEMENT_TYPES = new Set([
  "tettsted", "statistisk tettsted", "tettbebyggelse",
  "by", "bydel", "administrativ bydel",
]);

// Tier 2 — administrative areas (kommune/fylke centroids).
const ADMIN_AREA_TYPES = new Set([
  "kommune", "fylke", "annen administrativ inndeling",
]);

// Tier 3 — named landscape/landmass regions people genuinely search by
// («Lofoten», «Hardanger», «Valdres», «Vega», «Frosta»). Coarse, but real
// geography with a defensible representative point — unlike a cabin.
const REGION_PLACE_TYPES = new Set([
  "landskapsområde", "dalføre", "øy i sjø", "øygruppe i sjø",
  "halvøy i sjø", "øy i vann", "fjellområde",
]);

// Tier 4 — MINOR settlements: real places, but hamlet-scale. Ranked LAST
// (review follow-up R1).
//
// These used to sit in tier 1 alongside towns, which meant a hamlet
// out-ranked an island, a kommune or a region of the same name and the search
// never even looked further down. Measured 2026-07-25:
//   «Frøya»   → Grend in Bremanger, Vestland (61.7723, 4.8919) instead of the
//               Trøndelag island (63.6721, 8.3343) — 275 km, so `sjømat Frøya`
//               searched a 15 km circle around a hamlet in the wrong fjord.
//   «Sunndal» → Bygdelag in Kvinnherad instead of Sunndal kommune — 309 km.
//   «Tysnes»  → the bilingual Grend «Diksná/Tysnes» in the north instead of
//               Tysnes kommune in Vestland — 1 045 km.
// All three are the confident-wrong-point class 0a/0c exist to eliminate, and
// «Frøya» was a REGRESSION against main (which returned the island).
//
// Demoting them is strictly better than the alternative fix (consult the
// kommune register when tier 1 is a minor type): Kommuneinfo's Frøya centroid
// is (64.0705, 8.8895), ~50 km off the island, because the kommune is a wide
// archipelago. The named island itself is the better answer.
//
// Validated across 181 live names: 0 lost, 0 gained, 19 moved, every move a
// correction or a <20 km refinement.
const MINOR_SETTLEMENT_TYPES = new Set([
  "grend", "bygdelag (bygd)", "poststed", "boligfelt", "tettsteddel",
]);

/** The settlements people seldom search by: a producer named after one is meant before the place («brakstad kjøtt»). */
const HAMLET_TYPES = new Set(["grend", "bygdelag (bygd)", "boligfelt"]);

/** Is Kartverket's navneobjekttype a hamlet, a rural parish or a housing estate? */
export function isHamletType(navneobjekttype: string | null | undefined): boolean {
  return HAMLET_TYPES.has((navneobjekttype || "").toLowerCase().trim());
}

/** All settlement types, major and minor — the "a person lives here" test. */
const POPULATED_PLACE_TYPES = new Set([...MAJOR_SETTLEMENT_TYPES, ...MINOR_SETTLEMENT_TYPES]);

/** Preference order used by lookupKartverket(). Earlier tiers win outright. */
const PLACE_TYPE_TIERS: ReadonlyArray<ReadonlySet<string>> = [
  MAJOR_SETTLEMENT_TYPES,
  ADMIN_AREA_TYPES,
  REGION_PLACE_TYPES,
  MINOR_SETTLEMENT_TYPES,
];

/**
 * True when the type is a TOWN-scale settlement — the only tier the RFB
 * backfill worker is willing to claim 'city' precision for
 * (agents-geocode-worker.precisionForPlaceType). Exported rather than
 * re-listed there so the two cannot drift.
 */
export function isMajorSettlementType(navneobjekttype: string | null | undefined): boolean {
  return MAJOR_SETTLEMENT_TYPES.has((navneobjekttype || "").toLowerCase().trim());
}

/** True if Kartverket's navneobjekttype is a place we are willing to geocode to. */
export function isAcceptablePlaceType(navneobjekttype: string | null | undefined): boolean {
  const t = (navneobjekttype || "").toLowerCase().trim();
  return PLACE_TYPE_TIERS.some((tier) => tier.has(t));
}

/** 0-based preference tier of a type, or -1 when it is not acceptable at all. Exported for tests. */
export function placeTypeTier(navneobjekttype: string | null | undefined): number {
  const t = (navneobjekttype || "").toLowerCase().trim();
  return PLACE_TYPE_TIERS.findIndex((tier) => tier.has(t));
}

// ── Name-similarity guard (review follow-up, item 5) ───────────────
//
// The type allowlist alone is not enough. Kartverket's `sok` is fuzzy, so a
// record can be an ACCEPTABLE TYPE and still not be the place that was asked
// for. Measured 2026-07-25:
//   • "nes"   → the top Tettsted hit is «Tingnes» (60.7621, 10.94127), which
//               merely lists "Nes" as a subordinate name.
//   • "våler" → the top Tettsted hit is «Vålbyen».
// Raising treffPerSide from 3 to 10 also changed Kartverket's own ordering,
// so which loosely-related name won became page-size dependent ("sande" moved
// ~370 km). A type check cannot catch any of that.
//
// The discriminator is `navnestatus`. Kartverket marks a record's OFFICIAL
// name(s) `hovednavn` — one per language — and subordinate/aliased forms
// `undernavn` (and similar). So:
//   • «Tingnes» lists ('Tingnes', hovednavn) + ('Nes', UNDERNAVN)  → rejected
//   • «Guovdageaidnu» lists five hovednavn, one per language, including
//     ('Kautokeino', hovednavn, Norsk)                             → accepted
// which is exactly the distinction we need: real multilingual place names
// (Sami/Kvensk/Norwegian) keep working, loose aliases do not.
//
// "<query> kommune" / "<query> herad" also count: Kartverket names the
// administrative record «Dyrøy kommune», «Kvam herad».

/** A record's official name(s) — hovednavn entries, falling back to the first listed. */
export function officialNames(n: any): string[] {
  const entries: any[] = Array.isArray(n?.stedsnavn) ? n.stedsnavn : [];
  const hoved = entries.filter((e) => e?.navnestatus === "hovednavn").map((e) => e?.skrivemåte || "");
  if (hoved.length > 0) return hoved.filter(Boolean);
  return entries.slice(0, 1).map((e) => e?.skrivemåte || "").filter(Boolean);
}

/** Diacritic- and case-insensitive normalisation (ø→o, æ→ae, å→a, accents stripped). */
function normalizePlaceName(s: string): string {
  return (s || "")
    .toLowerCase()
    .trim()
    .replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ");
}

/** True when one of the record's OFFICIAL names is the name that was searched for. */
export function nameMatchesQuery(n: any, query: string): boolean {
  const q = normalizePlaceName(query);
  if (!q) return false;
  return officialNames(n).some((name) => {
    const v = normalizePlaceName(name);
    return v === q || v === `${q} kommune` || v === `${q} herad`;
  });
}

// ── Radius heuristic based on place type ──
// Exact match on the same normalised type strings as the allowlist above
// (the old substring test made "Bygg for jordbruk…" a 30 km "by").
function radiusForType(type: string): number {
  const t = (type || "").toLowerCase().trim();
  if (t === "bydel" || t === "administrativ bydel" || t === "tettsteddel" || t === "boligfelt") return 10;
  if (POPULATED_PLACE_TYPES.has(t)) return 15;
  // (falls through to the tiers below for admin/region types)
  if (t === "kommune" || t === "annen administrativ inndeling") return 30;
  if (t === "fylke") return 90;
  if (REGION_PLACE_TYPES.has(t)) return 50;
  return 25; // sensible default
}

/**
 * Search radius from a kommune's Kartverket bounding box: the larger of the
 * two half-extents, so the whole kommune is reachable from its centroid.
 * Clamped to 10–120 km (a kommune-centroid hit is approximate by definition;
 * an unclamped Kautokeino would ask for ~90 km of nothing).
 */
export function radiusFromBoundingBox(box: any, centroidLat: number): number {
  const ring = box?.coordinates?.[0];
  if (!Array.isArray(ring) || ring.length < 3) return 30;
  const lats = ring.map((p: any) => Number(p?.[1])).filter((n: number) => Number.isFinite(n));
  const lngs = ring.map((p: any) => Number(p?.[0])).filter((n: number) => Number.isFinite(n));
  if (lats.length < 2 || lngs.length < 2) return 30;
  const halfLatKm = ((Math.max(...lats) - Math.min(...lats)) / 2) * 111;
  const halfLngKm = ((Math.max(...lngs) - Math.min(...lngs)) / 2) * 111 * Math.cos(centroidLat * (Math.PI / 180));
  const r = Math.max(halfLatKm, Math.abs(halfLngKm));
  if (!Number.isFinite(r) || r <= 0) return 30;
  return Math.round(Math.min(120, Math.max(10, r)));
}

class GeocodingService {

  /**
   * Resolve a place name to coordinates.
   * Returns null if the name can't be geocoded.
   */
  async geocode(placeName: string): Promise<GeoResult | null> {
    const key = placeName.toLowerCase().trim();
    // Slice I-Y2: no place name is longer than MAX_NAME_CHARS, so a longer
    // text is no lookup and no cache entry (a 1 MB `near` used to be both,
    // and extractAndGeocode() tries runs of up to three words of any length).
    if (!key || key.length < 2 || key.length > MAX_NAME_CHARS) return null;
    // The country is no point on the map. Step 3 gave the position of the
    // first producer with «Norge» stored as its town.
    if (COUNTRY_WORDS.has(key)) return null;

    // 1. Cache hit
    if (geoCache.has(key)) return this.cacheGet(key);

    // 2. Hardcoded major cities (instant), then every official poststed and
    //    kommune (dev-request 2026-12-23-rfb-stedsoppslag-velger-feil-by-ved-
    //    like-navn): before steps 3 and 4, which answer with the first place
    //    or producer that has the name.
    const known = this.lookupKnown(placeName, key);
    if (known) {
      this.cacheResult(key, known);
      return known;
    }
    // 2b. «Sandvika, Bærum», «1337 Sandvika», «Bergen, Norway»
    const [head, ...areas] = placeNameParts(placeName);
    if (head && head.toLowerCase() !== key) {
      const inArea = await this.lookupInArea(head, areas);
      // As in step 3: a producer's position is not kept while owner choices apply.
      if (inArea?.source !== "database" || !publicPositionsOn()) this.cacheResult(key, inArea);
      return inArea;
    }

    // 3. Agent database lookup (any city where we have agents)
    const dbResult = this.lookupInDatabase(key);
    if (dbResult) {
      // Not kept while owner choices apply: the producer may hide its address later, and the cache has no expiry.
      if (!publicPositionsOn()) this.cacheResult(key, dbResult);
      return dbResult;
    }

    // 4. Kartverket Stedsnavn API (covers ALL Norwegian places)
    let apiResult = await this.lookupKartverket(key);

    // 5. Kommune-register fallback (dev-request 2026-07-25 fix 0a/0c).
    //    Stedsnavn's fuzzy `sok` frequently ranks a farm/cabin/church above
    //    (or instead of) the kommune that carries the same name — «Flakstad»
    //    returns 8 hits with the Navnegard «Flagstad» near Hamar first and
    //    Flakstad kommune in Lofoten never typed as a Kommune at all. Now
    //    that step 4 rejects those, ask the authoritative kommune register
    //    (Kommuneinfo) instead of guessing. Only reached when Stedsnavn had
    //    nothing acceptable, so the common path costs no extra request.
    if (!apiResult) apiResult = await this.lookupKommuneinfo(key);

    this.cacheResult(key, apiResult); // cache null too to avoid repeated API calls
    return apiResult;
  }

  /**
   * Place lookup for the BACKFILL workers' centroid tiers
   * (agents-geocode-worker.ts Tier B and Tier C). NOT for the search hot path —
   * geocode() above is unchanged.
   *
   * It differs from geocode() in exactly three ways, each forced by a live
   * review finding against the first version of Tier C.
   *
   * 1. IT NEVER CONSULTS lookupInDatabase().
   *    geocode() tries the local `agents` table (step 3) BEFORE Kartverket:
   *      SELECT lat, lng, city FROM agents WHERE LOWER(city) = ? … LIMIT 1
   *    — no ORDER BY, no provenance check, no type allowlist, no hovednavn
   *    guard. It answers with SOME OTHER PRODUCER'S SEED COORDINATE. That is
   *    reasonable for "roughly where is the user searching", and completely
   *    wrong for "where is THIS producer", which is what the workers ask.
   *    Measured: 80 of the 183 distinct Tier-C tokens (44 %) exactly match an
   *    existing agents.city (Nes, Lunde, Hemnes, Sørum, Bergen, Ål …), so in
   *    production those would have taken the DB path and never reached the
   *    hardened lookup at all. Demonstrated end to end: a row «Ny Gård — Hegra»
   *    adopted a sibling row's TROMSØ coordinate (69.6496/18.956), written as
   *    source=database, precision=city. The 89.7 % resolve rate this tier was
   *    justified with had been measured against an EMPTY agents table, and so
   *    described a code path production would not have taken.
   *    It matters even more for Tier B, whose input IS agents.city: there the
   *    DB tier would have matched a same-city sibling essentially every time.
   *
   * 2. A HIT BELOW THE MAJOR-SETTLEMENT TIER MUST BE CORROBORATED.
   *    lookupKartverket()'s ladder accepts a REGION (tier 3) or MINOR
   *    settlement (tier 4) outright, and only falls through to the kommune
   *    register when Stedsnavn found NOTHING acceptable. So a hamlet that
   *    happens to share a name with a kommune wins and the kommune is never
   *    asked for. Measured live:
   *      «Gjerdrum» → Grend at 60.68335/11.7955, whose own kommune is Våler
   *                   3419 (Innlandet) — while Gjerdrum kommune is
   *                   60.0788/11.0206 in AKERSHUS, 79.6 km away in a different
   *                   fylke. Two real producers (Bent Gate Brewing,
   *                   Haukerudhagen) landed on it.
   *      «Målselv»  → Landskapsområde, 45.7 km from Målselv kommune.
   *    So when the hit is tier 3 or 4, ask Kommuneinfo for the same name and
   *    PREFER an unambiguous same-named kommune. Measured across all 183 live
   *    Tier-C tokens this touches exactly 8: Gjerdrum (79.6 km) and Målselv
   *    (45.7 km) are outright corrections, Frøya (52 km) moves from the island
   *    to its kommune (the right container for "this producer is in Frøya"),
   *    and the other five move ≤ 10.5 km toward the administrative centre. The
   *    18 MINOR and 4 REGION hits with NO same-named kommune — Flåm, Misvær,
   *    Hegra, Feios, Tresfjord, Neiden … all genuine bygder — are untouched.
   *    That is why this is preferred over the alternative "refuse tier-4
   *    outright", which would have cost 18 real producers to fix 0 measured
   *    errors.
   *
   * 3. `boligfelt` IS REFUSED OUTRIGHT.
   *    A HOUSING ESTATE is never what «Produsent — Sted» means, and it is the
   *    type behind the worst case in this whole dev-request: «Mevika» resolves
   *    to a Boligfelt at 61.77669/5.27334 in Vestland, ~600 km from Gildeskål
   *    in Nordland. Rule (2) cannot save that one — there is no Mevika kommune
   *    — so the type is excluded instead. Measured cost on the live cohort:
   *    ZERO. Not one of the 183 tokens resolves to a Boligfelt (the 18
   *    uncorroborated MINOR hits are 17 × «Bygdelag (bygd)» + 1 × «Tettsteddel»).
   *
   * RESIDUAL RISK, STATED RATHER THAN PAPERED OVER: a tier-3/tier-4 hit with no
   * same-named kommune is still only hamlet-scale evidence, and nothing
   * available at lookup time distinguishes a correct «Flåm» from a hypothetical
   * wrong one. What IS bounded is the claim we then make: the worker's
   * precisionForPlaceType() tags every non-MAJOR hit 'kommune', the coarsest
   * tier, which the honesty rule renders without any km figure.
   */
  async geocodePlaceForBackfill(placeName: string): Promise<GeoResult | null> {
    const key = (placeName || "").toLowerCase().trim();
    if (!key || key.length < 2) return null;
    if (backfillGeoCache.has(key)) return backfillGeoCache.get(key) || null;

    let result: GeoResult | null = null;

    // Curated major-city table: static, hand-maintained, no fuzzy matching.
    // Safe, and it is why «Bergen»/«Stavanger»/«Alta» cost no request at all.
    const hardcoded = MAJOR_CITIES[key];
    if (hardcoded) {
      result = {
        lat: hardcoded.lat, lng: hardcoded.lng, name: placeName,
        radiusKm: hardcoded.radius, source: "hardcoded",
        // The curated table carries no navneobjekttype, but the worker's
        // precisionForPlaceType() needs one to decide what we may CLAIM — and
        // defaulting it to "unknown" would have silently demoted every major
        // city to the kommune tier (caught by the Fase-1a suite's w9, which
        // asserts Vadsø lands at 'city').
        //
        // The table's own documented radius heuristic separates the two kinds
        // cleanly: "storby 25-30 km, medium 20-25 km, tettsted 15-20 km,
        // region/dal 40-60 km, fylke 80-120 km". Everything at or above 50 km
        // is a region or fylke — hallingdal, setesdal, lofoten, vesterålen and
        // the eleven fylke entries, verified by enumerating all 184 keys. The
        // single value in between is Bodø at 40, which is a by, so the cut sits
        // at 50 rather than 40.
        placeType: hardcoded.radius < CURATED_REGION_MIN_RADIUS_KM ? "By" : "Landskapsområde",
      };
    } else {
      // NOTE the absence of a lookupInDatabase() step — see (1).
      result = await this.lookupKartverket(key);

      if (result && (result.placeType || "").toLowerCase().trim() === "boligfelt") {
        result = null;                                                    // (3)
      } else if (result && placeTypeTier(result.placeType) >= 2) {
        const kommune = await this.lookupKommuneinfo(key);                // (2)
        if (kommune) result = kommune;
      }

      // Unchanged fallback: Stedsnavn had nothing acceptable at all.
      if (!result) result = await this.lookupKommuneinfo(key);
    }

    if (backfillGeoCache.size >= CACHE_MAX) {
      const firstKey = backfillGeoCache.keys().next().value;
      if (firstKey) backfillGeoCache.delete(firstKey);
    }
    backfillGeoCache.set(key, result);
    return result;
  }

  /**
   * Resolve a KOMMUNE (municipality) to its official representative point.
   *
   * dev-request 2026-07-25 fix 0a. The experiences geocode worker used to call
   * geocode() for this, which meant a kommune name was resolved by Kartverket
   * Stedsnavn's fuzzy free-text search. For «Flakstad» that returned the
   * Navnegard «Flagstad» at Hamar (60.81836, 11.10518) — so every experience
   * in Flakstad kommune (Lofoten) was stored at Hamar, and OpplevAgent's
   * discover_experiences at Elverum reported «Nusfjord Arctic Resort» as
   * 26.2 km away when it is 788 km away.
   *
   * This goes to Kartverket's Kommuneinfo register instead, which only knows
   * about kommuner — a name that is not a kommune simply 404s. Prefers the
   * kommunenummer when the caller has one (experience_providers already
   * stores it), because that is exact and immune to name changes/aliases.
   */
  async geocodeKommune(kommuneName: string | null | undefined, kommunenummer?: string | null): Promise<GeoResult | null> {
    const nr = (kommunenummer || "").trim();
    const name = (kommuneName || "").trim();
    if (!nr && name.length < 2) return null;

    const key = nr ? `kommunenr:${nr}` : `kommune:${name.toLowerCase()}`;
    if (geoCache.has(key)) return this.cacheGet(key);

    let result: GeoResult | null = null;
    if (/^\d{4}$/.test(nr)) result = await this.lookupKommuneinfoByNumber(nr);
    if (!result && name) result = await this.lookupKommuneinfo(name);
    // The bundled register, by the number when there is one: exact, and no network.
    if (!result) {
      const official = kommunePoint(nr, name);
      if (official) result = { lat: official.lat, lng: official.lng, name: official.name, radiusKm: official.radiusKm, source: "register" };
    }
    // Last resort: the generic geocoder (hardcoded table / agents DB / the
    // now-strict Stedsnavn lookup). Deliberately AFTER the kommune register
    // so a real kommune can never lose to a same-named farm again.
    // Never for a name two kommuner share: geocode() answers with the larger.
    if (!result && name && !isSharedKommuneName(name)) result = await this.geocode(name);

    this.cacheResult(key, result);
    return result;
  }

  /**
   * Resolve a PLACE NAME (not a street address) to coordinates, scoped to a
   * kommune we already know the row belongs to — the middle tier between
   * geocode()'s unscoped free-text search and geocodeKommune()'s coarse
   * whole-municipality centroid.
   *
   * dev-request 2026-09-09-opplevagent-stedsetikett-poststed-og-
   * kommunesentroide-kart, Skive 2. Some gårdssalg addresses are a bare place
   * name with no house number ("Innset" — a real place in Rennebu kommune) —
   * geocodeOne()'s Kartverket adresse-API ladder can never place those (there
   * is no house number to query), and the existing fallback straight to
   * geocodeKommune()'s municipality centroid can land many km from the real
   * place. This asks Kartverket's Stedsnavn API for the place NAME, scoped to
   * the kommune, so "Innset" resolves to the actual hamlet instead of all of
   * Rennebu.
   *
   * QUERY PARAM, VERIFIED LIVE (2026-09-09): the spec that generated this
   * method named the filter param `kommunenummer`. Checked against
   * ws.geonorge.no/stedsnavn/v1/openapi.json — the real, documented filter is
   * `knr` ("Søk innenfor en kommune ved å skrive inn kommunenummeret").
   * Confirmed live: `sok=Innset&knr=5022` narrows Kartverket's 8 national
   * "Innset" hits down to the 2 actually in Rennebu (5022); appending
   * `&kommunenummer=5022` instead changes nothing — the API silently ignores
   * unknown query params rather than erroring, so this would have shipped as
   * a silent no-op if taken on faith. `knr` is used below.
   *
   * CORROBORATION — same "never an uncorroborated guess" discipline
   * geocodeKommune()'s own doc comment explains (the Flakstad incident: a
   * fuzzy free-text kommune lookup returned a same-named farm near Hamar
   * instead of Flakstad kommune in Lofoten, 780 km off). A `knr`-filtered hit
   * is corroborated BY CONSTRUCTION — Kartverket itself restricted the result
   * set to that one kommune. When we have no kommunenummer, or the filtered
   * query came back with no ACCEPTABLE hit (empty, or every hit rejected by
   * the type/name filter below), we fall back to the same unfiltered
   * free-text search geocode()/geocodeKommune() use, and this method
   * corroborates it ITSELF: at least one of the hit's `kommuner[]` entries
   * must match the given kommunenummer or kommuneNavn (case-insensitive).
   * With neither a number nor a name to corroborate against, this refuses to
   * guess and returns null without making a request.
   *
   * TYPE/NAME FILTER — reuses the exact same navneobjekttype tier ladder and
   * name-similarity guard as lookupKartverket() (PLACE_TYPE_TIERS /
   * nameMatchesQuery(), via the shared pickBestStedsnavnHit() helper) — a
   * kommune scope narrows the candidate set, it does not loosen what counts
   * as an acceptable match.
   */
  async geocodeStedInKommune(
    stedNavn: string | null | undefined,
    kommunenummer?: string | null,
    kommuneNavn?: string | null,
  ): Promise<GeoResult | null> {
    const sted = (stedNavn || "").trim();
    if (!sted || sted.length < 2) return null;

    const nr = (kommunenummer || "").trim();
    const kName = (kommuneNavn || "").trim();
    // No corroboration possible at all (Flakstad discipline) — never guess.
    if (!nr && !kName) return null;

    const key = `sted:${nr || kName.toLowerCase()}:${sted.toLowerCase()}`;
    if (geoCache.has(key)) return this.cacheGet(key);

    let result: GeoResult | null = null;
    try {
      if (/^\d{4}$/.test(nr)) {
        const filteredHits = await this.fetchStedsnavnHits(sted, nr);
        const best = filteredHits.length > 0 ? this.pickBestStedsnavnHit(filteredHits, sted) : null;
        if (best) result = this.stedsnavnHitToGeoResult(best, sted);
      }
      if (!result) {
        // No usable kommunenummer, or the filtered search had nothing
        // acceptable — fall back to the unfiltered search and corroborate
        // ourselves against whichever of kommunenummer/kommuneNavn we have.
        const hits = await this.fetchStedsnavnHits(sted);
        const best = hits.length > 0
          ? this.pickBestStedsnavnHit(hits, sted, (n) => this.stedKommuneMatches(n, nr, kName))
          : null;
        if (best) result = this.stedsnavnHitToGeoResult(best, sted);
      }
    } catch (err) {
      console.error(`[geocoding] geocodeStedInKommune failed for "${sted}":`, err);
      result = null;
    }

    this.cacheResult(key, result);
    return result;
  }

  /**
   * Extract location words from a search query and try to geocode them.
   * Returns the first successful geocode result.
   * Tries multi-word combos first ("mo i rana"), then single words.
   * Slice I-W4: a filler word alone («Finnes», «nå») is tried only right
   * after a place preposition («i Finnes») or as the whole search.
   */
  async extractAndGeocode(query: string): Promise<GeoResult | null> {
    // A fylke, a part of the country or a district is no point to look up.
    const area = searchAreaIn(query);
    if (area) return { ...area, source: "hardcoded" };
    // «egg i Sandvika, Bærum», «honning Os i Østerdalen»: the text says which.
    const start = query.split(/\s+/, MAX_GEOCODE_WORDS + 1).slice(0, MAX_GEOCODE_WORDS).join(" ").slice(0, MAX_GEOCODE_WORDS * MAX_NAME_CHARS);
    const settled = settledPlaceIn(start);
    if (settled) return officialResult(settled);

    const q = query.toLowerCase().replace(/[?!.,]/g, "").trim();

    // Common Norwegian prepositions and food terms to skip
    const skipWords = new Set([
      "i", "på", "fra", "nær", "ved", "hos", "til", "og", "eller", "med",
      "fersk", "ferske", "økologisk", "økologiske", "lokal", "lokale",
      "billig", "billige", "god", "gode", "beste", "best",
      "hvor", "finner", "jeg", "kan", "kjøpe", "finne", "selger",
      "grønnsaker", "grønt", "frukt", "bær", "kjøtt", "fisk", "brød",
      "meieri", "ost", "melk", "egg", "honning", "urter", "sjømat",
      "poteter", "potet", "gulrøtter", "gulrot", "tomat", "tomater",
      "epler", "eple", "pærer", "jordbær", "blåbær", "bringebær",
      "lam", "kylling", "svin", "storfe", "laks", "torsk", "reker",
      "lefse", "boller", "grovbrød", "surdeig", "smør", "yoghurt",
      "løk", "kål", "agurk", "paprika", "spinat", "salat",
      "mat", "butikk", "butikker", "marked", "gård", "gårdsbutikk",
      "produsent", "produsenter", "bonde", "bonden", "selge", "selges",
      // dev-request 2026-07-25 fix 0c — product words that are ALSO
      // registered Norwegian place names. «blåskjell» is a Fritidsbolig in
      // Larvik; the strict navneobjekttype filter in lookupKartverket()
      // already rejects it, but skipping them here means we never spend an
      // HTTP round-trip on a word that is obviously food in the first place.
      "blåskjell", "skjell", "kamskjell", "østers", "hummer", "krabbe",
      "sopp", "vilt", "geit", "gris", "kalv", "sau", "and", "elg",
      "spekemat", "pølser", "pølse", "syltetøy", "saft", "most", "cider",
      "sider", "øl", "vin", "mjød", "gårdsutsalg", "gårdssalg", "reko",
    ]);

    // «egg i Leirvik på Stord», «Ask i Gjerdrum»: the register has another place with the name, or none.
    // Side by side («Ask Gjerdrum») the text may name two places, so then only when there is one with the name there.
    const inAreas = namesInAreas(start, (w) => skipWords.has(w) || FILLER_WORDS.has(w)).filter((p) => !p.sideBySide || !MAJOR_CITIES[p.name]);
    for (const { name, area: inside, sideBySide } of inAreas.slice(0, 2)) {
      const there = await this.lookupInArea(name, [inside], sideBySide);
      if (there) return there;
    }

    // Slice I-Y2: the first MAX_GEOCODE_WORDS words (see there).
    // Slice I-W4: and which of them are filler words that name no place where
    // they stand (isFillerNoPlaceAt, search-intent/rfb-filler-words.ts).
    // Kartverket knows «Finnes» as a village, so «Finnes det kransekake»
    // searched 15 km around it, and «… i Bærum» never reached Bærum. Read on
    // every word of the search, also the «i» that `words` leaves out.
    const tokens = q.split(/\s+/);
    const words: string[] = [];
    const noPlace = new Set<number>();
    for (let i = 0; i < tokens.length && words.length < MAX_GEOCODE_WORDS; i++) {
      if (tokens[i].length < 2) continue;
      // A number in a search is a price or a year («2000 kr»); a postal code is one in a place field, or as the whole search.
      if (isFillerNoPlaceAt(tokens, i) || isLooseSpelling(tokens[i], tokens[i - 1]) || (/^\d+$/.test(tokens[i]) && tokens.length > 1)) noPlace.add(words.length);
      words.push(tokens[i]);
    }
    const isNumber = (w: string) => /^\d+$/.test(w);

    // A part of a town, or a name only Kartverket or a producer's town knows, is
    // where to search only when the text names no official place far from it:
    // «Bjørndal Oppdal» is Oppdal, «Solsiden Oslo» Oslo, «Fjellgård Sandvika» Sandvika.
    // The name's own words are no other place: «Ny-Ålesund» is not Ålesund, «Ytre Sula» not Sula.
    // A place with «i» before it gives way only to another one with it: «egg i Dale, sender til Oslo» is Dale. And a
    // farm only to a larger place than its name is: «Færøy Gard Florø» is Florø, «Trondheim gårdsbutikk sylte» Trondheim.
    const spaced = (s: string) => ` ${s.replace(/[\s-]+/g, " ")} `;
    const isPartOf = (name: string, phrase: string) => spaced(phrase) !== spaced(name) && spaced(phrase).includes(spaced(name));
    const isLooseAt = (name: string) => isLooseSpelling(name, tokens[tokens.indexOf(name) - 1]);
    const isAfterPreposition = (name: string) => PLACE_PREPOSITIONS.has(tokens[tokens.indexOf(name.split(" ")[0]) - 1] ?? "");
    const addressesOf = (name: string) => placePoint(name)?.addresses ?? 0;
    const unlessElsewhere = async (phrase: string, part: GeoResult): Promise<GeoResult> => {
      const isFarm = FARM_WORDS.has(tokens[tokens.indexOf(phrase.split(" ").pop()!) + 1]);
      const isTownPart = isOnlyTownPart(phrase), isOfficial = part.source !== "kartverket" && part.source !== "database";
      if (!isTownPart && !isFarm && isOfficial) return part;
      const givesWayTo = (name: string) => isTownPart
        || ((!isFarm || !isOfficial || addressesOf(name) > addressesOf(phrase)) && (isFarm || !isAfterPreposition(phrase) || isAfterPreposition(name)));
      for (const name of officialPlacesIn(tokens.slice(0, MAX_GEOCODE_WORDS).join(" ")).filter((n) => !n.split(" ").every((w) => skipWords.has(w)) && !isPartOf(n, phrase) && !isLooseAt(n) && givesWayTo(n)).slice(0, 3)) {
        const town = await this.geocode(name);
        if (town && haversineDistanceKm(part.lat, part.lng, town.lat, town.lng) > OTHER_TOWN_KM) return town;
      }
      return part;
    };

    // Try 3-word combos first (e.g. "mo i rana")
    for (let i = 0; i < words.length - 2; i++) {
      const combo = words.slice(i, i + 3).join(" ");
      if (!words.slice(i, i + 3).every(w => skipWords.has(w)) && !words.slice(i, i + 3).some(isNumber)) {
        const result = await this.geocode(combo);
        if (result) return unlessElsewhere(combo, result);
      }
    }

    // Try 2-word combos (e.g. "oslo sentrum", "kristiansand s")
    for (let i = 0; i < words.length - 1; i++) {
      const combo = words[i] + " " + words[i + 1];
      if ((!skipWords.has(words[i]) || !skipWords.has(words[i + 1])) && !isNumber(words[i]) && !isNumber(words[i + 1])) {
        const result = await this.geocode(combo);
        if (result) return unlessElsewhere(combo, result);
      }
    }

    // Try single words (skip known food/preposition terms, and slice I-W4's
    // filler words above; the runs of two and three words are tried as
    // before, since Kartverket takes a run only by its full official name)
    for (let i = 0; i < words.length; i++) {
      if (skipWords.has(words[i]) || noPlace.has(i)) continue;
      const result = await this.geocode(words[i]);
      if (result) return unlessElsewhere(words[i], result);
    }

    return null;
  }

  // ── Private helpers ──

  /** The hardcoded cities, the register of official places, then the districts («Toten»). */
  private lookupKnown(placeName: string, key: string): GeoResult | null {
    const city = MAJOR_CITIES[key];
    if (city) return { lat: city.lat, lng: city.lng, name: placeName, radiusKm: city.radius, source: "hardcoded" };
    const official = placePoint(placeName);
    if (official) return officialResult(official);
    const district = searchDistrict(placeName);
    // «Sandvika Norway», without a comma
    if (!district && /\s(?:norge|noreg|norway)$/.test(key)) return this.lookupKnown(placeName.trim().replace(/\s+\S+$/, ""), key.replace(/\s+\S+$/, ""));
    return district && { lat: district.lat, lng: district.lng, name: district.name, radiusKm: district.radiusKm, source: "hardcoded" };
  }

  /**
   * A place name with its area behind it («Sandvika, Bærum»). The official
   * place in that area, else the name as it is looked up alone when it lies
   * there, else Kartverket's place in that kommune, else the area itself:
   * right part of the country, where the name alone could be anywhere.
   * `onlyThere`: null when no place with the name is found in the area.
   */
  private async lookupInArea(name: string, areas: readonly string[], onlyThere = false): Promise<GeoResult | null> {
    const area = areas.length > 0 ? placeAreaIn(areas.join(", ")) : null;
    const named = area && placePoint(name, area);
    if (named) return officialResult(named, name);
    const around = areas.length > 0 ? await this.geocode(areas[0]) : null;
    // «Storgata 1, 1337 Sandvika»: a street, not a place name.
    if (around && /\d/.test(name)) return around;
    if (!area) {
      const near = around && placePointWithin(name, around);
      if (near || onlyThere) return near && officialResult(near, name);
      return (await this.geocode(name)) ?? around;
    }
    // A part of a town in MAJOR_CITIES: «Grünerløkka, Oslo».
    const known = this.lookupKnown(name, name.toLowerCase());
    if (known && around && haversineDistanceKm(known.lat, known.lng, around.lat, around.lng) < OTHER_TOWN_KM) return known;
    for (const kommunenummer of [...area.kommunenumre].slice(0, MAX_AREA_LOOKUPS)) {
      const there = await this.geocodeStedInKommune(name, kommunenummer);
      if (there) return there;
    }
    return onlyThere ? null : around;
  }

  private lookupInDatabase(key: string): GeoResult | null {
    try {
      const db = getDb();
      // The answer is one producer's position (GET /api/marketplace/geocode shows it): coarse when that producer hides its address.
      const [row] = withPublicPositions(db.prepare(
        "SELECT id, lat, lng, city FROM agents WHERE LOWER(city) = ? AND lat IS NOT NULL AND lng IS NOT NULL LIMIT 1"
      ).all(key) as Array<{ id: string; lat: number; lng: number; city: string }>, (r) => r.id);

      if (row) {
        return {
          lat: row.lat,
          lng: row.lng,
          name: row.city,
          radiusKm: 30,
          source: "database",
        };
      }
    } catch { /* DB not ready yet */ }
    return null;
  }

  private async lookupKartverket(placeName: string): Promise<GeoResult | null> {
    try {
      const navn = await this.fetchStedsnavnHits(placeName);
      if (navn.length === 0) return null;

      // NO navn[0] fallback — an unrecognised type means "we do not know
      // where this is", which is strictly better than a confident wrong point.
      const best = this.pickBestStedsnavnHit(navn, placeName);
      if (!best) {
        const rejected = navn
          .map((n: any) => `${officialNames(n)[0] || "?"}[${n?.navneobjekttype || "?"}]`)
          .join(", ");
        console.log(`[geocoding] rejected low-confidence Kartverket match for "${placeName}" (candidates: ${rejected || "none"})`);
        return null;
      }

      return this.stedsnavnHitToGeoResult(best, placeName);
    } catch (err) {
      // Network error or timeout — fail gracefully
      console.error(`[geocoding] Kartverket lookup failed for "${placeName}":`, err);
      return null;
    }
  }

  /**
   * Raw Stedsnavn `/sted` search — shared by lookupKartverket() and
   * geocodeStedInKommune(). `knr` (verified live 2026-09-09 against
   * ws.geonorge.no/stedsnavn/v1/openapi.json — the real Kartverket filter
   * param name, NOT `kommunenummer`) scopes the search server-side to one
   * kommune when given. treffPerSide=10, not the default 3: the acceptable
   * place type is often ranked below several farms/cabins sharing the name
   * (measured: «Bømlo» has the Kommune at hit #3, «Dønna» the Poststed at
   * #4) — looking at only 3 hits would reject genuine places.
   */
  private async fetchStedsnavnHits(placeName: string, knr?: string | null): Promise<any[]> {
    let url = `https://ws.geonorge.no/stedsnavn/v1/sted?sok=${encodeURIComponent(placeName)}&treffPerSide=10&utkoordsys=4258`;
    if (knr) url += `&knr=${encodeURIComponent(knr)}`;
    const data: any = await this.getJson(url);
    return Array.isArray(data?.navn) ? data.navn : [];
  }

  /**
   * Tier order: town/city > administrative area > named region > hamlet
   * (PLACE_TYPE_TIERS), name-matched (nameMatchesQuery — the Flakstad/Tingnes
   * name-similarity guard), and — when the caller passes one — corroborated
   * against a known kommune. Earlier tiers win outright; the first tier with
   * ANY qualifying hit stops the search. Returns the raw Stedsnavn record
   * (not a GeoResult) so callers needing a different corroboration/`knr`
   * strategy (geocodeStedInKommune()) can still share this ladder.
   */
  private pickBestStedsnavnHit(
    navn: any[],
    placeName: string,
    corroborate?: (n: any) => boolean,
  ): any | null {
    const hasPoint = (n: any) =>
      n?.representasjonspunkt && n.representasjonspunkt.nord != null && n.representasjonspunkt.øst != null;
    const typeOf = (n: any) => (n?.navneobjekttype || "").toLowerCase().trim();
    const pick = (allowed: ReadonlySet<string>) =>
      navn.find((n: any) =>
        hasPoint(n) && allowed.has(typeOf(n)) && nameMatchesQuery(n, placeName) && (!corroborate || corroborate(n)));

    for (const tier of PLACE_TYPE_TIERS) {
      const best = pick(tier);
      if (best) return best;
    }
    return null;
  }

  /** A raw Stedsnavn hit → the service's common GeoResult shape. */
  private stedsnavnHitToGeoResult(n: any, placeName: string): GeoResult {
    const punkt = n.representasjonspunkt;
    return {
      lat: punkt.nord,
      lng: punkt.øst,
      name: officialNames(n)[0] || placeName,
      radiusKm: radiusForType(n.navneobjekttype || ""),
      source: "kartverket",
      placeType: n.navneobjekttype || undefined,
    };
  }

  /**
   * geocodeStedInKommune()'s own corroboration check: does this Stedsnavn
   * hit's `kommuner[]` list (Kartverket's own "which municipalities is this
   * place in" field) include the kommune we already know the row belongs to?
   * Matches by kommunenummer (exact) or kommunenavn (case-insensitive) —
   * whichever the caller supplied. Neither supplied → no match, same fail-
   * closed direction as geocodeKommune()'s ambiguity refusal.
   */
  private stedKommuneMatches(n: any, kommunenummer: string, kommuneNavn: string): boolean {
    const list: any[] = Array.isArray(n?.kommuner) ? n.kommuner : [];
    const kn = kommuneNavn.toLowerCase();
    return list.some((k: any) => {
      const kNr = String(k?.kommunenummer || "").trim();
      const kNavn = (k?.kommunenavn || "").toLowerCase().trim();
      return (!!kommunenummer && kNr === kommunenummer) || (!!kn && kNavn === kn);
    });
  }

  // ── Kartverket Kommuneinfo (the kommune register) ────────────────
  // https://ws.geonorge.no/kommuneinfo/v1/ — free, no API key, CC BY 4.0,
  // same terms as Stedsnavn. `punktIOmrade` is the kommune's official
  // representative point; `avgrensningsboks` its bounding box, which gives a
  // far better search radius than a flat 30 km (Flakstad ≈ 30 km, Oslo ≈ 12).
  // A name that is not a kommune returns HTTP 404, so there is no fuzzy
  // false-positive class here at all.

  private async lookupKommuneinfo(name: string): Promise<GeoResult | null> {
    try {
      const url = `https://ws.geonorge.no/kommuneinfo/v1/sok?knavn=${encodeURIComponent(name)}&utkoordsys=4258`;
      const data: any = await this.getJson(url);
      const list: any[] = Array.isArray(data?.kommuner) ? data.kommuner : [];
      if (list.length === 0) return null;

      // Ambiguity must be REFUSED, not silently resolved to list[0] (review
      // follow-up, item 4). Norway has genuinely duplicated kommune names, and
      // the register returns them all — measured 2026-07-25:
      //   «Herøy» → 1818 Nordland (66.133, 11.606) AND 1515 Møre og Romsdal
      //             (62.439, 5.293)  — ~450 km apart
      //   «Våler» → 3419 Innlandet  AND 3114 Østfold — ~150 km apart
      // The previous code ran the exact-name search BEFORE the "only one hit"
      // guard, so `exact` found the first of the two and returned it with full
      // confidence — the same class of bug as 0a, one layer down. There is no
      // honest way to choose between two kommuner with the same name, so we
      // return null and let the caller be honest about having no geo. Callers
      // that DO know which one (experience_providers.kommunenummer) go through
      // lookupKommuneinfoByNumber(), which is exact and unaffected.
      const norm = (s: string) => (s || "").toLowerCase().normalize("NFC").trim();
      const target = norm(name);
      const isExact = (k: any) =>
        norm(k.kommunenavn) === target ||
        norm(k.kommunenavnNorsk) === target ||
        (Array.isArray(k.gyldigeNavn) && k.gyldigeNavn.some((g: any) => g?.navn && norm(g.navn) === target));

      const exact = list.filter(isExact);
      if (exact.length > 1 || (exact.length === 0 && list.length > 1)) {
        const which = list.map((k) => `${k.kommunenavn} ${k.kommunenummer}`).join(" / ");
        console.log(`[geocoding] refusing ambiguous kommune name "${name}" — ${list.length} candidates: ${which}`);
        return null;
      }
      const hit = exact[0] || (list.length === 1 ? list[0] : null);
      return hit ? this.kommuneToGeoResult(hit, name) : null;
    } catch (err) {
      console.error(`[geocoding] Kommuneinfo lookup failed for "${name}":`, err);
      return null;
    }
  }

  private async lookupKommuneinfoByNumber(kommunenummer: string): Promise<GeoResult | null> {
    try {
      const url = `https://ws.geonorge.no/kommuneinfo/v1/kommuner/${encodeURIComponent(kommunenummer)}?utkoordsys=4258`;
      const data: any = await this.getJson(url);
      return data ? this.kommuneToGeoResult(data, kommunenummer) : null;
    } catch (err) {
      console.error(`[geocoding] Kommuneinfo lookup failed for kommunenummer ${kommunenummer}:`, err);
      return null;
    }
  }

  private kommuneToGeoResult(k: any, fallbackName: string): GeoResult | null {
    const coords = k?.punktIOmrade?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) return null;
    const lng = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return {
      lat,
      lng,
      name: k.kommunenavnNorsk || k.kommunenavn || fallbackName,
      radiusKm: radiusFromBoundingBox(k?.avgrensningsboks, lat),
      source: "kommuneinfo",
      placeType: "Kommune",
    };
  }

  /** Shared GET+JSON with the existing 3s abort budget. Non-2xx (incl. Kommuneinfo's 404-on-no-match) → null. */
  private async getJson(url: string): Promise<any | null> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000); // 3s timeout
    try {
      const response = await fetchImpl(url, {
        signal: controller.signal,
        headers: { "Accept": "application/json" },
      });
      if (!response.ok) return null;
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  /** A cached answer (the caller checked geoCache.has), now the most recently used entry. */
  private cacheGet(key: string): GeoResult | null {
    const result = geoCache.get(key) ?? null;
    geoCache.delete(key);
    geoCache.set(key, result);
    return result;
  }

  private cacheResult(key: string, result: GeoResult | null): void {
    // Evict the least recently used entry if the cache is full (cacheGet
    // moves a hit to the end, so the first key is that entry).
    if (!geoCache.has(key) && geoCache.size >= CACHE_MAX) {
      const firstKey = geoCache.keys().next().value;
      if (firstKey !== undefined) geoCache.delete(firstKey);
    }
    geoCache.delete(key);
    geoCache.set(key, result);
  }
}

export const geocodingService = new GeocodingService();
