// The area a search covers, for the camera.

const FIRST = 3; // the numbered hits
const between = (a, b) => ({ lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 });
const mean = (spots, key) => spots.reduce((sum, spot) => sum + spot[key], 0) / spots.length;

/**
 * The place searched from, how far its hits reach in kilometres, and where the camera aims; null when there is no
 * such area: the hits are from the whole country, or none of them has a light. The radius tells the two apart.
 * `widened` does not: it is true both when the area grew («ost i Voss», 50 km) and when the place was given up.
 * `own`: the visitor's own position, when that was searched from.
 */
export function areaOf(answer, own = null) {
  const place = own ?? answer.place;
  const lit = answer.producers.filter((p) => p.position).slice(0, FIRST).map((p) => p.position);
  if (answer.radius_km === null || !place || !lit.length) return null;
  const { lat, lng } = place;
  const known = answer.producers.slice(0, 12).map((p) => p.distance_km).filter((km) => km !== null);
  return {
    lat, lng,
    km: known.length > 2 ? Math.max(...known) : answer.radius_km,
    // In a grown area few or none are at the place itself, and those to the south would be behind the list on a phone.
    aim: answer.widened ? between(place, { lat: mean(lit, "lat"), lng: mean(lit, "lng") }) : { lat, lng },
  };
}

const NEAREST = 0.75;
const KM_IN_VIEW = 55; // to each side of the aim, on a phone held upright, with the camera at 1
const WIDEST = 200; // the search goes no further before it gives up the place

/** How far back the camera stands to show `km` to each side: 1 is the distance the search shots are drawn for. */
export const stepBack = (km) => Math.max(NEAREST, Math.min(km, WIDEST) / KM_IN_VIEW);
