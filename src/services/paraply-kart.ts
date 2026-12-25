/**
 * The lights on agentplatform.no's front page: where the listings of the three services are, and nothing else. The
 * answer has no id, name or link, and every position is rounded to 0.01 degree (about a kilometre). Places that share
 * a position after the rounding are one light.
 *
 * Who is on it is each service's own map or public list, with its own rules:
 *   rfb          the points of its map (services/rfb-kart.ts): not hidden, and not where the owner shows only the place.
 *   experiences  the markers of its two maps (experience-store.ts): published experiences and farm sales with a pin.
 *   dental       the clinics it counts (dental-store.ts), but none that is registered at its owner's home.
 *
 * { rfb: [lat, lng, lat, lng, …], experiences: […], dental: […] } in hundredths of a degree; src/kart3d/paraply-scene.js reads it.
 */
import { gzipSync } from "node:zlib";
import type { CatalogVertical } from "./honest-count";

export type UmbrellaPoints = Record<CatalogVertical, number[]>;
export type ReadPlaces = (vertical: CatalogVertical) => Array<{ lat: number; lng: number }>;

/** How long one built answer is reused here, and again in the browser: a listing that is hidden can stay a nameless light for twice as long. */
export const UMBRELLA_POINTS_TTL_MS = 10 * 60_000;
/** A service that gave nothing (its database not ready at a cold start) is asked again sooner. */
export const UMBRELLA_POINTS_RETRY_MS = 30_000;

// require() at the call: importing the stores at load would capture the vertical databases too early (honest-count.ts).
function readPlaces(vertical: CatalogVertical): Array<{ lat: number; lng: number }> {
  if (vertical === "rfb") return (require("./rfb-kart") as typeof import("./rfb-kart")).mapPointsAnswer().points;
  if (vertical === "dental") return (require("./dental-store") as typeof import("./dental-store")).listHonestDentalPlaces();
  const store = require("./experience-store") as typeof import("./experience-store");
  return [
    ...store.listPublishedExperienceMapPoints().map((p) => ({ lat: p.loc_lat, lng: p.loc_lon })),
    ...store.listGardssalgProviderMapPoints().map((p) => ({ lat: p.lat, lng: p.lon })),
  ];
}

/** Rounded, each place once, and only in Norway: a position of 0, 0 is no place. */
export function lightsOf(places: Array<{ lat: number; lng: number }>): number[] {
  const seen = new Set<string>();
  const flat: number[] = [];
  for (const p of places) {
    const [lat, lng] = [Math.round(p.lat * 100), Math.round(p.lng * 100)];
    if (!(lat >= 5750 && lat <= 7150 && lng >= 400 && lng <= 3150) || seen.has(`${lat},${lng}`)) continue;
    seen.add(`${lat},${lng}`);
    flat.push(lat, lng);
  }
  return flat;
}

export interface UmbrellaPointsAnswer { json: Buffer; gzip: Buffer }

/** A service that fails leaves its lights out; the page still has the others. */
export function createUmbrellaPoints(read: ReadPlaces = readPlaces, now: () => number = Date.now): () => UmbrellaPointsAnswer {
  let cache: { until: number; answer: UmbrellaPointsAnswer } | null = null;
  return () => {
    if (cache && now() < cache.until) return cache.answer;
    const lights = (vertical: CatalogVertical): number[] => {
      try {
        return lightsOf(read(vertical));
      } catch (err) {
        console.error(`[agentplatform] no lights for ${vertical}:`, err);
        return [];
      }
    };
    const points: UmbrellaPoints = { rfb: lights("rfb"), experiences: lights("experiences"), dental: lights("dental") };
    const json = Buffer.from(JSON.stringify(points), "utf8");
    const whole = Object.values(points).every((flat) => flat.length > 0);
    cache = { until: now() + (whole ? UMBRELLA_POINTS_TTL_MS : UMBRELLA_POINTS_RETRY_MS), answer: { json, gzip: gzipSync(json, { level: 9 }) } };
    return cache.answer;
  };
}
