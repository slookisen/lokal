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
 */
import { gzipSync } from "node:zlib";
import { getDb } from "../database/init";
import { hidesAddress, publicFieldChoicesForMany, type PublicFieldChoices } from "../owner-features/enforce";
import { slugify } from "../utils/slug";
import { isValidLatLng } from "../utils/geo-query";
import { isAsPublicView } from "./agent-visibility";
import { isExactPrecision } from "./geo-precision";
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

/** The profile's path, as every list on the site links it. */
export function producerPath(name: string): string {
  return `/produsent/${slugify(name)}`;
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
  json: Buffer;
  gzip: Buffer;
}

/**
 * How long one built answer is reused, here and in the browser (seconds). A profile that is hidden can therefore stay
 * on the map for up to two minutes after it has left the lists.
 */
export const MAP_POINTS_MAX_AGE_S = 60;

let cached: { db: unknown; builtAt: number; answer: MapPointsAnswer } | null = null;

function buildAnswer(): MapPointsAnswer {
  const points = buildMapPoints();
  const json = Buffer.from(JSON.stringify({ count: points.length, points }), "utf8");
  return { json, gzip: gzipSync(json, { level: 9 }) };
}

/**
 * The answer of GET /api/kart/rfb, built at most once a minute. The
 * admin's «as public» view shows the test producer, so it neither reads nor
 * fills the shared answer (as getActiveAgents() does with its own cache).
 */
export function mapPointsAnswer(now: number = Date.now()): MapPointsAnswer {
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
