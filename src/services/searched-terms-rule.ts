/**
 * searched-terms-rule.ts: which of a producer's stored search texts may stand
 * as something people asked for.
 *
 * Used by the profile's «Hva folk søker etter» and the owner report's «Dette
 * spurte folk om da de fant deg» (profile-activity-service.ts), so the two
 * follow one rule. Three kinds of text are left out:
 *
 *  1. Text nobody wrote. A click on a category button on a profile page
 *     searches for «<category label in lower case> <the producer's place>»
 *     (routes/seo.ts, `kinds`); a structured search is stored as its keys
 *     («honey, meat», routes/marketplace.ts); and a few callers store a fixed
 *     phrase. The place is the stored city, or without one the place the
 *     geocoder named. Clicks outlive both: a producer whose place or category
 *     is corrected leaves «herbs Klepp kommune» behind. So a label with a
 *     capitalised place after it is a button's text whoever stands there now.
 *     The same words typed by a person in exactly that form cannot be told
 *     from a click, and are left out too. A button without a city («honning»)
 *     looks like any other search and is kept, and so does a single key («honey»).
 *     Our own examples from the agent cards, tool texts and guides are left out
 *     as well (config/rfb-example-queries.ts): assistants send them back as they are.
 *  2. A search for another place. The producer was only the best answer there
 *     was («reko-ring Rosendal» on a REKO ring in Tønsberg). A place counts as
 *     the producer's own when it is the same poststed or kommune, lies within
 *     NEAR_KM, or is the fylke, part of the country or district it lies in.
 *     A neighbouring fylke stands too, unless all of it is more than NEAR_KM away.
 *     Words from the producer's own name are no place («Voss Ysteri»). Only
 *     what is known counts against a term: when the distance cannot be told,
 *     the term stands, unless the two lie in fylker far from each other.
 *  3. A place or a postal code and nothing more («Hamar», «2316 Hamar»): it
 *     says where, not what anyone asked for. The producer's whole name is a
 *     search for the producer and stands, also when that name is a place (but
 *     not when the name is one of our own examples, as «Bjørndal Gård» is).
 *
 * Read only, no network. Runs on every profile page, over up to 300 terms, so
 * the producers are indexed once per call and each place is judged once.
 */

import type Database from "better-sqlite3";
import { isRfbExampleQuery } from "../config/rfb-example-queries";
import { RFB_SEARCH_DISTRICTS, RFB_TOWN_PARTS } from "../config/rfb-search-districts";
import { findKommune2024Matches } from "./fylke-2024-migration";
import { FYLKE_BOUNDS, type Bounds } from "./fylke-bounds";
import { haversineDistanceKm, isPlausibleNorwayCoord } from "./geo-distance";
import { townPosition } from "./geocoding-service";
import { placeByName, producerPlaceFylke } from "./producer-fylke";
import { officialPlacesIn, rfbPlaceGazetteer } from "./rfb-search-area";
import { detectPlaces, kommunerForPoststed, mergedFylkeParts, PLACE_PREPOSITIONS, placeKey, tokenize, type PlaceMatch } from "./search-intent/norwegian-query";
import { FILLER_WORDS } from "./search-intent/rfb-filler-words";

/** A town this close to the producer is no other place. */
const NEAR_KM = 50;
/** A region («Lofoten») is wide, and its position is one point in it. */
const NEAR_REGION_KM = 100;

