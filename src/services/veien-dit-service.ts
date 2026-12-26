/**
 * veien-dit-service.ts — «Veien dit»: from a visitor's position to ONE profile
 * (A2A dev-request 2026-12-25-veien-dit-kart-paa-profilene, slice S2).
 *
 * The answer is one of three (VeienDitSvar):
 *   rute     the driving line, km, minutes and whether there is a ferry. Only
 *            for a profile on the corridor's allow-list of exact positions
 *            (isCorridorPrecise / precisionFromGeocodeConfidence).
 *   omraade  the place the profile states and the driving distance to the
 *            CENTRE of that place, to the nearest 5 km. The stored point of an
 *            inexact profile is not used, not even for a check: it can be a
 *            seed-time guess. The centre comes from the geocoder, and only
 *            when the name means one place (statedPlaceCentre).
 *   ingen    everything else, without a reason: an owner who shows the place
 *            only, a hidden sole proprietorship, an unknown place, a robot, a
 *            visitor too far away, a spent quota and a silent provider look
 *            the same. A straight line is never offered instead.
 * null = no such public profile on this platform (unknown id, hidden, paused,
 * unvetted, merged or another platform's: all alike).
 *
 * The visitor's position: rounded to three decimals before anything is done
 * with it, sent to the road router and nowhere else. It is in no log line:
 * errors from fetch can hold the address that was asked for (with the position
 * and the token), so only a fixed code is logged.
 *
 * Nothing from the router is kept (Mapbox Product Terms 2.10.1): no cache, no
 * row. One answer is at most one counted call (mapbox-budget.ts).
 */

import { getDb as getRfbDb } from "../database/init";
import { getDb as getVerticalDb } from "../database/db-factory";
import { publicFieldChoices, hidesAddress } from "../owner-features/enforce";
import { isDelistedAgentId, publicListableSql } from "./agent-visibility";
import { PUBLISH_GATE_SQL } from "./experience-store";
import { FYLKE_BOUNDS, inBounds } from "./fylke-bounds";
import { findKommune2024Matches } from "./fylke-2024-migration";
import { gardssalgEnkAddressHiddenSql } from "./gardssalg-enk-address";
import { gardssalgVisibleSql } from "./gardssalg-visibility";
import { haversineDistanceKm, isPlausibleNorwayCoord } from "./geo-distance";
import { geocodingService, placeTypeTier, townPosition, type GeoResult } from "./geocoding-service";
import { tryConsumeMapboxCall } from "./mapbox-budget";
import { placeByName } from "./producer-fylke";
import { isNyeForsiderPreview } from "./rfb-nye-forsider-flags";
import { isCorridorPrecise, precisionFromGeocodeConfidence } from "./route-corridor-service";
import { simplifyPolyline, toleranceForMetres, type LatLng } from "./route-geometry";
import { classifyUA, isScannerUA } from "./traffic-classifier";

export type VeienDitPlatform = "rfb" | "opplevagent";

export type VeienDitSvar =
  | { resultat: "rute"; linje: Array<[number, number]>; km: number; minutter: number; ferge: boolean }
  | { resultat: "omraade"; sted: string; km: number }
  | { resultat: "ingen" };

const INGEN: VeienDitSvar = { resultat: "ingen" };

/** Farther away than this (as the crow flies) there is no answer. */
export const MAX_AVSTAND_KM = 1500;
/** The router has this long to answer, body included. */
export const ROUTER_TIMEOUT_MS = 6000;

const FLAGS: Record<VeienDitPlatform, string> = {
  rfb: "VEIEN_DIT_RFB_ENABLED",
  opplevagent: "VEIEN_DIT_OPPLEVAGENT_ENABLED",
};

/** Off by default; read on every request. Rett fra Bonden's is also on for a browser in the secret preview. */
export function isVeienDitEnabled(platform: VeienDitPlatform, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[FLAGS[platform]];
  return v === "1" || v === "true" || (platform === "rfb" && isNyeForsiderPreview());
}

