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
 * which: «Herøy, Nordland», «Os i Østerdalen». A poststed that carries its
 * area in its name does so because the short name is also somewhere else
 * («Leirvik i Sogn», and Leirvik on Stord): when no official place has the
 * short name alone, it is left to the lookups behind this one.
 *
 * Data: src/data/stedspunkt-2026.json, built by scripts/build-stedspunkt.mjs
 * from Kartverket's address register (CC BY 4.0). Pure: no DB, no network.
 */

import * as fs from "fs";
import * as path from "path";
import { findKommune2024Matches, resolveFylke2024 } from "./fylke-2024-migration";
import { haversineDistanceKm } from "./geo-distance";
import { kommuner2024, officialPoststedFylker, officialPoststedKommuner, poststedForPostnummer } from "./norway-postnummer";
import { rfbPlaceGazetteer, searchDistrict } from "./rfb-search-area";
import { detectPlaces, mergedFylkeParts, placeKey, PLACE_PREPOSITIONS, tokenize, type PlaceMatch } from "./search-intent/norwegian-query";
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

/**
 * An ASCII spelling in a search text is this place wherever it stands only for a town this large («tromso»); a smaller
 * one needs a preposition before it («i gala»), for «bones», «gala» and «vale» are words too.
 */
const ASCII_TOWN_ADDRESSES = 4000;
/** A spelling this long is no other word: «kabelvag», «sandnessjoen». */
const LONG_NAME_LENGTH = 7;

type Row = [key: string, lat: number, lng: number, radiusKm: number, addresses: number];

/** One spelling of a place. `words`: how many it is written with. `as`: its name, that name without its area («Våler»), or in ASCII. */
interface Spelling { point: PlacePoint; words: number; as: "name" | "part" | "ascii" }

let byName: Map<string, Spelling[]> | null = null;
let kommuneByNumber = new Map<string, PlacePoint>();

const wordCount = (name: string): number => (name.match(/[\p{L}\p{N}]+/gu) ?? []).length;
/** The spellings of `name`; written with as many words as the place is, so «for de» is not Førde. One word may be all of it («sørvaranger»). */
const spellingsOf = (name: string): Spelling[] => {
  const words = wordCount(name);
  return ((byName ??= load()).get(placeKey(name)) ?? []).filter((s) => words === 1 || s.words === words);
};

const asciiKey = (name: string): string => placeKey(name.toLocaleLowerCase("nb-NO").replace(/ø/g, "o").replace(/å/g, "a"));
const inLowerCase = (name: string): string =>
  name.toLocaleLowerCase("nb-NO").replace(/(^|[\s\-/.(])(?!(?:i|på|og|ved)\s)(\p{L})/gu, (_, before, letter) => before + letter.toLocaleUpperCase("nb-NO"));

function load(): Map<string, Spelling[]> {
  const index = new Map<string, Spelling[]>();
  let data: { poststeder: Row[]; kommuner: Row[] };
  try {
    data = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  } catch (err) {
    console.error("[norway-place-points] could not read the register:", err);
    return index;
  }
  const add = (key: string, spelling: Spelling) => {
    if (!key) return;
    const there = index.get(key);
    if (!there) index.set(key, [spelling]);
    else if (!there.some((s) => s.point === spelling.point && s.words === spelling.words)) there.push(spelling);
  };
  const named: Array<[string, PlacePoint, "name" | "part"]> = [];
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
    named.push([kommune, point, "name"]);
  }
  kommuneByNumber = kommuner;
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
    named.push([poststed, point, "name"]);
    const base = NAME_WITH_AREA.exec(poststed);
    if (base) named.push([base[1], point, "part"]);
  }
  for (const [name, point, as] of named) add(placeKey(name), { point, words: wordCount(name), as });
  // After every real name, so an ASCII spelling never takes over one.
  const real = new Set(index.keys());
  for (const [name, point, as] of named) {
    const key = asciiKey(name);
    if (key.length >= ASCII_MIN_LENGTH && !real.has(key)) add(key, { point, words: wordCount(name), as: as === "part" ? as : "ascii" });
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
  const all = spellingsOf(name), isOfficial = all.some((s) => s.as === "name");
  const points = all.filter((s) => (area ? lies(s.point, area) : isOfficial || s.as !== "part")).map((s) => s.point);
  return points.reduce<PlacePoint | null>((best, p) => (best && best.addresses >= p.addresses ? best : p), null);
}