/** Phrases our own code or a caller fills in when nobody wrote a question. */
const FIXED_PHRASES: ReadonlySet<string> = new Set(["nærhetssøk", "strukturert søk"]);
/** The label of the category «other»: no goods, alone or next to a place. */
const OTHER_LABELS: ReadonlySet<string> = new Set(["annet", "annat", "other"]);
/** The platform's own categories: each can be a button. */
const CATEGORY_KEYS: ReadonlySet<string> = new Set([
  "vegetables", "fruit", "berries", "dairy", "eggs", "meat", "fish", "bread", "honey", "herbs", "bakery", "beverages", "preserves", "other",
  "reko", "market", "farm-shop", "farm-pickup", "grain", "seafood", "cheese", "mushrooms", "coffee", "chocolate", "cakes", "beer",
]);
/** The category and tag keys a structured search is stored with. */
const STRUCTURED_KEYS: ReadonlySet<string> = new Set([...CATEGORY_KEYS, "organic", "seasonal", "budget", "local", "fresh"]);
/** Goods and everyday words that are place names too: a place only after a preposition («fisk i Ål», not «røkt ål» or «hjemmelaget sylte»). */
const WORD_AND_PLACE: ReadonlySet<string> = new Set([
  "ål", "gran", "sylte", "torsken", "silda", "ask", "selje",
  "sand", "fjell", "fjord", "seter", "dal", "vik", "runde", "marker", "fall",
]);

/** A postal code, or the country («2316 Hamar», «Oslo, Norway»): a place too, which the gazetteer does not have. */
const POSTAL_CODE_OR_COUNTRY = /^(?:\d{4}|norge|noreg|norway)$/;
/** Words that say no more than the place before them («Hamar kommune», «Hamar og Stange»). First in a text, «and» is a duck. */
const AFTER_PLACE: ReadonlySet<string> = new Set(["kommune", "sentrum", "by", "området", "og", "eller", "and", "or"]);

/** Does the text name a place and nothing else? `inPlace`: the tokens that are part of a place name. */
function namesOnlyPlaces(tokens: readonly string[], inPlace: ReadonlySet<number>): boolean {
  const isPlace = (i: number): boolean => inPlace.has(i) || POSTAL_CODE_OR_COUNTRY.test(tokens[i] ?? "");
  // «ved» is firewood as well as a preposition, so «ved Hamar» may ask for goods.
  return tokens.some((_, i) => isPlace(i)) && tokens.every((w, i) => isPlace(i)
    || (AFTER_PLACE.has(w) && isPlace(i - 1)) || (w !== "ved" && PLACE_PREPOSITIONS.has(w) && isPlace(i + 1)));
}

interface Point { lat: number; lng: number }
interface Registry {
  /** a place a button can name -> the categories of its producers, as stored */
  categories: Map<string, Set<string>>;
  /** placeKey(city) -> where its producers are */
  points: Map<string, Point[]>;
}

const point = (lat: unknown, lng: unknown): Point | null =>
  isPlausibleNorwayCoord(lat as number, lng as number) ? { lat: lat as number, lng: lng as number } : null;
const kmBetween = (a: Point, b: Point): number => haversineDistanceKm(a.lat, a.lng, b.lat, b.lng);

const oneSpace = (text: string): string => text.trim().replace(/\s+/g, " ");

function readRegistry(db: Database.Database): Registry {
  const reg: Registry = { categories: new Map(), points: new Map() };
  let rows: Array<{ city: string | null; label: string | null; categories: string | null; lat: number | null; lng: number | null }> = [];
  try {
    rows = db.prepare("SELECT city, geo_place_label AS label, categories, lat, lng FROM agents").all() as typeof rows;
  } catch { /* a database without the registry: only what the text itself says is known */ }
  const keys = new Map<string, string>();
  for (const r of rows) {
    // The pages say city, else geo_place_label (marketplace-registry.ts). A city filled in later leaves the label, and the clicks on it.
    const names = [r.city, r.label].map((n) => oneSpace(String(n ?? ""))).filter(Boolean);
    const city = names[0];
    if (!city) continue;
    for (const name of names) {
      let stored = reg.categories.get(name);
      if (!stored) reg.categories.set(name, (stored = new Set()));
      if (r.categories) stored.add(r.categories);
    }
    const at = point(r.lat, r.lng);
    if (!at) continue;
    let key = keys.get(city);
    if (key === undefined) keys.set(city, (key = placeKey(city)));
    const list = reg.points.get(key);
    if (list) list.push(at);
    else reg.points.set(key, [at]);
  }
  return reg;
}

