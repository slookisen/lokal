/**
 * The points of the map of Norway on Rett fra Bonden's new pages (A2A
 * dev-request 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S1): one
 * point per producer on the open lists, with a link to the profile.
 *
 * Who is on it: marketplaceRegistry.getActiveAgents(), the set every open list
 * uses, so a profile that is hidden, paused, delisted or not vetted is not on
 * the map either. Left out as well: a producer without a position, and one
 * whose owner shows only the place («Bare sted», contact.address = "place").
 * That choice turns the profile's map pin off, and a light is a map pin, so
 * not even a rounded position is given.
 *
 * How precise a point is (never an address, e-mail or phone number):
 *   - the position is geocoded from a street address the profile shows:
 *     3 decimals (about 100 m), `exact: true`;
 *   - anything else (a town or municipality centre, or a position of unknown
 *     origin; services/geo-precision.ts): 2 decimals (about 1 km).
 *
 * mapCard() is what the card of one light says beside it (A2A dev-request
 * 2026-12-24-rfb-nye-undersider-kart-og-profiler, S1).
 */
import { gzipSync } from "node:zlib";
import { getDb } from "../database/init";
import { debioSwitchOffAgentIds, hidesAddress, publicFieldChoicesForMany, withoutHiddenFields, type PublicFieldChoices } from "../owner-features/enforce";
import { localizedPath } from "../i18n/t";
import { slugify } from "../utils/slug";
import { isValidLatLng } from "../utils/geo-query";
import { isAsPublicView } from "./agent-visibility";
import { isJunkDescription, normalizeProse } from "./description-quality";
import { haversineDistanceKm } from "./geo-distance";
import { isExactPrecision } from "./geo-precision";
import { translateProductName } from "../i18n/product-glossary";
import { knowledgeService, parseProductPrice, publicOwnerAboutText } from "./knowledge-service";
import { getPublishedProfileTranslations } from "./profile-translations";
import { marketplaceRegistry } from "./marketplace-registry";

export interface MapPosition {
  lat: number;
  lng: number;
  /** True when the point is the producer's own address (rounded); false when it only shows the area. */
  exact: boolean;
}

export interface MapPoint extends MapPosition {
  id: string;
  name: string;
  /** The profile on this site, as a same-origin path. */
  path: string;
  place: string | null;
  categories: string[];
  /** The owner has taken over the profile (a verified claim). */
  claimed: boolean;
}

const EXACT_DECIMALS = 3;
const AREA_DECIMALS = 2;

