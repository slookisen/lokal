/**
 * rfb-market-search.ts — the markets a food search asks for by name.
 *
 * A2A dev-request 2026-12-25-rfb-sok-finner-markedene. The searches list
 * producers, and a market is an umbrella (agents.umbrella_type), so it was in
 * none of them: measured 2026-12-25, «bondens marked oslo» gave two producers
 * in Bergen, in lokal_search too, while /produsent/bondens-marked-oslo has the
 * answer. 37 such searches were seen 7 779 times on Google in four weeks.
 *
 * marketsAskedFor() reads the text; the surfaces put its markets before the
 * producers. It answers only when every word is read: «kjøtt bondens marked
 * oslo» is a search for meat, and stays one.
 */

import { getDb } from "../database/init";
import type { DiscoveryQuery } from "../models";
import { slugify } from "../utils/slug";
import { normalizeBmEventTime } from "../utils/bm-event-time";
import { activeVettedListableSql, notOwnerHiddenSql, type OwnerVisibilityAudience } from "./agent-visibility";
import { resolveFylke2024 } from "./fylke-2024-migration";
import { publicAgentText } from "./organic-public";
import { isJunkDescription, readableProse } from "./description-quality";
import { haversineDistanceKm, isPlausibleNorwayCoord } from "./geo-distance";
import { townPosition } from "./geocoding-service";
import { producerPlaceFylke } from "./producer-fylke";
import { rfbPlaceGazetteer, searchAreaIn } from "./rfb-search-area";
import { detectPlaces, placeKey, PLACE_PREPOSITIONS, QUERY_STOPWORDS, tokenize } from "./search-intent/norwegian-query";

export interface Market {
  id: string;
  name: string;
  slug: string;
  type: "market_network" | "venue";
  city: string;
  description: string;
  /** From the position the search was made at, when both are known; not from the middle of the market's town. */
  distanceKm?: number;
  /** The next market day we know of, there or at one of its venues; null when none is registered. */
  next: { startAt: string; endAt: string | null; place: string } | null;
}

/** At most this many markets for one search: the national one and its 12 local branches. */
export const MAX_MARKETS = 13;
/** A search for a market has at most this many words besides the brand and those about when. */
const MAX_WORDS = 6;
/** Near a position: this many, and no farther than this. */
const NEAR = { markets: 5, km: 150 };

interface Row { id: string; name: string; umbrella_type: string; parent_umbrella_id: string | null; city: string | null; description: string | null; lat: number | null; lng: number | null }

const NATIONAL = "bondens marked norge";
/** «Bondens marked», «bondensmarked», «bondemarknad», «farmers' market». Never «Bondens grøntmarked», which is somebody else. */
const BRAND = /(?<![\p{L}\p{N}])(?:bonde(?:ns?)?[\s-]{0,3}(?:marked(?:et|er|ene)?|marknad(?:en|er|ane)?)|farmer['’]?s?['’]?[\s-]{0,3}markets?)(?![\p{L}\p{N}])/giu;
const IS_BRAND = new RegExp(BRAND.source, "iu");
/** Words about when, which say nothing about which market. */
const WHEN = new Set(["dato", "datoer", "datoene", "dag", "dager", "markedsdag", "markedsdager", "åpningstid", "åpningstider", "åpent", "åpen", "åpner",
  "tid", "tider", "klokka", "klokken", "kl", "program", "kalender", "oversikt", "neste", "kommende", "førstkommende", "helg", "helgen", "helga", "uke", "uka", "uken",
  "morgen", "kveld", "formiddag", "ettermiddag", "påske", "påsken", "pinse", "pinsen", "advent",
  "mandag", "tirsdag", "onsdag", "torsdag", "fredag", "lørdag", "søndag", "lørdager", "søndager", "jul", "julen", "vår", "våren", "sommer", "sommeren", "høst", "høsten", "vinter",
  "januar", "februar", "mars", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "desember",
  "january", "february", "march", "may", "june", "july", "october", "december", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "next", "date", "dates", "open", "opening", "hours", "schedule", "calendar", "weekend", "today", "tomorrow", "utstillere", "produsenter", "selgere",
  "nærheten", "nærmeste", "nearest", "nearby"]);

