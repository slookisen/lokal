/**
 * norway-place-points.ts — where an official Norwegian place is: every
 * poststed and kommune, from a bundled register.
 *
 * A2A dev-request 2026-12-23-rfb-stedsoppslag-velger-feil-by-ved-like-navn.
 * The place lookup asked Kartverket's place names for everything outside its
 * own table of about 100 towns, and took the first settlement with the name.
 * Several places share a name, so «Sandvika» was Lierne in Trøndelag and
 * «Høvik» was Lier. Measured 2026-12-28 on all 1 834 poststeder: 99 went to
 * the wrong kommune and 408 had no usable answer («Haslum», «Eidsberg»).
 *
 * The point is where people live (the median address), and when a name has
 * several places the one with most addresses is meant, unless the text says
 * which: «Herøy, Nordland», «Os i Østerdalen».
 *
 * Data: src/data/stedspunkt-2026.json, built by scripts/build-stedspunkt.mjs
 * from Kartverket's address register (CC BY 4.0). Pure: no DB, no network.
 */

import * as fs from "fs";
import * as path from "path";
import { findKommune2024Matches, resolveFylke2024 } from "./fylke-2024-migration";
import { haversineDistanceKm } from "./geo-distance";
import { kommuner2024, officialPoststedFylker, officialPoststedKommuner, poststedForPostnummer } from "./norway-postnummer";
import { rfbPlaceGazetteer } from "./rfb-search-area";
import { detectPlaces, mergedFylkeParts, placeKey, tokenize, type PlaceMatch } from "./search-intent/norwegian-query";
import { COUNTRY_WORDS, FILLER_WORDS } from "./search-intent/rfb-filler-words";

export interface PlacePoint {
  /** The name to show: «Sandvika», «Våler i Solør», «Herøy (Nordland)». */
  name: string;
  lat: number;
  lng: number;
  /** How far a search from here should reach. */
  radiusKm: number;
  addresses: number;
  kommunenumre: readonly string[];
  fylker: readonly string[];
}

/** Which of several places with one name: in one of these kommuner or fylker. */
export interface PlaceArea {
  kommunenumre: ReadonlySet<string>;
  fylker: ReadonlySet<string>;
}

const DATA_FILE = path.join(__dirname, "..", "data", "stedspunkt-2026.json");
/** «VÅLER I SOLØR» is a «Våler», «NES PÅ HEDMARKEN» a «Nes». */
const NAME_WITH_AREA = /^(.+?) (?:I|PÅ) .+$/;
/** An ASCII spelling («Baerum» is read by placeKey, «Barum» here) of four letters or more, so «Ås» is never «as». */
const ASCII_MIN_LENGTH = 4;

type Row = [key: string, lat: number, lng: number, radiusKm: number, addresses: number];

let byName: Map<string, PlacePoint[]> | null = null;