/** Three decimals, about 100 m. */
export function roundPosition(p: LatLng): LatLng {
  const r = (n: number) => Math.round(n * 1000) / 1000;
  return { lat: r(p.lat), lng: r(p.lng) };
}

// ── The profile ──────────────────────────────────────────────────────

interface Profile {
  /** The owner's choice or the ENK rule: nothing about the way there. */
  hidden: boolean;
  /** Set only for an exact position; an inexact one never leaves the lookup. */
  exact: LatLng | null;
  place: { kommune?: string | null; kommunenummer?: string | null; fylke?: string | null; name?: string | null };
}

function exactPoint(precision: string | null, lat: unknown, lng: unknown): LatLng | null {
  return isCorridorPrecise(precision) && isPlausibleNorwayCoord(lat as number, lng as number)
    ? { lat: lat as number, lng: lng as number }
    : null;
}

/** The gates of loadRfbCandidates() (route-corridor-service.ts), by id. */
function rfbProfile(id: string): Profile | null {
  if (isDelistedAgentId(id)) return null;
  const db = getRfbDb();
  const row = db.prepare(
    `SELECT city, lat, lng, geo_precision FROM agents
      WHERE id = ? AND is_active = 1 AND umbrella_type IS NULL AND role = 'producer'
        AND (is_vetted IS NULL OR is_vetted = 1) AND ${publicListableSql()}`,
  ).get(id) as { city: string | null; lat: number | null; lng: number | null; geo_precision: string | null } | undefined;
  if (!row) return null;
  return {
    hidden: hidesAddress(publicFieldChoices(id, { db })),
    exact: exactPoint(row.geo_precision, row.lat, row.lng),
    place: { name: row.city },
  };
}

/** A drink producer (experience_providers) or a published experience, by id. */
function opplevagentProfile(id: string): Profile | null {
  const db = getVerticalDb("experiences");
  const p = db.prepare(
    `SELECT kommune, kommunenummer, poststed, fylke, lat, lon, geocode_confidence, ${gardssalgEnkAddressHiddenSql()} AS hidden
       FROM experience_providers WHERE id = ? AND ${gardssalgVisibleSql("web")}`,
  ).get(id) as any;
  if (p) {
    return {
      hidden: !!p.hidden,
      exact: exactPoint(precisionFromGeocodeConfidence(p.geocode_confidence), p.lat, p.lon),
      place: { kommune: p.kommune, kommunenummer: p.kommunenummer, fylke: p.fylke, name: p.poststed },
    };
  }
  // An experience can stand at its provider's own address, so the provider's ENK rule applies to it too.
  const e = db.prepare(
    `SELECT e.kommune, e.fylke, e.loc_lat, e.loc_lon, e.geo_precision,
            (p.id IS NOT NULL AND ${gardssalgEnkAddressHiddenSql("p")}) AS hidden
       FROM experiences e LEFT JOIN experience_providers p ON p.id = e.provider_id
      WHERE e.id = ? AND ${PUBLISH_GATE_SQL}`,
  ).get(id) as any;
  if (!e) return null;
  return {
    hidden: !!e.hidden,
    exact: exactPoint(e.geo_precision, e.loc_lat, e.loc_lon),
    place: { kommune: e.kommune, fylke: e.fylke },
  };
}

// ── The centre of the place a profile states ─────────────────────────

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const withoutKommuneWord = (name: string): string => name.replace(/\s+kommune$/i, "");

/** The point, when it is a place (not a region or a fylke), in the fylke the name belongs to, and no producer's own position. */
function trustedCentre(geo: GeoResult | null, fylke: string): LatLng | null {
  if (!geo || geo.source === "database" || geo.source === "cache") return null;
  if (placeTypeTier(geo.placeType) === placeTypeTier("Landskapsområde") || geo.placeType === "Fylke") return null;
  return inBounds(FYLKE_BOUNDS[fylke], geo.lat, geo.lng) ? { lat: geo.lat, lng: geo.lng } : null;
}

