/**
 * searched-terms-rule.ts: which of a producer's stored search texts may stand
 * as something people asked for.
 *
 * Used by the profile's «Hva folk søker etter» and the owner report's «Dette
 * spurte folk om da de fant deg» (profile-activity-service.ts), so the two
 * follow one rule. Two kinds of text are left out:
 *
 *  1. Text nobody wrote. A click on a category button on a profile page
 *     searches for «<category label in lower case> <city as stored>»
 *     (routes/seo.ts, `kinds`), and a few callers store a fixed phrase. The
 *     same words typed by a person in exactly that form cannot be told from a
 *     click, and are left out too. A button without a city («honning») looks
 *     like any other search and is kept.
 *  2. A search for another place. The producer was only the best answer there
 *     was («reko-ring Rosendal» on a REKO ring in Tønsberg). A place counts as
 *     the producer's own when it is the same poststed or kommune, lies within
 *     NEAR_KM, or is the fylke, part of the country or district it lies in.
 *     Words from the producer's own name are no place («Voss Ysteri»), and a
 *     producer without a known place is not judged.
 *
 * Read only, no network.
 */

import type Database from "better-sqlite3";
import { RFB_SEARCH_DISTRICTS, RFB_TOWN_PARTS } from "../config/rfb-search-districts";
import { findKommune2024Matches } from "./fylke-2024-migration";
import { haversineDistanceKm, isPlausibleNorwayCoord } from "./geo-distance";
import { townPosition } from "./geocoding-service";
import { placeByName, producerPlaceFylke } from "./producer-fylke";
import { officialPlacesIn, rfbPlaceGazetteer } from "./rfb-search-area";
import { detectPlaces, kommunerForPoststed, mergedFylkeParts, placeKey, tokenize, type PlaceMatch } from "./search-intent/norwegian-query";
import { FILLER_WORDS } from "./search-intent/rfb-filler-words";

/** A town this close to the producer is no other place. */
const NEAR_KM = 50;
/** A region («Lofoten») is wide, and its position is one point in it. */
const NEAR_REGION_KM = 100;

/** Phrases our own code or a caller fills in when nobody wrote a question. */
const FIXED_PHRASES: ReadonlySet<string> = new Set(["nærhetssøk", "strukturert søk"]);
/** The label of the category «other»: no goods, alone or next to a place. */
const OTHER_LABELS: ReadonlySet<string> = new Set(["annet", "annat", "other"]);

interface Point { lat: number; lng: number }
interface CityRow { city: string; categories: string | null; lat: number | null; lng: number | null }

const point = (lat: unknown, lng: unknown): Point | null =>
  isPlausibleNorwayCoord(lat as number, lng as number) ? { lat: lat as number, lng: lng as number } : null;

/** Every label a category button can carry, in the three languages of the profile pages. */
function buttonLabels(categories: string | null): string[] {
  let keys: unknown;
  try { keys = JSON.parse(categories ?? "[]"); } catch { return []; }
  if (!Array.isArray(keys)) return [];
  // Loaded when needed, as utils/category-label.ts does: a top-level import would load the page routes everywhere.
  const { catLabel } = require("../routes/seo") as typeof import("../routes/seo");
  return keys.filter((k): k is string => typeof k === "string" && !!k)
    .flatMap((k) => (["no", "en", "sv"] as const).map((lang) => catLabel(k, lang).toLowerCase()));
}

function kommunerOf(place: string): Set<string> {
  const name = place.trim().replace(/\s+kommune$/i, "");
  return new Set([...kommunerForPoststed(name), ...findKommune2024Matches(name).map((r) => r.kommunenummer)]);
}

/**
 * The rule for one producer: true when `term` may be shown as something people
 * asked for. The producers' places are read once, on the first term that needs
 * them.
 */