/** The official place called `name` inside this circle, nearest its middle, or null: «Bø» in «Vesterålen». */
export function placePointWithin(name: string, circle: { lat: number; lng: number; radiusKm: number }): PlacePoint | null {
  const kmFrom = (p: PlacePoint) => haversineDistanceKm(circle.lat, circle.lng, p.lat, p.lng);
  return spellingsOf(name).map((s) => s.point).filter((p) => kmFrom(p) <= circle.radiusKm)
    .reduce<PlacePoint | null>((best, p) => (best && kmFrom(best) <= kmFrom(p) ? best : p), null);
}

/** The kommune with this number (or the only one with this name), or null. */
export function kommunePoint(kommunenummer: string | null | undefined, name?: string | null): PlacePoint | null {
  byName ??= load();
  if (kommunenummer) return kommuneByNumber.get(kommunenummer) ?? null;
  const matches = name ? findKommune2024Matches(name) : [];
  return matches.length === 1 ? kommuneByNumber.get(matches[0].kommunenummer) ?? null : null;
}

/** Is `name` the name of a kommune, in its own spelling? */
export const isKommuneName = (name: string): boolean =>
  spellingsOf(name).some((s) => s.as === "name" && s.point.kommunenumre.some((nr) => kommuneByNumber.get(nr) === s.point));

/** The kommune whose point this is, or null. With its fylke only when another kommune has the same name. */
export function kommuneAtPoint(point: { lat: number; lng: number }): { kommune: string; fylke?: string } | null {
  byName ??= load();
  for (const [nr, p] of kommuneByNumber) {
    if (p.lat !== point.lat || p.lng !== point.lng) continue;
    const kommune = kommuner2024().find((k) => k.kommunenummer === nr)?.kommune;
    if (!kommune) return null;
    return findKommune2024Matches(kommune).length > 1 ? { kommune, fylke: p.fylker[0] } : { kommune };
  }
  return null;
}

/** Is `word`, where it stands in a search text, only a word that is spelled like a place without its æ, ø or å? «beef bones Oslo» */
export function isLooseSpelling(word: string, before: string | undefined): boolean {
  if (word.length >= LONG_NAME_LENGTH || (before !== undefined && PLACE_PREPOSITIONS.has(before))) return false;
  const all = spellingsOf(word);
  return all.length > 0 && all.every((s) => s.as === "ascii" && s.point.addresses < ASCII_TOWN_ADDRESSES);
}

/** Is `name` the name of an official place, with or without its area? */
export const isPlaceName = (name: string): boolean => spellingsOf(name).some((s) => s.as !== "ascii");

const placesIn = (text: string): PlaceMatch[] =>
  detectPlaces(tokenize(text), rfbPlaceGazetteer(), { notAlone: FILLER_WORDS }).sort((a, b) => a.start - b.start);

