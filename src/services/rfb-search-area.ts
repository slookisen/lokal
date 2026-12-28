/**
 * rfb-search-area.ts — the areas a food search can name: a fylke (also an old
 * one), a part of the country, or a district.
 *
 * A2A dev-request 2026-12-25-rfb-fylke-fra-postregisteret-og-fylkessok. A place
 * in a search was always a point and a radius. For a fylke that is wrong:
 * measured 2026-12-25, «Vestfold» gave 72 of its 74 producers and 282 from
 * other fylker, «Østfold» 84 and 260, «Buskerud» was no place at all and
 * «Oppland» a village in Trøndelag. A part of the country gave nothing.
 *
 * A fylke is now the producers in that fylke, by the rule of the fylke pages
 * (services/producer-fylke.ts), and a district is a circle
 * (config/rfb-search-districts.ts). geocodingService.extractAndGeocode(), which
 * every search surface reads a text's place with, asks searchAreaIn() first.
 *
 * Pure: static tables, no DB, no I/O.
 */

import { NORWEGIAN_SEARCH_AREAS } from "../config/norway-search-areas";
import { RFB_SEARCH_DISTRICTS, RFB_TOWN_PARTS, type RfbSearchDistrict } from "../config/rfb-search-districts";
import { FYLKE_BOUNDS } from "./fylke-bounds";
import { officialPoststedFylker } from "./norway-postnummer";
import {
  buildNorwegianGazetteer, detectPlaces, mergedFylkeParts, placeKey, tokenize, type PlaceGazetteer,
} from "./search-intent/norwegian-query";
import { FILLER_WORDS } from "./search-intent/rfb-filler-words";

export interface SearchAreaHit {
  /** The name to show: «Buskerud», «Østlandet», «Toten». */
  name: string;
  lat: number;
  lng: number;
  /** A district: how far to search. A fylke: a circle around all of it, for a map. */
  radiusKm: number;
  /** The fylker the producer must lie in; unset for a district. */
  fylker?: readonly string[];
}

let gazetteer: PlaceGazetteer | null = null;

/** Every place name the food search knows: the official ones, the parts of the country, the districts and the parts of a town. */
export function rfbPlaceGazetteer(): PlaceGazetteer {
  // «Oppland» is the old fylke in a search, not the poststed of that name in Trøndelag.
  return (gazetteer ??= buildNorwegianGazetteer([...officialPoststedFylker().keys()].filter((p) => placeKey(p) !== "oppland"), {
    landsdeler: NORWEGIAN_SEARCH_AREAS.landsdeler,
    byomrader: [...RFB_SEARCH_DISTRICTS, ...RFB_TOWN_PARTS].map((d) => ({ name: d.name, aliases: d.aliases ?? [], places: [d.name], source: "config/rfb-search-districts.ts" })),
  }));
}

const townPartKeys: ReadonlySet<string> = new Set(RFB_TOWN_PARTS.flatMap((d) => [d.name, ...(d.aliases ?? [])].map(placeKey)));

/** True for a part of a town that is no poststed or kommune too: «Tøyen», but not «Heimdal». */
export function isOnlyTownPart(word: string): boolean {
  const k = placeKey(word);
  const g = rfbPlaceGazetteer();
  return townPartKeys.has(k) && !g.poststeder.has(k) && !g.kommuner.has(k);
}

/** A name search for a part of a town looks this far: «Grønland» finds the shops named after it that stand a few km away. */
const TOWN_PART_NAME_KM = 30;

/** The radius of a search around the place its text names; `nameQuery` is the parser's `_nameQuery`. */
export function searchRadiusKm(place: { radiusKm: number }, nameQuery: unknown): number {
  return typeof nameQuery === "string" && nameQuery.split(" ").some(isOnlyTownPart) ? Math.max(place.radiusKm, TOWN_PART_NAME_KM) : place.radiusKm;
}

/** The poststeder and kommuner `text` names, in its order: «Oppdal» in «Bjørndal Oppdal». */
export function officialPlacesIn(text: string): string[] {
  return detectPlaces(tokenize(text), rfbPlaceGazetteer(), { notAlone: FILLER_WORDS })
    .filter((m) => m.kind === "poststed" || m.kind === "kommune").sort((a, b) => a.start - b.start).map((m) => m.phrase);
}

const districtByName: ReadonlyMap<string, RfbSearchDistrict> = new Map(RFB_SEARCH_DISTRICTS.map((d) => [d.name, d]));
const districtByKey: ReadonlyMap<string, RfbSearchDistrict> = new Map(
  RFB_SEARCH_DISTRICTS.flatMap((d) => [d.name, ...(d.aliases ?? [])].map((n) => [placeKey(n), d] as const)));

/** The district called `name` («Toten»), or null. For a place field; searchAreaIn() reads a whole search text. */
export function searchDistrict(name: string): RfbSearchDistrict | null {
  return districtByKey.get(placeKey(name)) ?? null;
}

/** The middle of the fylker, and the radius that holds them all. */
function around(fylker: readonly string[]): { lat: number; lng: number; radiusKm: number } {
  const boxes = fylker.map((f) => FYLKE_BOUNDS[f]);
  const south = Math.min(...boxes.map((b) => b.minLat)), north = Math.max(...boxes.map((b) => b.maxLat));
  const west = Math.min(...boxes.map((b) => b.minLon)), east = Math.max(...boxes.map((b) => b.maxLon));
  const lat = (south + north) / 2;
  const halfHeight = ((north - south) / 2) * 111;
  const halfWidth = ((east - west) / 2) * 111 * Math.cos((south * Math.PI) / 180);
  return { lat, lng: (west + east) / 2, radiusKm: Math.ceil(Math.hypot(halfHeight, halfWidth)) };
}

/**
 * The area `text` names, or null: none, or a town, a part of one, a kommune or
 * a region in it is the closer answer («Hønefoss, Buskerud») and the place
 * lookup decides as before. Several fylker are read together («Agder og Rogaland»); a district
 * goes before a fylke («Toten, Innlandet»).
 */
export function searchAreaIn(text: string): SearchAreaHit | null {
  const fylker: string[] = [];
  const names: string[] = [];
  let district: RfbSearchDistrict | undefined;
  for (const m of detectPlaces(tokenize(text), rfbPlaceGazetteer(), { notAlone: FILLER_WORDS }).sort((a, b) => a.start - b.start)) {
    const own = districtByKey.get(placeKey(m.phrase)) ?? (m.kind === "byomrade" ? districtByName.get(m.name) : undefined);
    if (own) district ??= own;
    else if (m.kind === "fylke" || m.kind === "landsdel") {
      names.push(m.name);
      for (const f of m.kind === "landsdel" ? m.values : mergedFylkeParts(m.name) ?? [m.name]) if (!fylker.includes(f)) fylker.push(f);
    } else return null;
  }
  if (district) return { name: district.name, lat: district.lat, lng: district.lng, radiusKm: district.radiusKm };
  return fylker.length > 0 ? { name: [...new Set(names)].join(" og "), ...around(fylker), fylker } : null;
}