/**
 * The stated place and its centre, or null when the name is not one known
 * place. The kommune goes first, as on Opplevagent's profiles
 * (gardssalgPlaceLabel). geocode() is not used: it can answer with another
 * producer's stored position.
 */
export async function statedPlaceCentre(place: Profile["place"]): Promise<{ sted: string; centre: LatLng } | null> {
  const kommune = text(place.kommune);
  if (kommune) {
    const name = withoutKommuneWord(kommune);
    let matches = findKommune2024Matches(name);
    // «Herøy» and «Våler» are two kommuner each: the row's own number or fylke must say which.
    if (matches.length > 1) {
      const nr = text(place.kommunenummer);
      const fylke = text(place.fylke);
      const byNumber = matches.filter((m) => m.kommunenummer === nr);
      matches = byNumber.length === 1 ? byNumber : matches.filter((m) => m.fylkesnavn === fylke);
    }
    if (matches.length !== 1) return null;
    const fylke = matches[0].fylkesnavn;
    // The town first: the register's point for Oslo kommune lies in the forest north of the city.
    const town = townPosition(name);
    const centre = town && inBounds(FYLKE_BOUNDS[fylke], town.lat, town.lng)
      ? town
      : trustedCentre(await geocodingService.geocodeKommune(name, matches[0].kommunenummer), fylke);
    return centre && { sted: kommune, centre };
  }
  const name = text(place.name);
  if (!name) return null;
  const { fylke, kommuneBounds } = placeByName(name);
  // kommuneBounds: the name is also a place in another fylke («Nes», «Sande»).
  if (!fylke || kommuneBounds) return null;
  const centre = trustedCentre(await geocodingService.geocodePlaceForBackfill(withoutKommuneWord(name)), fylke);
  return centre && { sted: name, centre };
}

// ── The road router ──────────────────────────────────────────────────

let fetchImpl: typeof fetch = (...args: Parameters<typeof fetch>) => fetch(...args);
let timeoutMs = ROUTER_TIMEOUT_MS;

/** Test-only: the fetch and the time limit used for the router. Pass nothing to restore. */
export function __setVeienDitRouterForTesting(impl?: typeof fetch, limitMs: number = ROUTER_TIMEOUT_MS): void {
  fetchImpl = impl || ((...args: Parameters<typeof fetch>) => fetch(...args));
  timeoutMs = limitMs;
}

interface RouterUrl { url: string; metered: boolean }

/**
 * The address to ask: Mapbox, or a self-hosted OSRM when ROUTING_PROVIDER says
 * so (resolveRouteProvider's rules, the public demo server refused). Null when
 * neither is set up; ROUTING_FALLBACK's straight line does not apply here.
 * `line`: with the geometry and the steps (a step's `mode` marks a ferry).
 */
function routerUrl(from: LatLng, to: LatLng, line: boolean, env: NodeJS.ProcessEnv): RouterUrl | null {
  const points = `${from.lng.toFixed(3)},${from.lat.toFixed(3)};${to.lng.toFixed(6)},${to.lat.toFixed(6)}`;
  const query = line ? "geometries=geojson&overview=full&steps=true" : "overview=false&steps=false";
  const choice = (env.ROUTING_PROVIDER || "mapbox").toLowerCase();
  if (choice === "osrm") {
    const base = (env.OSRM_BASE_URL || "").trim().replace(/\/+$/, "");
    if (!base || /router\.project-osrm\.org/i.test(base)) return null;
    return { url: `${base}/route/v1/driving/${points}?${query}`, metered: false };
  }
  const token = (env.MAPBOX_ACCESS_TOKEN || "").trim();
  if (choice !== "mapbox" || !token) return null;
  return { url: `https://api.mapbox.com/directions/v5/mapbox/driving/${points}?${query}&access_token=${encodeURIComponent(token)}`, metered: true };
}