/** «9», «9.», «14.02», «10-15»: a day or an hour. */
const DAY_OR_HOUR = /^\d{1,2}(?:[-–.:]\d{1,2})*\.?$/;

const keysOf = (text: string): string[] => tokenize(text).map(placeKey).filter(Boolean);
/** The words of `text` that can name a place or a market: not when, not «i», not a sign alone. `and`: «og» is kept, as in «Møre og Romsdal». */
const nameWords = (text: string, and = false): string[] => tokenize(text).filter((w, i, all) => placeKey(w) !== "" && ((and && w === "og")
  || (!WHEN.has(w) && !DAY_OR_HOUR.test(w) && !QUERY_STOPWORDS.has(w) && !PLACE_PREPOSITIONS.has(w)
    // «Bondens marked Norge» is all of them; «Nord-Norge» is a place.
    && !((w === "norge" || w === "norway") && !["nord", "northern"].includes(all[i - 1])))));
/** What a market is called apart from the brand: «Bondens marked — Bærums Verk» → «baerums verk». */
const ownName = (name: string): string => keysOf(name.replace(BRAND, " ")).join(" ");

/** A market place found by the event scraper is public once it is confirmed, as in GET /umbrellas. */
const REVIEWED = "(a.umbrella_type != 'bm_venue' OR a.agent_review_status = 'confirmed')";

/** The markets everybody may see; for an assistant, those whose owner lets assistants show them. */
function readRows(audience: OwnerVisibilityAudience): Row[] {
  try {
    return getDb().prepare(`SELECT a.id, a.name, a.umbrella_type, a.parent_umbrella_id, a.city, a.description, a.lat, a.lng FROM agents a
      WHERE a.umbrella_type IN ('market_network', 'venue', 'bm_venue') AND ${REVIEWED}
        AND ${activeVettedListableSql("a")}${audience === "ai" ? notOwnerHiddenSql("ai_assistants", "a") : ""} ORDER BY a.name`).all() as Row[];
  } catch {
    return [];
  }
}

/** The time in Norway now, as the market days are stored (utils/bm-event-time.ts): «2027-01-16T10:30». */
const nowInNorway = (): string => new Date().toLocaleString("sv-SE", { timeZone: "Europe/Oslo" }).slice(0, 16).replace(" ", "T");

/** The first market day that is not over: one that is open now counts. */
function nextMarketDay(id: string, national: boolean): Market["next"] {
  try {
    const row = getDb().prepare(`SELECT e.start_at, e.end_at, e.location_text FROM bm_market_events e INNER JOIN agents a ON a.id = e.venue_agent_id
      WHERE substr(COALESCE(NULLIF(e.end_at, ''), e.start_at), 1, 16) >= ? AND ${REVIEWED} AND ${activeVettedListableSql("a")}
        ${national ? "" : "AND (a.id = ? OR a.parent_umbrella_id = ?)"} ORDER BY e.start_at LIMIT 1`)
      .get(...[nowInNorway(), ...(national ? [] : [id, id])]) as { start_at: string; end_at: string | null; location_text: string | null } | undefined;
    return row ? { startAt: normalizeBmEventTime(row.start_at), endAt: normalizeBmEventTime(row.end_at || null), place: row.location_text ?? "" } : null;
  } catch {
    return null; // no event table yet
  }
}

/** Between two seasons: the last market day of this market place or network («2026-09-12»). Null while one is open or ahead, and when none is known. */
export function lastMarketDay(id: string): string | null {
  if (nextMarketDay(id, false)) return null;
  try {
    const row = getDb().prepare(`SELECT MAX(e.start_at) AS at FROM bm_market_events e INNER JOIN agents a ON a.id = e.venue_agent_id
      WHERE (a.id = ? OR a.parent_umbrella_id = ?) AND ${REVIEWED} AND ${activeVettedListableSql("a")} AND substr(e.start_at, 1, 16) < ?`).get(id, id, nowInNorway()) as { at: string | null } | undefined;
    return row?.at ? row.at.slice(0, 10) : null;
  } catch {
    return null; // no event table yet
  }
}

function toMarket(r: Row): Market {
  const text = publicAgentText(r.id, readableProse(r.description)) || "";
  return {
    id: r.id, name: r.name, slug: slugify(r.name), type: r.umbrella_type === "market_network" ? "market_network" : "venue", city: r.city ?? "",
    description: isJunkDescription(text) ? "" : text,
    next: nextMarketDay(r.id, r.name.toLowerCase() === NATIONAL),
  };
}