export function searchedTermRule(db: Database.Database, agentId: string): (term: string) => boolean {
  let rows: CityRow[] | null = null;
  const cityRows = (): CityRow[] => {
    if (rows) return rows;
    try {
      rows = db.prepare("SELECT city, categories, lat, lng FROM agents WHERE city IS NOT NULL AND city != ''").all() as CityRow[];
    } catch {
      rows = []; // a database without the registry: only the fixed phrases are known
    }
    return rows;
  };

  let own: { nameKeys: Set<string>; city: string; at: Point | null; fylke: string | null; kommuner: Set<string> } | null | undefined;
  const producer = () => {
    if (own !== undefined) return own;
    own = null;
    try {
      const a = db.prepare("SELECT name, city, lat, lng FROM agents WHERE id = ?").get(agentId) as
        { name: string | null; city: string | null; lat: number | null; lng: number | null } | undefined;
      const city = (a?.city ?? "").trim();
      const at = point(a?.lat, a?.lng) ?? (city ? townPosition(city) : null);
      if (a && (city || at)) {
        own = { nameKeys: new Set(tokenize(a.name ?? "").map(placeKey)), city, at, fylke: producerPlaceFylke(city, at), 
          // A stored place can name two: «Mjøndalen/Drammen».
          kommuner: new Set([city, ...officialPlacesIn(city)].flatMap((c) => [...kommunerOf(c)])) };
      }
    } catch { /* as above */ }
    return own;
  };

  const isButtonText = (term: string): boolean => {
    for (let i = term.indexOf(" "); i > 0; i = term.indexOf(" ", i + 1)) {
      const label = term.slice(0, i);
      const city = term.slice(i + 1);
      if (cityRows().some((r) => r.city === city && buttonLabels(r.categories).includes(label))) return true;
    }
    return false;
  };

  const isOwnPlace = (m: PlaceMatch): boolean => {
    const p = producer()!;
    const within = (at: Point, km: number) => p.at !== null && haversineDistanceKm(p.at.lat, p.at.lng, at.lat, at.lng) <= km;
    if (m.kind === "fylke" || m.kind === "landsdel") {
      const fylker = m.kind === "landsdel" ? m.values : mergedFylkeParts(m.name) ?? [m.name];
      return p.fylke === null || fylker.includes(p.fylke);
    }
    const key = placeKey(m.phrase);
    const area = [...RFB_SEARCH_DISTRICTS, ...RFB_TOWN_PARTS].find((d) => [d.name, ...(d.aliases ?? [])].some((n) => placeKey(n) === key));
    if (area && within(area, Math.max(area.radiusKm, NEAR_KM))) return true;
    if (m.kind === "region") {
      const at = townPosition(m.name);
      return at !== null && within(at, NEAR_REGION_KM);
    }
    if (key === placeKey(p.city) || [...kommunerOf(m.name)].some((k) => p.kommuner.has(k))) return true;
    // One name can be several places («Sande»): near one of them is enough.
    const town = townPosition(m.name);
    const known = [...(town ? [town] : []), ...cityRows().filter((r) => placeKey(r.city) === key).map((r) => point(r.lat, r.lng)).filter((x): x is Point => x !== null)];
    if (p.at !== null && known.length > 0) return known.some((at) => within(at, NEAR_KM));
    return p.fylke !== null && placeByName(m.name).fylke === p.fylke;
  };

  return (term) => {
    const text = term.trim();
    if (FIXED_PHRASES.has(text.toLowerCase()) || text.includes(" — ")) return false;
    const tokens = tokenize(text);
    const places = detectPlaces(tokens, rfbPlaceGazetteer(), { notAlone: FILLER_WORDS });
    const inPlace = new Set(places.flatMap((m) => Array.from({ length: m.length }, (_, i) => m.start + i)));
    const words = tokens.filter((_, i) => !inPlace.has(i));
    if (words.length > 0 && words.every((w) => OTHER_LABELS.has(w))) return false;
    if (isButtonText(text)) return false;
    const p = places.length > 0 ? producer() : null;
    if (!p) return true;
    const asked = places.filter((m) => !tokenize(m.phrase).every((w) => p.nameKeys.has(placeKey(w))));
    return asked.length === 0 || asked.some(isOwnPlace);
  };
}