/** The first route of the answer, or null. The only place that charges the quota, once. */
async function askRouter(from: LatLng, to: LatLng, line: boolean): Promise<any | null> {
  const router = routerUrl(from, to, line, process.env);
  if (!router) return null;
  if (router.metered && !tryConsumeMapboxCall()) return null;
  try {
    const res = await fetchImpl(router.url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) {
      console.error(`[veien-dit] router answered ${Number(res.status)}`);
      return null;
    }
    const data: any = await res.json();
    const route = data?.routes?.[0];
    return Number.isFinite(route?.distance) && Number.isFinite(route?.duration) ? route : null;
  } catch (err) {
    // Never the error itself: its message or cause can hold the address asked for.
    const name = (err as { name?: unknown } | null)?.name;
    console.error(`[veien-dit] router did not answer (${name === "TimeoutError" || name === "AbortError" ? "timeout" : "error"})`);
    return null;
  }
}

/**
 * The line to draw, as [lat, lng]: simplified by 20 m on short trips and up to
 * 300 m on long ones, then rounded to four decimals (about 10 m). Its start is
 * the road nearest the ROUNDED position, so it says no more than that.
 */
export function displayLine(coordinates: unknown, km: number): Array<[number, number]> | null {
  if (!Array.isArray(coordinates)) return null;
  const points = coordinates
    .filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]))
    .map((c) => ({ lat: c[1] as number, lng: c[0] as number }));
  if (points.length < 2) return null;
  const metres = Math.min(300, Math.max(20, km));
  const r = (n: number) => Math.round(n * 10_000) / 10_000;
  return simplifyPolyline(points, toleranceForMetres(metres)).map((p) => [r(p.lat), r(p.lng)]);
}

/** Does a leg go by ferry? Null when the answer has no steps to tell from. Mapbox and OSRM mark it alike. */
export function hasFerry(route: any): boolean | null {
  const legs: any[] = Array.isArray(route?.legs) ? route.legs : [];
  if (legs.length === 0 || legs.some((l) => !Array.isArray(l?.steps) || l.steps.length === 0)) return null;
  return legs.some((l) => l.steps.some((s: any) => s?.mode === "ferry"));
}

// ── The answer ───────────────────────────────────────────────────────

const tooFar = (a: LatLng, b: LatLng) => haversineDistanceKm(a.lat, a.lng, b.lat, b.lng) > MAX_AVSTAND_KM;

/** Mapbox Product Terms 1.9: a call needs a person's action. Assistants' fetchers are not one here either. */
export function isPersonsBrowser(userAgent: string): boolean {
  return classifyUA(userAgent) === "human" && !isScannerUA(userAgent);
}

export async function veienDit(
  platform: VeienDitPlatform, id: string, position: LatLng, userAgent: string,
): Promise<VeienDitSvar | null> {
  const from = roundPosition(position);
  const profile = platform === "rfb" ? rfbProfile(id) : opplevagentProfile(id);
  if (!profile) return null;
  // The robot check comes before the place lookup, so a robot causes no outbound call at all.
  if (profile.hidden || !isPersonsBrowser(userAgent)) return INGEN;

  if (profile.exact) {
    if (tooFar(from, profile.exact)) return INGEN;
    const route = await askRouter(from, profile.exact, true);
    if (!route) return INGEN;
    const km = route.distance / 1000;
    const linje = displayLine(route.geometry?.coordinates, km);
    const ferge = hasFerry(route);
    if (!linje || ferge === null) return INGEN;
    return { resultat: "rute", linje, km: Math.round(km * 10) / 10, minutter: Math.round(route.duration / 60), ferge };
  }

  const stated = await statedPlaceCentre(profile.place);
  if (!stated || tooFar(from, stated.centre)) return INGEN;
  const route = await askRouter(from, stated.centre, false);
  if (!route) return INGEN;
  return { resultat: "omraade", sted: stated.sted, km: Math.round(route.distance / 5000) * 5 };
}