const asciiKey = (name: string): string => placeKey(name.toLocaleLowerCase("nb-NO").replace(/ø/g, "o").replace(/å/g, "a"));
const inLowerCase = (name: string): string =>
  name.toLocaleLowerCase("nb-NO").replace(/(^|[\s\-/.(])(?!(?:i|på|og|ved)\s)(\p{L})/gu, (_, before, letter) => before + letter.toLocaleUpperCase("nb-NO"));

function load(): Map<string, PlacePoint[]> {
  const index = new Map<string, PlacePoint[]>();
  let data: { poststeder: Row[]; kommuner: Row[] };
  try {
    data = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  } catch (err) {
    console.error("[norway-place-points] could not read the register:", err);
    return index;
  }
  const add = (key: string, point: PlacePoint) => {
    if (!key) return;
    const there = index.get(key);
    if (!there) index.set(key, [point]);
    else if (!there.includes(point)) there.push(point);
  };
  const named: Array<[string, PlacePoint]> = [];
  const kommuner = new Map<string, PlacePoint & { key: string }>();
  const kommuneName = new Map(kommuner2024().map((k) => [k.kommunenummer, k.kommune]));
  for (const [kommunenummer, lat, lng, radiusKm, addresses] of data.kommuner) {
    const kommune = kommuneName.get(kommunenummer);
    const fylke = resolveFylke2024({ kommunenummer });
    if (!kommune || !("fylke" in fylke)) continue;
    const shared = findKommune2024Matches(kommune).length > 1;
    const point = {
      key: placeKey(kommune), name: shared ? `${kommune} (${fylke.fylke})` : kommune, lat, lng, radiusKm, addresses,
      kommunenumre: [kommunenummer], fylker: [fylke.fylke],
    };
    kommuner.set(kommunenummer, point);
    named.push([kommune, point]);
  }
  const kommunerOf = officialPoststedKommuner(), fylkerOf = officialPoststedFylker();
  for (const [poststed, lat, lng, radiusKm, addresses] of data.poststeder) {
    // «Oppland» in a search is the old fylke, not the poststed (rfb-search-area.ts).
    if (poststed === "OPPLAND") continue;
    const kommunenumre = kommunerOf.get(poststed) ?? [];
    const own = kommunenumre.map((nr) => kommuner.get(nr)).find((k) => k?.key === placeKey(poststed));
    if (own) {
      // The town that gave its kommune its name: one place, and its point is the town («Valle», «Lier»).
      Object.assign(own, { lat, lng, radiusKm: Math.max(radiusKm, own.radiusKm) });
      continue;
    }
    const point: PlacePoint = { name: inLowerCase(poststed), lat, lng, radiusKm, addresses, kommunenumre, fylker: fylkerOf.get(poststed) ?? [] };
    named.push([poststed, point]);
    const base = NAME_WITH_AREA.exec(poststed);
    if (base) named.push([base[1], point]);
  }
  for (const [name, point] of named) add(placeKey(name), point);
  // After every real name, so an ASCII spelling never takes over one.
  const real = new Set(index.keys());
  for (const [name, point] of named) {
    const key = asciiKey(name);
    if (key.length >= ASCII_MIN_LENGTH && !real.has(key)) add(key, point);
  }
  return index;
}

const lies = (p: PlacePoint, area: PlaceArea): boolean =>
  p.kommunenumre.some((nr) => area.kommunenumre.has(nr)) || p.fylker.some((f) => area.fylker.has(f));

/**
 * The official place called `name`, or null. Of several, one in `area` when it
 * is given (null when none is), then the one with most addresses.
 */
export function placePoint(name: string, area?: PlaceArea | null): PlacePoint | null {
  let points = (byName ??= load()).get(placeKey(name)) ?? [];
  if (area) points = points.filter((p) => lies(p, area));
  return points.reduce<PlacePoint | null>((best, p) => (best && best.addresses >= p.addresses ? best : p), null);
}

/** The official place called `name` inside this circle, nearest its middle, or null: «Bø» in «Vesterålen». */
export function placePointWithin(name: string, circle: { lat: number; lng: number; radiusKm: number }): PlacePoint | null {
  const kmFrom = (p: PlacePoint) => haversineDistanceKm(circle.lat, circle.lng, p.lat, p.lng);
  return ((byName ??= load()).get(placeKey(name)) ?? []).filter((p) => kmFrom(p) <= circle.radiusKm)
    .reduce<PlacePoint | null>((best, p) => (best && kmFrom(best) <= kmFrom(p) ? best : p), null);
}

const placesIn = (text: string): PlaceMatch[] =>
  detectPlaces(tokenize(text), rfbPlaceGazetteer(), { notAlone: FILLER_WORDS }).sort((a, b) => a.start - b.start);

function areaOf(matches: readonly PlaceMatch[]): PlaceArea | null {
  const kommunenumre = new Set<string>(), fylker = new Set<string>();
  for (const m of matches) {
    if (m.kind === "fylke") for (const f of mergedFylkeParts(m.name) ?? [m.name]) fylker.add(f);
    else if (m.kind === "landsdel") for (const f of m.values) fylker.add(f);
    else if (m.kind === "kommune" || m.kind === "poststed") {
      for (const p of (byName ??= load()).get(placeKey(m.phrase)) ?? []) for (const nr of p.kommunenumre) kommunenumre.add(nr);
    }
  }
  return kommunenumre.size + fylker.size > 0 ? { kommunenumre, fylker } : null;
}

/** The kommuner and fylker `text` names («Bærum», «Møre og Romsdal»), or null. */
export function placeAreaIn(text: string): PlaceArea | null {
  return areaOf(placesIn(text));
}

/**
 * The place a search text means when the text itself settles it: a name with
 * its area in it («Os i Østerdalen»), or a place and the kommune or fylke it
 * lies in («egg Sandvika Bærum», «honning Herøy Nordland»). Null when the text
 * names one plain place or none: the lookup word by word decides, as before.
 */
export function settledPlaceIn(text: string): PlacePoint | null {
  const matches = placesIn(text);
  const official = matches.filter((m) => m.kind === "poststed" || m.kind === "kommune");
  const settled = official.flatMap((m) => {
    const area = areaOf(matches.filter((o) => o !== m));
    const point = area && placePoint(m.phrase, area);
    return point ? [point] : [];
  });
  // The smallest of them: «Bærum, Sandvika» is Sandvika too.
  if (settled.length > 0) return settled.reduce((a, b) => (b.addresses < a.addresses ? b : a));
  const long = official.find((m) => /\s(?:i|på)\s/.test(m.phrase));
  return long ? placePoint(long.phrase) : null;
}

/** A place name as it is typed in a place field, taken apart: «1337 Sandvika, Bærum, Norge» is «Sandvika» in «Bærum». */
export function placeNameParts(typed: string): string[] {
  const split = (by: RegExp) => typed.split(by).map((p) => p.trim()).filter((p) => p && !COUNTRY_WORDS.has(p.toLowerCase()));
  const byComma = split(/[,;()/]+/);
  // «Sandvika i Bærum»; a name with «i» in it («Os i Østerdalen») is looked up whole first.
  const parts = byComma.length > 1 ? byComma : split(/[,;()/]+|\si\s/i);
  return parts.map((p) => {
    const withNumber = /^(?:n-?)?(\d{4})(?:\s+(.*))?$/i.exec(p);
    return withNumber ? withNumber[2] || poststedForPostnummer(withNumber[1]) || p : p;
  });
}

/** Test seam: true empties the register, so a test reaches the lookups behind it; false reads it again. */
export function __setPlacePointsEmptyForTesting(empty: boolean): void {
  byName = empty ? new Map() : null;
}
