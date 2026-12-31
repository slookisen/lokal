/**
 * Testmiljø: an invented road router, so «Veien dit» and /reise can be tried
 * without a network. It answers as OSRM and Mapbox do, on this server
 * (/testmiljo/ruter, behind the same conditions as the other /testmiljo pages).
 *
 * The route is made up: a bent line, a third longer than straight, at 60 km/h.
 * To a place west of 11° E it takes a ferry, so both kinds can be seen:
 * «Testgården Gratispost» (Brumunddal) has one, «Testgården Låst» (Kongsvinger) none.
 *
 * No imports: boot.ts reads the address before anything else is loaded.
 */

export const ROAD_ROUTER_PATH = "/testmiljo/ruter";

const LONGER = 1.33;
const METRES_PER_SECOND = 60 / 3.6;

/** `points`: «lng,lat;lng,lat», with any stops between. Null when it is not that. */
export function inventedRoute(points: string): object | null {
  const stops = points.split(";").map((p) => p.split(",").map(Number));
  if (stops.length < 2 || stops.some((p) => p.length !== 2 || !p.every(Number.isFinite))) return null;
  const coordinates: number[][] = [stops[0]];
  const legMetres: number[] = [];
  for (let i = 1; i < stops.length; i++) {
    const [[x0, y0], [x1, y1]] = [stops[i - 1], stops[i]];
    const narrow = Math.cos(((y0 + y1) / 2) * (Math.PI / 180));
    legMetres.push(Math.hypot((x1 - x0) * narrow, y1 - y0) * 111_320 * LONGER);
    for (let s = 1; s <= 40; s++) {
      const t = s / 40;
      const bend = Math.sin(t * Math.PI * 3) * Math.sin(t * Math.PI) * 0.12;
      coordinates.push([x0 + (x1 - x0) * t - ((y1 - y0) * bend) / narrow, y0 + (y1 - y0) * t + (x1 - x0) * narrow * bend]);
    }
  }
  const metres = legMetres.reduce((a, b) => a + b, 0);
  const modes = stops[stops.length - 1][0] < 11 ? ["driving", "ferry", "driving"] : ["driving"];
  return {
    code: "Ok",
    routes: [{
      distance: metres, duration: metres / METRES_PER_SECOND, geometry: { type: "LineString", coordinates },
      // One leg per stretch, as the real services answer (the shopping planner reads their duration).
      legs: legMetres.map((m) => ({
        distance: m, duration: m / METRES_PER_SECOND,
        steps: modes.map((mode) => ({ mode, distance: m / modes.length, duration: m / modes.length / METRES_PER_SECOND })),
      })),
    }],
  };
}
