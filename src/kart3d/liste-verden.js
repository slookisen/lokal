// What a page with a list of producers shows on the map (liste.js), loaded once the page is ready to use.
import { upright } from "./kartlag.js";
import { groupView } from "./utsnitt.js";

export { openWorld } from "./verden.js";
export { MapLayer, upright } from "./kartlag.js";
export { Numbers } from "./tall.js";

const COUNTRY = 11; // seen from farther away than this, a group is as good as the whole country
const CLOSE = 3.4; // nearer than this, the ground close by is fetched

/** The whole country: under the words on a phone held upright, else beside them. */
function country(world) {
  const sway = (much) => Math.sin(world.time * 0.05) * much;
  return () => (upright.matches
    ? { l: [-0.05, 0, 4.6], r: 15.2, a: 0.02 + sway(0.03), e: 0.98, f: 44, o: [0, 0.1], s: "dawn" }
    : { l: [0.1, 0, 4.4], r: 10.6, a: 0.04 + sway(0.04), e: 0.84, f: 42, o: [-0.24, 0], s: "dawn" });
}

/**
 * The map's view of a list. `ids`: everyone in it who has a light, in the list's order. `first`: how many of them the
 * picture is to hold: the best hits of a search, all in a county. `area`: the free part of the window, 0-1, as in fitTo().
 */
export function listView(world, { ids, first, area }) {
  const far = { near: null, farm: null, mist: 0.4, shot: country(world) };
  if (!ids.length) return { ...far, light: null };
  const chosen = ids.slice(0, first);
  const fit = { nearest: 0.55, ...(upright.matches && chosen.length > 40 ? { spare: 0.06 } : {}) };
  const dawn = groupView(world, chosen, area, fit);
  const here = dawn?.();
  if (!here) return { ...far, light: null };
  if (upright.matches && here.r > COUNTRY) return { ...far, light: { ids, hit: 1.6, rest: 0.16, beams: ids.length < 60 } };
  const [x, , z] = here.l;
  const off = (id) => { const at = world.positionOf(id); return Math.hypot(at[0] - x, at[2] - z); };
  const middle = here.r < CLOSE ? chosen.filter((id) => world.positionOf(id)).reduce((a, b) => (off(b) < off(a) ? b : a)) : null;
  return {
    near: middle && world.byId.get(middle), farm: null, mist: 0.55,
    light: { ids, hit: 1.3, rest: 0.16, beams: ids.length < 40 },
    shot: here.r < 1.9 ? groupView(world, chosen, area, { ...fit, s: "evening" }) : dawn,
  };
}
