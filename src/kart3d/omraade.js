// Where the camera goes after a search.
import { toPlane, toScene } from "./projeksjon.js";

const ends = (spots, key) => [Math.min(...spots.map((spot) => spot[key])), Math.max(...spots.map((spot) => spot[key]))];
const mean = (spots, key) => spots.reduce((sum, spot) => sum + spot[key], 0) / spots.length;

/**
 * The place searched from, how far its hits reach in kilometres, and where the camera aims; null when there is no
 * such area: the hits are from the whole country, or none of them has a light. The radius tells the two apart.
 * `widened` does not: it is true both when the area grew («ost i Voss», 50 km) and when the place was given up.
 * A place without a radius that was not given up is a fylke or a part of the country: the area is where its hits are.
 *   numbered  the hits with a number on the map     own  the visitor's own position, when that was searched from
 */
export function areaOf(answer, numbered, own = null) {
  const place = own ?? answer.place;
  const lights = answer.producers.flatMap((p) => p.position ?? []);
  if ((answer.radius_km === null && answer.widened) || !place || !lights.length) return null;
  const { lat, lng } = place;
  if (answer.radius_km === null) {
    const [south, north] = ends(lights, "lat"), [west, east] = ends(lights, "lng");
    const aim = { lat: (south + north) / 2, lng: (west + east) / 2 };
    const acrossKm = (east - west) * 111 * Math.cos((aim.lat * Math.PI) / 180);
    return { lat, lng, km: Math.max((north - south) * 111, acrossKm) / 2, aim };
  }
  if (answer.widened && numbered.length) {
    // Few or none are at the place itself, and those to the south would be behind the list on a phone.
    const spots = [place, ...numbered.map((p) => p.position)];
    return { lat, lng, km: answer.radius_km, aim: { lat: mean(spots, "lat"), lng: mean(spots, "lng") } };
  }
  const known = answer.producers.slice(0, 12).map((p) => p.distance_km).filter((km) => km !== null);
  return { lat, lng, km: known.length > 2 ? Math.max(...known) : answer.radius_km, aim: { lat, lng } };
}

const NEAREST = 0.75;
const KM_IN_VIEW = 55; // to each side of the aim, on a phone held upright, with the camera at 1
const WIDEST = 200; // the search goes no further before it gives up the place

/**
 * The shot of an area. `gap`: null beside the list; on a phone held upright, where the list is under the map, how far
 * down the picture the aim is to stand, 0 to 1.
 */
export function areaShot({ aim, km }, gap) {
  const { u, v } = toPlane(aim.lat, aim.lng);
  const [x, , z] = toScene(u, v);
  const far = Math.max(NEAREST, Math.min(km, WIDEST) / KM_IN_VIEW);
  return gap === null
    ? { p: [x - 1.0 * far, 1.35 * far, z + 2.05 * far], l: [x, 0, z], f: 32, o: [-0.17, 0] }
    : { p: [x - 0.75 * far, 1.9 * far, z + 2.6 * far], l: [x, 0, z], f: 40, o: [0, 0.5 - gap] };
}

/** Every light in the country beside or over the list, which the overview is not made for. `gap` as in areaShot(). */
export function countryShot(gap) {
  return gap === null
    ? { p: [-0.4, 10, 12], l: [-0.4, 0, 6], f: 51, o: [-0.23, -0.21] }
    : { p: [0.3, 6, 17], l: [-0.1, 0, 8], f: 49, o: [0, 0.5 - gap] };
}