/** Every label a category button can carry, in the three languages of the profile pages. */
function buttonLabels(categories: string): string[] {
  let keys: unknown;
  try { keys = JSON.parse(categories); } catch { return []; }
  if (!Array.isArray(keys)) return [];
  // Loaded when needed, as utils/category-label.ts does: a top-level import would load the page routes everywhere.
  const { catLabel } = require("../routes/seo") as typeof import("../routes/seo");
  return keys.filter((k): k is string => typeof k === "string" && !!k)
    .flatMap((k) => (["no", "en", "sv"] as const).map((lang) => catLabel(k, lang).toLowerCase()));
}

/** Is all of `text` the name of a place we know («Hamar», «Klepp kommune»)? */
function isPlaceName(text: string): boolean {
  const tokens = tokenize(text.replace(/\s+kommune$/i, ""));
  const covered = detectPlaces(tokens, rfbPlaceGazetteer()).reduce((n, m) => n + m.length, 0);
  return tokens.length > 0 && covered >= tokens.length;
}

let ownLabels: Map<string, string> | null = null;
/** Every label of the platform's own categories, in three languages -> the category. */
const platformLabels = (): Map<string, string> =>
  (ownLabels ??= new Map([...CATEGORY_KEYS].flatMap((k) => buttonLabels(JSON.stringify([k])).map((label) => [label, k] as const))));

/**
 * Two terms with the same key are one question: they differ only in capitals
 * («Hjort» and «hjort»), or are one category in two languages («kjøtt» and «meat»).
 */
export function sameQuestionKey(term: string): string {
  const text = term.trim().toLowerCase();
  const category = platformLabels().get(text);
  return category ? `category:${category}` : text;
}

function kommunerOf(place: string): Set<string> {
  const name = place.trim().replace(/\s+kommune$/i, "");
  return new Set([...kommunerForPoststed(name), ...findKommune2024Matches(name).map((r) => r.kommunenummer)]);
}

/**
 * What a stored city says when it is no town: the fylke («Vestland»), or
 * nothing more for a region or a part of the country. null for a town. Such a
 * name has a position in the town table, but only as one point in a wide area.
 */
function wideArea(city: string): { fylke: string | null } | null {
  const g = rfbPlaceGazetteer();
  const k = placeKey(city);
  if (g.poststeder.has(k) || g.kommuner.has(k)) return null;
  const fylke = g.fylker.get(k);
  if (fylke !== undefined) return { fylke: mergedFylkeParts(fylke) ? null : fylke };
  return g.regioner.has(k) || g.landsdeler.has(k) ? { fylke: null } : null;
}

const boxAt = (a: Point): Bounds => ({ minLat: a.lat, maxLat: a.lat, minLon: a.lng, maxLon: a.lng });

/** Do `box` (a producer's position, or its fylke) and all of `fylke` lie more than NEAR_KM apart? */
function farFromFylke(box: Bounds, fylke: string): boolean {
  const b = FYLKE_BOUNDS[fylke];
  if (!b) return false;
  // The nearest latitudes and longitudes of two boxes: the same one where they overlap.
  const nearest = (lo1: number, hi1: number, lo2: number, hi2: number): [number, number] =>
    hi1 < lo2 ? [hi1, lo2] : hi2 < lo1 ? [lo1, hi2] : [Math.max(lo1, lo2), Math.max(lo1, lo2)];
  const [lat1, lat2] = nearest(box.minLat, box.maxLat, b.minLat, b.maxLat);
  const [lng1, lng2] = nearest(box.minLon, box.maxLon, b.minLon, b.maxLon);
  return kmBetween({ lat: lat1, lng: lng1 }, { lat: lat2, lng: lng2 }) > NEAR_KM;
}