/** Do the words of `part` stand together in `whole`? */
const holds = (whole: string, part: string): boolean => ` ${whole} `.includes(` ${part} `);

/** The places `words` name, in order, or [] when one of the words is something else («kjøtt … vestfold»). */
function placesIn(words: string[]): ReturnType<typeof detectPlaces> {
  const places = detectPlaces(words, rfbPlaceGazetteer()).sort((a, b) => a.start - b.start);
  return places.reduce((n, p) => n + tokenize(p.phrase).length, 0) < words.length ? [] : places;
}

/** The markets of Bondens marked in `place`: by its own name first, then by town, then in the same fylke. */
function inPlace(rows: readonly Row[], place: string): Row[] {
  const key = keysOf(place).join(" ");
  if (!key) return [];
  const own = rows.find((r) => ownName(r.name) === key);
  const cityOf = (r: Row): string => keysOf(r.city ?? "").join(" ");
  // «Vika Oslo»: the words may stand in the name and the town together.
  const all = (r: Row): boolean => { const has = new Set([...ownName(r.name).split(" "), ...cityOf(r).split(" ")]); return key.split(" ").every((k) => has.has(k)); };
  const local = rows.filter((r) => r !== own && (cityOf(r) === key || holds(ownName(r.name), key) || all(r)));
  const first = [...(own ? [own] : []), ...local.filter((r) => r.umbrella_type === "market_network"), ...local.filter((r) => r.umbrella_type !== "market_network")];
  // «Vestland», «Innlandet»: a local branch named after an area has its markets in other towns.
  const branch = own && own.umbrella_type === "market_network" && cityOf(own) !== key ? rows.filter((r) => r.parent_umbrella_id === own.id && !first.includes(r)) : [];
  if (first.length > 0) return [...first, ...branch];
  const area = placesIn(tokenize(place)).length > 0 ? searchAreaIn(place) : null;
  // «Hadeland»: a district is a circle.
  if (area && !area.fylker) return nearest(rows, area, area.radiusKm).map(({ r }) => r);
  const inFylke = area?.fylker ?? fylkeOf(place);
  return rows.filter((r) => { const f = producerPlaceFylke(r.city); return !!f && inFylke.includes(f); });
}

function fylkeOf(place: string): readonly string[] {
  const kommune = resolveFylke2024({ kommune: place });
  const fylke = "fylke" in kommune ? kommune.fylke : producerPlaceFylke(place);
  return fylke ? [fylke] : [];
}

/** The market places within `maxKm`, nearest first: by their own position (`exact`), or else the middle of their town. */
function nearest(rows: readonly Row[], here: { lat: number; lng: number }, maxKm: number): { r: Row; km: number; exact: boolean }[] {
  return rows.flatMap((r) => {
    const exact = isPlausibleNorwayCoord(r.lat, r.lng);
    const at = exact ? { lat: r.lat as number, lng: r.lng as number } : townPosition(r.city ?? "");
    return at ? [{ r, km: haversineDistanceKm(here.lat, here.lng, at.lat, at.lng), exact }] : [];
  }).filter(({ km }) => km <= maxKm).sort((a, b) => a.km - b.km);
}

function nearTo(rows: readonly Row[], here: { lat: number; lng: number }): Market[] {
  return nearest(rows, here, NEAR.km).slice(0, NEAR.markets)
    .map(({ r, km, exact }) => ({ ...toMarket(r), ...(exact ? { distanceKm: Math.round(km * 10) / 10 } : {}) }));
}

/**
 * The markets `text` asks for, best first, or [] when it asks for none: it
 * names no market, or it has a word that is neither a place nor about when.
 * `here` is the visitor's position, used when the text names no place.
 */