/** The kommuner and fylker these places are or lie in. `ownNameOnly`: a town that is no kommune's name is no area («Florø»). */
function areaOf(matches: readonly PlaceMatch[], ownNameOnly = false): PlaceArea | null {
  const kommunenumre = new Set<string>(), fylker = new Set<string>();
  for (const m of matches) {
    if (m.kind === "fylke") for (const f of mergedFylkeParts(m.name) ?? [m.name]) fylker.add(f);
    else if (m.kind === "landsdel") for (const f of m.values) fylker.add(f);
    else if (m.kind === "kommune" || m.kind === "poststed") {
      for (const { point } of spellingsOf(m.phrase)) {
        if (!ownNameOnly || point.kommunenumre.some((nr) => kommuneByNumber.get(nr) === point)) for (const nr of point.kommunenumre) kommunenumre.add(nr);
      }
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
  const tokens = tokenize(text);
  const matches = placesIn(text).filter((m) => m.length > 1 || !isLooseSpelling(m.phrase, tokens[m.start - 1]));
  const official = matches.filter((m) => m.kind === "poststed" || m.kind === "kommune");
  const settled = official.flatMap((m) => {
    // «Førde, Florø, Måløy» are three towns, though two of them lie in the same kommune.
    const area = areaOf(matches.filter((o) => o !== m), true);
    const point = area && placePoint(m.phrase, area);
    return point ? [point] : [];
  });
  // The first, and of those in the same kommune the smallest: «Bærum, Sandvika» is Sandvika too, «Bodø og Narvik i Nordland» Bodø.
  if (settled.length > 0) {
    return settled.filter((p) => p === settled[0] || p.kommunenumre.some((nr) => settled[0].kommunenumre.includes(nr)))
      .reduce((a, b) => (b.addresses < a.addresses ? b : a));
  }
  const long = official.find((m) => /\s(?:i|på)\s/.test(m.phrase));
  return long ? placePoint(long.phrase) : null;
}

/** At most this many words of a name before «i Gjerdrum». */
const NAME_IN_AREA_MAX_WORDS = 3;

/**
 * The names a search text puts in an area the register does not have them in: «egg i Leirvik på Stord» is
 * «Leirvik» in «Stord», «Ask i Gjerdrum» «Ask» in «Gjerdrum». Only a name that stands after a place preposition or is
 * an official place's: «honning i Bergen» is no place in Bergen. `sideBySide`: nothing or only a comma stands between
 * them («Ask Gjerdrum», «Oslo, Bergen»), so the text may as well name two places. `isWord`: words that are never a name.
 */
export function namesInAreas(text: string, isWord: (word: string) => boolean): Array<{ name: string; area: string; sideBySide: boolean }> {
  const parts = text.toLowerCase().match(/[\p{L}\p{N}-]+|,/gu) ?? [];
  const pairs: Array<{ name: string; area: string; sideBySide: boolean }> = [];
  for (let k = 1; k < parts.length; k++) {
    const sideBySide = ![",", "i", "på", "in"].includes(parts[k]);
    const behind = parts.slice(sideBySide ? k : k + 1).slice(0, NAME_IN_AREA_MAX_WORDS).join(" ").split(",")[0];
    if (!behind) continue;
    const area = placesIn(behind).find((m) => m.start === 0 && (m.kind === "kommune" || m.kind === "poststed"))?.phrase
      ?? [behind.split(" ").slice(0, 2).join(" "), behind.split(" ")[0]].find((name) => searchDistrict(name));
    if (!area) continue;
    for (let n = Math.min(NAME_IN_AREA_MAX_WORDS, k); n > 0; n--) {
      const words = parts.slice(k - n, k), name = words.join(" ");
      if (words.some((w) => w === "," || PLACE_PREPOSITIONS.has(w)) || words.every((w) => isWord(w) || /^\d+$/.test(w))) continue;
      const before = parts[k - n - 1];
      const afterPreposition = !sideBySide && parts[k] !== "," && before !== undefined && PLACE_PREPOSITIONS.has(before);
      if (!isPlaceName(name) && !afterPreposition) continue;
      // «Mo i Rana», «Søre Osen»: one name.
      if (isPlaceName(parts.slice(k - n, sideBySide ? k : k + 1).concat(area).join(" "))) break;
      pairs.push({ name, area, sideBySide: sideBySide || parts[k] === "," });
      break;
    }
  }
  return pairs;
}

/** A place name as it is typed in a place field, taken apart: «1337 Sandvika, Bærum, Norge» is «Sandvika» in «Bærum». */
export function placeNameParts(typed: string): string[] {
  const split = (by: RegExp) => typed.split(by).map((p) => p.trim()).filter((p) => p && !COUNTRY_WORDS.has(p.toLowerCase()));
  const byComma = split(/[,;()/]+/);
  // «Sandvika i Bærum»; a name with «i» in it («Os i Østerdalen») is looked up whole first.
  const parts = byComma.length > 1 ? byComma : split(/[,;()/]+|\si\s/i);
  return parts.map((p) => {
    const withNumber = /^(?:n-?)?(\d{4})(?:\s+(.*))?$/i.exec(p);
    if (!withNumber) return p;
    const poststed = poststedForPostnummer(withNumber[1]);
    return withNumber[2] || (poststed ? inLowerCase(poststed) : p);
  });
}

/** Test seam: true empties the register, so a test reaches the lookups behind it; false reads it again. */
export function __setPlacePointsEmptyForTesting(empty: boolean): void {
  byName = empty ? new Map() : null;
  kommuneByNumber = new Map();
}