interface Producer { nameKeys: Set<string>; cityKey: string; /** Its own position, else every one its town may have; empty when unknown. */ at: Point[]; fylke: string | null; kommuner: Set<string> }

/**
 * The rule for one producer: true when `term` may be shown as something people
 * asked for. The registry is read once, on the first term that needs it.
 */
export function searchedTermRule(db: Database.Database, agentId: string): (term: string) => boolean {
  let reg: Registry | null = null;
  const registry = (): Registry => (reg ??= readRegistry(db));

  let own: Producer | null | undefined;
  const producer = (): Producer | null => {
    if (own !== undefined) return own;
    own = null;
    try {
      const a = db.prepare("SELECT name, city, lat, lng FROM agents WHERE id = ?").get(agentId) as
        { name: string | null; city: string | null; lat: number | null; lng: number | null } | undefined;
      const city = (a?.city ?? "").trim();
      const exact = point(a?.lat, a?.lng);
      if (a && (city || exact)) {
        // A stored place can name two: «Mjøndalen/Drammen».
        const towns = [city, ...officialPlacesIn(city)];
        const wide = city ? wideArea(city) : null;
        // Without its own coordinate: every place the town's name can be («Herøy» is two).
        const at = wide ? [] : exact ? [exact] : towns.flatMap((c) => {
          const town = townPosition(c);
          return [...(town ? [town] : []), ...(registry().points.get(placeKey(c)) ?? [])];
        });
        own = {
          nameKeys: new Set(tokenize(a.name ?? "").map(placeKey)), cityKey: placeKey(city), at,
          fylke: wide ? wide.fylke : towns.map((c) => producerPlaceFylke(c, exact)).find((f) => f) ?? null,
          kommuner: new Set(towns.flatMap((c) => [...kommunerOf(c)])),
        };
      }
    } catch { /* as in readRegistry */ }
    return own;
  };

  let stored: Set<string> | null = null;
  const isLabel = (text: string): boolean => platformLabels().has(text)
    || (stored ??= new Set([...new Set([...registry().categories.values()].flatMap((c) => [...c]))].flatMap(buttonLabels))).has(text);
  const isButtonText = (term: string): boolean => {
    for (let i = term.indexOf(" "); i > 0; i = term.indexOf(" ", i + 1)) {
      const place = term.slice(i + 1);
      // A place some producer has, however it is written, or any place with its capital («fisk bodø» is typed).
      if ((registry().categories.has(place) || /^\p{Lu}/u.test(place) && isPlaceName(place)) && isLabel(term.slice(0, i))) return true;
    }
    return false;
  };

  /** Is any of the producer's positions within `km` of any of `there`? True when it has none. */
  const mayBeWithin = (p: Producer, there: readonly Point[], km: number): boolean =>
    p.at.length === 0 || p.at.some((a) => there.some((b) => kmBetween(a, b) <= km));

  /** Is part of `fylke` near the producer, or near the producer's own fylke when its position is unknown? True when neither is known. */
  const standsNear = (p: Producer, fylke: string): boolean => {
    const ownBox = p.fylke ? FYLKE_BOUNDS[p.fylke] : undefined;
    const from: Bounds[] = p.at.length > 0 ? p.at.map(boxAt) : ownBox ? [ownBox] : [];
    return from.length === 0 || from.some((b) => !farFromFylke(b, fylke));
  };

  /** The fylker of a fylke or a landsdel; null for any smaller place. */
  const fylkerOf = (m: PlaceMatch): readonly string[] | null =>
    m.kind === "landsdel" ? m.values : m.kind === "fylke" ? mergedFylkeParts(m.name) ?? [m.name] : null;
  const holdsProducer = (fylker: readonly string[], p: Producer): boolean => p.fylke === null || fylker.includes(p.fylke);

  /** false only when the place is known to be another one than the producer's. */
  const mayBeOwnPlace = (m: PlaceMatch, p: Producer): boolean => {
    const fylker = fylkerOf(m);
    // Another fylke is another place only when it is far away («honning akershus» in Oslo stands).
    // Measured to a box around it, so its nearest corner can be a little closer than the fylke is.
    if (fylker) return holdsProducer(fylker, p) || fylker.some((f) => standsNear(p, f));
    const key = placeKey(m.phrase);
    if (p.cityKey === key || p.cityKey === placeKey(m.name)) return true;
    const area = [...RFB_SEARCH_DISTRICTS, ...RFB_TOWN_PARTS].find((d) => [d.name, ...(d.aliases ?? [])].some((n) => placeKey(n) === key));
    if (area && mayBeWithin(p, [area], Math.max(area.radiusKm, NEAR_KM))) return true;
    const town = townPosition(m.name);
    if (m.kind === "region") return !town || mayBeWithin(p, [town], NEAR_REGION_KM);
    if (area && m.kind === "byomrade") return false;
    if ([...kommunerOf(m.name)].some((k) => p.kommuner.has(k))) return true;
    // One name can be several places («Sande»): near one of them is enough.
    const known = [...(town ? [town] : []), ...(registry().points.get(key) ?? [])];
    if (p.at.length > 0 && known.length > 0) return mayBeWithin(p, known, NEAR_KM);
    if (p.fylke && known.length > 0 && known.every((at) => farFromFylke(boxAt(at), p.fylke!))) return false;
    const fylke = placeByName(m.name).fylke;
    if (fylke === null || fylke === p.fylke) return true;
    return standsNear(p, fylke);
  };
  const judged = new Map<string, boolean>();
  const isOwnPlace = (m: PlaceMatch, p: Producer): boolean => {
    const key = `${m.kind}:${placeKey(m.phrase)}`;
    let verdict = judged.get(key);
    if (verdict === undefined) judged.set(key, (verdict = mayBeOwnPlace(m, p)));
    return verdict;
  };

  return (term) => {
    const text = oneSpace(term);
    if (FIXED_PHRASES.has(text.toLowerCase()) || isRfbExampleQuery(text)) return false;
    const listed = text.split(/, | — /);
    if (listed.length > 1 && listed.every((k) => STRUCTURED_KEYS.has(k))) return false;
    const tokens = tokenize(text);
    const places = detectPlaces(tokens, rfbPlaceGazetteer(), { notAlone: FILLER_WORDS })
      .filter((m) => !(WORD_AND_PLACE.has(m.phrase) && !PLACE_PREPOSITIONS.has(tokens[m.start - 1] ?? "")));
    const inPlace = new Set(places.flatMap((m) => Array.from({ length: m.length }, (_, i) => m.start + i)));
    const words = tokens.filter((_, i) => !inPlace.has(i));
    if (words.length > 0 && words.every((w) => OTHER_LABELS.has(w))) return false;
    if (isButtonText(text)) return false;
    const p = places.length > 0 ? producer() : null;
    if (namesOnlyPlaces(tokens, inPlace)) {
      const asked = new Set(tokens.map(placeKey));
      if (!p || p.nameKeys.size === 0 || ![...p.nameKeys].every((k) => asked.has(k))) return false;
    }
    if (!p) return true;
    const inName = (m: PlaceMatch) => tokenize(m.phrase).every((w) => p.nameKeys.has(placeKey(w)));
    // Beside a smaller place, a neighbouring fylke only says where that place is («honning Trysil, Innlandet»).
    const namesSmaller = places.some((m) => !fylkerOf(m));
    const counts = (m: PlaceMatch): boolean => {
      const fylker = fylkerOf(m);
      return !namesSmaller || !fylker || holdsProducer(fylker, p);
    };
    return places.every(inName) || places.some((m) => counts(m) && isOwnPlace(m, p));
  };
}
