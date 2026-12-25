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
import { slugify } from "../utils/slug";
import { resolveFylke2024 } from "./fylke-2024-migration";
import { publicAgentText } from "./organic-public";
import { isJunkDescription, readableProse } from "./description-quality";
import { haversineDistanceKm, isPlausibleNorwayCoord } from "./geo-distance";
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
  /** From the position the search was made at, when both are known. */
  distanceKm?: number;
  /** The next market day we know of, there or at one of its venues; null when none is registered. */
  next: { startAt: string; endAt: string | null; place: string } | null;
}

/** At most this many markets for one search: the national one and its 12 local branches. */
export const MAX_MARKETS = 13;
/** Near a position: this many, and no farther than this. */
const NEAR = { markets: 5, km: 150 };

interface Row { id: string; name: string; umbrella_type: string; parent_umbrella_id: string | null; city: string | null; description: string | null; lat: number | null; lng: number | null }

const NATIONAL = "bondens marked norge";
/** «Bondens marked», «bondensmarked», «bondemarked», «farmers' market». Never «Bondens grøntmarked», which is somebody else. */
const BRAND = /(?<![\p{L}\p{N}])(?:bonde(?:ns?)?[\s-]?marked(?:et|er|ene)?|farmer['’]?s?['’]?\s+markets?)(?![\p{L}\p{N}])/giu;
/** Words about when, which say nothing about which market. */
const WHEN = new Set(["dato", "datoer", "datoene", "dag", "dager", "markedsdag", "markedsdager", "åpningstid", "åpningstider", "åpent", "åpen", "åpner",
  "tid", "tider", "klokka", "klokken", "kl", "program", "kalender", "oversikt", "neste", "kommende", "helg", "helgen", "helga", "uke", "uka", "uken",
  "mandag", "tirsdag", "onsdag", "torsdag", "fredag", "lørdag", "søndag", "lørdager", "søndager", "jul", "julen", "vår", "våren", "sommer", "sommeren", "høst", "høsten", "vinter",
  "januar", "februar", "mars", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "desember",
  "next", "date", "dates", "open", "opening", "hours", "schedule", "calendar", "weekend", "saturday", "sunday", "utstillere", "produsenter", "selgere",
  "nærheten", "nærmeste", "nearest", "nearby"]);

const keysOf = (text: string): string[] => tokenize(text).map(placeKey).filter(Boolean);
/** What a market is called apart from the brand: «Bondens marked — Bærums Verk» → «baerums verk». */
const ownName = (name: string): string => keysOf(name.replace(BRAND, " ")).join(" ");

function readRows(): Row[] {
  try {
    return getDb().prepare(`SELECT id, name, umbrella_type, parent_umbrella_id, city, description, lat, lng FROM agents
      WHERE umbrella_type IN ('market_network', 'venue') AND is_active = 1 ORDER BY name`).all() as Row[];
  } catch {
    return [];
  }
}

function nextMarketDay(id: string, national: boolean): Market["next"] {
  try {
    const row = getDb().prepare(`SELECT e.start_at, e.end_at, e.location_text FROM bm_market_events e INNER JOIN agents a ON a.id = e.venue_agent_id
      WHERE e.start_at >= ? AND a.is_active = 1 ${national ? "" : "AND (a.id = ? OR a.parent_umbrella_id = ?)"} ORDER BY e.start_at LIMIT 1`)
      .get(...[new Date().toISOString(), ...(national ? [] : [id, id])]) as { start_at: string; end_at: string | null; location_text: string | null } | undefined;
    return row ? { startAt: row.start_at, endAt: row.end_at, place: row.location_text ?? "" } : null;
  } catch {
    return null; // no event table yet
  }
}

function toMarket(r: Row): Market {
  const text = publicAgentText(r.id, readableProse(r.description)) || "";
  return {
    id: r.id, name: r.name, slug: slugify(r.name), type: r.umbrella_type as Market["type"], city: r.city ?? "",
    description: isJunkDescription(text) ? "" : text,
    next: nextMarketDay(r.id, r.name.toLowerCase() === NATIONAL),
  };
}

/** Do the words of `part` stand together in `whole`? */
const holds = (whole: string, part: string): boolean => ` ${whole} `.includes(` ${part} `);

/** The markets of Bondens marked in `place`: by its own name first, then by town, then in the same fylke. */
function inPlace(rows: readonly Row[], place: string): Row[] {
  const key = keysOf(place).join(" ");
  const own = rows.find((r) => ownName(r.name) === key);
  const cityOf = (r: Row): string => keysOf(r.city ?? "").join(" ");
  // «Vika Oslo»: the words may stand in the name and the town together.
  const all = (r: Row): boolean => { const has = new Set([...ownName(r.name).split(" "), ...cityOf(r).split(" ")]); return key.split(" ").every((k) => has.has(k)); };
  const local = rows.filter((r) => r !== own && (cityOf(r) === key || holds(ownName(r.name), key) || all(r)));
  const first = [...(own ? [own] : []), ...local.filter((r) => r.umbrella_type === "market_network"), ...local.filter((r) => r.umbrella_type !== "market_network")];
  // «Vestland», «Innlandet»: a local branch named after an area has its markets in other towns.
  const branch = own && own.umbrella_type === "market_network" && cityOf(own) !== key ? rows.filter((r) => r.parent_umbrella_id === own.id && !first.includes(r)) : [];
  if (first.length > 0) return [...first, ...branch];
  const inFylke = searchAreaIn(place)?.fylker ?? fylkeOf(place);
  return rows.filter((r) => { const f = producerPlaceFylke(r.city); return !!f && inFylke.includes(f); });
}

