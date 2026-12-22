// Where each producer's light stands. Many producers are only known by their town (`exact: false`), so they share
// one rounded point: they are spread in an even spiral around it, or a town would be one light nobody can tap.
import { toMap, toPlane } from "./projeksjon.js";

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
/** Kilometres between neighbours in a spread-out town. */
const SPACING_KM = 1.3;

/**
 * [{id, lat, lng, exact, …}] to [{point, u, v}] in the same order. A producer outside the map is left out.
 * The spread depends only on which producers share a point, so a light stands still from visit to visit.
 */
export function placePoints(points) {
  const groups = new Map();
  for (const p of points) {
    if (p.exact) continue;
    const key = `${p.lat},${p.lng}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p.id);
  }
  const turn = new Map();
  for (const ids of groups.values()) ids.sort().forEach((id, i) => turn.set(id, i));

  const placed = [];
  for (const point of points) {
    let { u, v } = toPlane(point.lat, point.lng);
    const i = turn.get(point.id) ?? 0;
    if (i > 0) {
      u += Math.cos(i * GOLDEN_ANGLE) * SPACING_KM * Math.sqrt(i);
      v += Math.sin(i * GOLDEN_ANGLE) * SPACING_KM * Math.sqrt(i);
    }
    const m = toMap(u, v);
    if (m.x < 0 || m.x > 1 || m.y < 0 || m.y > 1) continue;
    placed.push({ point, u, v });
  }
  return placed;
}