function round(n: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

/** The position the map may show for a producer; null when it has none, or its owner has turned the pin off. */
export function mapPosition(
  agent: { location?: { lat?: number; lng?: number } | null; geoPrecision?: string | null },
  choices?: PublicFieldChoices | null,
): MapPosition | null {
  if (hidesAddress(choices)) return null;
  const lat = agent.location?.lat;
  const lng = agent.location?.lng;
  if (typeof lat !== "number" || typeof lng !== "number" || !isValidLatLng(lat, lng)) return null;
  const exact = isExactPrecision(agent.geoPrecision);
  const decimals = exact ? EXACT_DECIMALS : AREA_DECIMALS;
  return { lat: round(lat, decimals), lng: round(lng, decimals), exact };
}

/**
 * Where the lights of these producers stand. discover()'s rows carry the town
 * and a distance but no coordinates, so the positions are read from the same
 * list as the points, with the same rounding.
 */
export function mapPositionsFor(ids: Iterable<string>, choices: Map<string, PublicFieldChoices>): Map<string, MapPosition> {
  const wanted = new Set(ids);
  const out = new Map<string, MapPosition>();
  for (const a of marketplaceRegistry.getActiveAgents()) {
    if (!wanted.has(a.id)) continue;
    const position = mapPosition(a, choices.get(a.id));
    if (position) out.set(a.id, position);
  }
  return out;
}

/** The profile's path, as every list on the site links it, on the pages in this language. */
export function producerPath(name: string, lang: "no" | "en" = "no"): string {
  return localizedPath(`/produsent/${slugify(name)}`, lang);
}

export function buildMapPoints(): MapPoint[] {
  const agents = marketplaceRegistry.getActiveAgents().filter((a) => a.role === "producer");
  const choices = publicFieldChoicesForMany(agents.map((a) => a.id));
  const claimed = new Set(
    (getDb().prepare("SELECT DISTINCT agent_id FROM agent_claims WHERE status = 'verified'").all() as Array<{ agent_id: string }>)
      .map((r) => r.agent_id),
  );
  const points: MapPoint[] = [];
  for (const a of agents) {
    const position = mapPosition(a, choices.get(a.id));
    if (!position) continue;
    points.push({
      id: a.id,
      name: a.name,
      path: producerPath(a.name),
      place: a.location?.city || null,
      ...position,
      categories: Array.isArray(a.categories) ? a.categories : [],
      claimed: claimed.has(a.id),
    });
  }
  return points;
}

export interface MapPointsAnswer {
  points: MapPoint[];
  json: Buffer;
  gzip: Buffer;
}

/**
 * How long one built answer is reused, here and in the browser (seconds). A profile that is hidden can therefore stay
 * on the map for up to two minutes after it has left the lists.
 */
export const MAP_POINTS_MAX_AGE_S = 60;

let cached: { db: unknown; builtAt: number; answer: MapPointsAnswer; english?: MapPointsAnswer } | null = null;

function buildAnswer(points: MapPoint[] = buildMapPoints()): MapPointsAnswer {
  const json = Buffer.from(JSON.stringify({ count: points.length, points }), "utf8");
  return { points, json, gzip: gzipSync(json, { level: 9 }) };
}

/**
 * The answer of GET /api/kart/rfb, built at most once a minute. The
 * admin's «as public» view shows the test producer, so it neither reads nor
 * fills the shared answer (as getActiveAgents() does with its own cache).
 * On the English pages: the same points, with the way to the English profile.
 */
export function mapPointsAnswer(now: number = Date.now(), lang: "no" | "en" = "no"): MapPointsAnswer {
  if (lang === "en") {
    const { points } = mapPointsAnswer(now);
    const own = cached?.answer.points === points ? cached : null;
    const english = own?.english ?? buildAnswer(points.map((p) => ({ ...p, path: localizedPath(p.path, lang) })));
    if (own) own.english = english;
    return english;
  }
  if (isAsPublicView()) return buildAnswer();
  const db = getDb();
  if (!cached || cached.db !== db || now - cached.builtAt >= MAP_POINTS_MAX_AGE_S * 1000 || now < cached.builtAt) {
    cached = { db, builtAt: now, answer: buildAnswer() };
  }
  return cached.answer;
}

export function __resetMapPointsForTesting(): void {
  cached = null;
}

export interface MapNeighbour {
  point: MapPoint;
  /** Whole kilometres as the crow flies (0: less than half); null when either of the two is only shown by its area. */
  km: number | null;
}

/** A producer's own light and the nearest others, for «Naboene» on the profile. Null when the producer is not on the map. */
export function mapNeighbours(agentId: string, count: number, lang: "no" | "en" = "no"): { point: MapPoint; near: MapNeighbour[] } | null {
  const { points } = mapPointsAnswer(undefined, lang);
  const point = points.find((p) => p.id === agentId);
  if (!point) return null;
  const near = points
    .filter((p) => p.id !== agentId)
    .map((p) => ({ point: p, km: haversineDistanceKm(point.lat, point.lng, p.lat, p.lng) }))
    .sort((a, b) => a.km - b.km || a.point.name.localeCompare(b.point.name, "nb"))
    .slice(0, count)
    .map((n) => ({ point: n.point, km: point.exact && n.point.exact ? Math.round(n.km) : null }));
  return { point, near };
}

export interface MapCard {
  /** The goods the profile lists, by name, without prices; at most MAP_CARD_GOODS. */
  goods: string[];
  /** Those of them that are in Norwegian, on a page that is not. */
  goods_nb?: string[];
  /** The start of the profile's own text, for a producer that lists no goods; "" for none. */
  about: string;
  /** The language of `about`, on a page that has another one. */
  about_lang?: string;
}

const MAP_CARD_GOODS = 8;
const MAP_CARD_ABOUT_CHARS = 170;
/** An e-mail, web or street address, or a phone number: the card has none, so none slips in with the text either. */
const CONTACT_IN_TEXT = /@|https?:|www\.|(?:\d[\s.-]?){8}|[a-z0-9æøå-]\.(?:no|com|net|org|shop|store|info|nu|se|dk|eu|as|farm|bio|online)(?![\p{L}\p{N}])|\p{L}(?:veien|vegen|vei|veg|gaten|gata|gate|allé|alléen|plassen|plass|torget|torg|bakken|stien|svingen|ringen|kroken|lia)\s+\d+|\s(?:vei|veg|gate|gt\.)\s*\d+/iu;
/** «45 kr», «kr 45», «45,-»: the card shows no prices, whatever the owner has chosen. */
const PRICE_IN_TEXT = /\d\s*(?:kr(?:oner)?(?!\p{L})|,-)|(?<!\p{L})kr\.?\s*(?:\d|$)|(?<!\p{L})nok\s*\d|\d\s*nok(?!\p{L})/iu;
const notForTheCard = (text: string): boolean => CONTACT_IN_TEXT.test(text) || PRICE_IN_TEXT.test(text);

/** One or two whole sentences of at most MAP_CARD_ABOUT_CHARS; a longer first sentence is cut at a word. */
function opening(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const [first = "", both = ""] = [/^.+?[.!?](?=\s|$)/.exec(clean)?.[0], /^.+?[.!?]\s.+?[.!?](?=\s|$)/.exec(clean)?.[0]];
  if (both && both.length <= MAP_CARD_ABOUT_CHARS) return both;
  const start = first || clean;
  return start.length <= MAP_CARD_ABOUT_CHARS ? start : `${start.slice(0, MAP_CARD_ABOUT_CHARS - 1).replace(/\s+\S*$/, "")}…`;
}

/**
 * What the card of a light says beside the point's own name, place and kinds of goods; null for a producer without a
 * light (buildMapPoints()). The same sources and guards as the profile: no organic claim without a valid Debio
 * status, nothing the owner has hidden, no scraped junk. Reading it is not a visit to the profile.
 * On the English pages the goods and the text are in English where the site has them so, as on the profile.
 */
export function mapCard(agentId: string, lang: "no" | "en" = "no"): MapCard | null {
  const agent = marketplaceRegistry.getActiveAgents().find((a) => a.id === agentId && a.role === "producer");
  const choices = agent && publicFieldChoicesForMany([agentId]).get(agentId);
  if (!agent || !mapPosition(agent, choices)) return null;
  const info = knowledgeService.getAgentInfo(agentId, { debioSwitchOff: debioSwitchOffAgentIds([agentId]).has(agentId) });
  if (!info) return null;
  const knowledge = withoutHiddenFields(info.knowledge, choices);
  const goods = new Map<string, string>();
  for (const p of Array.isArray(knowledge.products) ? knowledge.products : []) {
    const { cleanName, section } = parseProductPrice(typeof p === "string" ? { name: p } as typeof p : p);
    const name = normalizeProse(cleanName) || "";
    if (name && !section && name.length <= 60 && !notForTheCard(name) && !goods.has(name.toLowerCase())) goods.set(name.toLowerCase(), name);
    if (goods.size === MAP_CARD_GOODS) break;
  }
  if (goods.size) {
    const shown = [...goods.values()];
    if (lang === "no") return { goods: shown, about: "" };
    const said = shown.map((name) => translateProductName(name, lang, { organicAllowed: info.agent?.debioVerified === true }));
    const nb = said.filter((name, n) => name === shown[n]);
    return { goods: said, ...(nb.length ? { goods_nb: nb } : {}), about: "" };
  }
  const translated = getPublishedProfileTranslations(getDb(), "rfb", "agent", agentId, lang); // none for the Norwegian pages
  const [text, inEnglish] = [[knowledge.description, translated.description], [knowledge.about, translated.about]].find(([t]) => t && !isJunkDescription(t)) ?? [];
  const said = inEnglish || text;
  const about = said ? opening(normalizeProse(publicOwnerAboutText(agentId, said)) || "") : "";
  return { goods: [], about: notForTheCard(about) ? "" : about, ...(lang === "no" || inEnglish ? {} : { about_lang: "nb" }) };
}