function fylkeOf(place: string): readonly string[] {
  const kommune = resolveFylke2024({ kommune: place });
  const fylke = "fylke" in kommune ? kommune.fylke : producerPlaceFylke(place);
  return fylke ? [fylke] : [];
}

/** The markets nearest to `here`, of those we have a position for. */
function nearTo(rows: readonly Row[], here: { lat: number; lng: number }): Market[] {
  return rows.filter((r) => isPlausibleNorwayCoord(r.lat, r.lng))
    .map((r) => ({ r, km: haversineDistanceKm(here.lat, here.lng, r.lat as number, r.lng as number) }))
    .filter(({ km }) => km <= NEAR.km).sort((a, b) => a.km - b.km).slice(0, NEAR.markets)
    .map(({ r, km }) => ({ ...toMarket(r), distanceKm: Math.round(km * 10) / 10 }));
}

/**
 * The markets `text` asks for, best first, or [] when it asks for none: it
 * names no market, or it has a word that is neither a place nor about when.
 * `here` is the visitor's position, used when the text names no place.
 */
export function marketsAskedFor(text: string, here?: { lat: number; lng: number } | null): Market[] {
  const plain = text.replace(/\b20\d\d\b/g, " ");
  const branded = plain.replace(BRAND, " ");
  const isBrand = branded !== plain;
  // Every search comes through here: read the table only when the text can name a market.
  const wanted = keysOf(isBrand ? branded : plain);
  if (!isBrand && (wanted.length === 0 || wanted.length > 4)) return [];
  const rows = readRows();
  if (!isBrand) {
    // Another market by its own name: «Mathallen Oslo», «Mathallen».
    return rows.filter((r) => !new RegExp(BRAND.source, "iu").test(r.name)).filter((r) => {
      const city = new Set(keysOf(r.city ?? ""));
      const name = keysOf(r.name).filter((k) => !city.has(k)).join(" ");
      return name !== "" && name === wanted.filter((k) => !city.has(k)).join(" ");
    }).slice(0, MAX_MARKETS).map(toMarket);
  }
  const markets = rows.filter((r) => new RegExp(BRAND.source, "iu").test(r.name));
  const words = tokenize(branded).filter((w, i, all) => !WHEN.has(w) && !QUERY_STOPWORDS.has(w) && !PLACE_PREPOSITIONS.has(w)
    // «Bondens marked Norge» is all of them; «Nord-Norge» is a place.
    && !((w === "norge" || w === "norway") && !["nord", "northern"].includes(all[i - 1])));
  const national = markets.find((r) => r.name.toLowerCase() === NATIONAL);
  if (words.length === 0) {
    const near = here ? nearTo(markets, here) : [];
    if (near.length > 0) return near;
    return [...(national ? [national] : []), ...markets.filter((r) => r !== national && r.umbrella_type === "market_network")].slice(0, MAX_MARKETS).map(toMarket);
  }
  const rest = words.join(" ");
  const found = inPlace(markets, rest);
  if (found.length > 0) return found.slice(0, MAX_MARKETS).map(toMarket);
  // «Vika Oslo», «Asker og Bærum»: each place on its own, when all the words are places.
  const places = detectPlaces(words, rfbPlaceGazetteer()).sort((a, b) => a.start - b.start);
  if (places.reduce((n, p) => n + tokenize(p.phrase).length, 0) < words.length) return [];
  const each = [...new Set(places.flatMap((p) => inPlace(markets, p.phrase)))];
  // A place we know, with no market we know of: the national page lists them all.
  return (each.length > 0 ? each : national ? [national] : []).slice(0, MAX_MARKETS).map(toMarket);
}

/**
 * The producers to show below the markets: those that have all the words in
 * their name, near the place asked for. Not «Bondens Grøntmarked Bergen» for
 * Oslo, and not producers in general.
 */
export function producersBesideMarkets<T extends { matchReasons?: readonly string[] }>(results: readonly T[], meta: { geoRelaxed?: boolean }): T[] {
  return meta.geoRelaxed ? [] : results.filter((r) => r.matchReasons?.some((m) => m.startsWith("Navnematch")));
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
  const undated = markets.some((m) => !m.next && new RegExp(BRAND.source, "iu").test(m.name)) && markets.every((m) => !m.next);
  return `🧺 **Markeder: "${text}"** — fant ${markets.length} (markeder der lokale produsenter selger selv / markets where local producers sell):\n` +
    `${lines.join("\n")}${undated ? "\n\nVi har ingen kommende markedsdager registrert nå. bondensmarked.no har datoene når de er satt. / No upcoming market days are registered here now; bondensmarked.no has the dates once they are set." : ""}`;
}