export function marketsAskedFor(text: string, here: { lat: number; lng: number } | null | undefined, audience: OwnerVisibilityAudience): Market[] {
  const plain = text.replace(/\b20\d\d\b/g, " ");
  const branded = plain.replace(BRAND, " ");
  const isBrand = branded !== plain;
  const words = nameWords(isBrand ? branded : plain);
  // Every search comes through here: a long text names no market, and the table is not read for it.
  if (words.length > MAX_WORDS || (!isBrand && words.length === 0)) return [];
  const rows = readRows(audience);
  if (!isBrand) {
    // Another market by its own name: «Mathallen Oslo», «Mathallen».
    const wanted = words.map(placeKey);
    return rows.filter((r) => !IS_BRAND.test(r.name)).filter((r) => {
      const city = new Set(keysOf(r.city ?? ""));
      const name = nameWords(r.name).map(placeKey).filter((k) => !city.has(k)).join(" ");
      return name !== "" && name === wanted.filter((k) => !city.has(k)).join(" ");
    }).slice(0, MAX_MARKETS).map(toMarket);
  }
  const markets = rows.filter((r) => IS_BRAND.test(r.name));
  const national = markets.find((r) => r.name.toLowerCase() === NATIONAL);
  if (words.length === 0) {
    const near = here ? nearTo(markets, here) : [];
    if (near.length > 0) return near;
    return [...(national ? [national] : []), ...markets.filter((r) => r !== national && r.umbrella_type === "market_network")].slice(0, MAX_MARKETS).map(toMarket);
  }
  for (const place of new Set([nameWords(branded, true).join(" "), words.join(" ")])) {
    const found = inPlace(markets, place);
    if (found.length > 0) return found.slice(0, MAX_MARKETS).map(toMarket);
  }
  // «Vika Oslo», «Asker og Bærum»: each place on its own, when all the words are places.
  const places = placesIn(words);
  if (places.length === 0) return [];
  const each = [...new Set(places.flatMap((p) => inPlace(markets, p.phrase)))];
  // A place we know, with no market we know of: the national page lists them all.
  return (each.length > 0 ? each : national ? [national] : []).slice(0, MAX_MARKETS).map(toMarket);
}

/**
 * The producers to show below the markets: those the search found by name near
 * the place asked for. Not «Bondens Grøntmarked Bergen» for Oslo, and not
 * producers in general. With no position to search near («birkelunden»), only
 * one that has all the words in its name.
 */
export function producersBesideMarkets<T extends { matchReasons?: readonly string[] }>(results: readonly T[], query: Pick<DiscoveryQuery, "location" | "maxDistanceKm">, meta: { geoRelaxed?: boolean }): T[] {
  const near = Boolean(query.location && query.maxDistanceKm);
  return meta.geoRelaxed ? [] : results.filter((r) => r.matchReasons?.some((m) => m.startsWith("Navnematch") || (near && m.startsWith("Mulig navnematch"))));
}

/** «2027-01-16 10:00–15:00, Birkelunden», or "" when no market day is registered. */
export function marketDayText(next: Market["next"]): string {
  if (!next) return "";
  const [start, end] = [next.startAt.slice(11, 16), next.endAt?.slice(11, 16) ?? ""];
  return [next.startAt.slice(0, 10) + (start ? ` ${start}${end ? `–${end}` : ""}` : ""), next.place.trim()].filter(Boolean).join(", ");
}

/** The markets as lokal_search tells an assistant about them. */
export function marketsText(text: string, markets: readonly Market[], profileUrl: (slug: string) => string): string {
  const lines = markets.map((m) => {
    const day = marketDayText(m.next);
    return `- **${m.name}**${m.city ? ` — ${m.city}` : ""}${m.distanceKm != null ? ` — ${m.distanceKm} km unna` : ""}` +
      `${day ? `\n  📅 Neste markedsdag / next market day: ${day}` : ""}\n  🔗 [Profil](${profileUrl(m.slug)})`;
  });
  const undated = markets.filter((m) => !m.next && IS_BRAND.test(m.name)).length;
  const note = undated === 0 ? "" : undated === markets.length
    ? "\n\nVi har ingen kommende markedsdager registrert nå. bondensmarked.no har datoene når de er satt. / No upcoming market days are registered here now; bondensmarked.no has the dates once they are set."
    : "\n\nMarkeder uten dato her: bondensmarked.no har datoene når de er satt. / For markets with no date here, bondensmarked.no has the dates once they are set.";
  return `🧺 **Markeder: "${text}"** — fant ${markets.length} (markeder der lokale produsenter selger selv / markets where local producers sell):\n` +
    `${lines.join("\n")}${note}`;
}
