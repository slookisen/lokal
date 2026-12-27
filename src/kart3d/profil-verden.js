// What the profile page shows on the map (profil.js), loaded once the page is ready to use.
import { farmView, fitTo, groupView, withoutPlace } from "./utsnitt.js";
import { upright } from "./kartlag.js";
import { toScene } from "./projeksjon.js";
import { clamp, mix, smooth } from "./kamera.js";
import { besidePanel, evenRoad, freeArea, roadOnMap } from "./ruta.js";

export { openWorld } from "./verden.js";
export { MapLayer } from "./kartlag.js";

/** The producer's own land, and the same light among its neighbours. A producer without a light gets the country. */
export function profileViews(world, id, near) {
  const point = id === null ? null : world.byId.get(id);
  const country = () => ({
    near: null, farm: null, light: null,
    shot: () => (upright.matches
      ? { p: [-2.0, 7.2, 13.6], l: [-0.15, 0, 4.1], f: 41, o: [0, -0.12], s: "evening" }
      : { p: [-3.7, 3.9, 10.6], l: [0.4, 0, 2.6], f: 34, o: [-0.15, 0], s: "evening" }),
  });
  if (!point) return { top: country, near: country };
  const all = [id, ...near];
  return {
    top: () => ({
      near: point, farm: id, light: { ids: [id], hit: 1.6, rest: 0.5 },
      shot: farmView(world, id, upright.matches ? { r: 0.19, where: [0.5, 0.31], f: 42, e: 0.42 } : { r: 0.16, where: [0.67, 0.42] }),
    }),
    near: () => ({
      near: point, farm: null, light: { ids: all, hit: 1.5, rest: 0.12 },
      shot: groupView(world, all, upright.matches ? [0.12, 0.12, 0.88, 0.42] : [0.46, 0.18, 0.92, 0.84], { s: "evening", nearest: 0.3, e: 0.78 }),
    }),
  };
}

const CLOSE = 2.7; // seen from nearer than this, the finer ground around the farm shows
const OVER = 25; // metres over the ground, as the farm's own light
const STEP = 6; // pixels

/**
 * Draws the road to the farm (`line`: [[lat, lng], …], «Veien dit») and gives { view, ends, close }: the view that holds
 * all of it in the part of the window the panel leaves free, and the names at its two ends (kartlag.js). Null when it is
 * not on the map. `pressed`: the visitor has just asked for it, and is not reading something else while the map comes.
 */
export function openRoad(world, id, line, { panel, menu, buttons, pressed = true }) {
  const { map } = world;
  const found = world.positionOf(id) && roadOnMap(line);
  if (!found) return null;
  const { road, whole } = found;
  const onGround = ([u, v]) => { const m = map.metresIn(u, v); return m === null ? map.at(u, v, OVER) : toScene(u, v, m + OVER); };
  const all = [...road.map(([u, v]) => map.at(u, v)), [...world.positionOf(id)]];
  const reach = all.reduce((most, p) => Math.max(most, Math.hypot(p[0] - all[0][0], p[2] - all[0][2])), 0);
  const e = mix(0.8, 0.96, smooth(3, 10, reach)); // the longer, the more from above: else the far end lies behind the curve of the earth
  const roomOver = (height) => Math.max(innerHeight * 0.46, innerHeight - height); // what the map gets over the panel, in a low window
  /**
   * Where the panel is, the window with the top of the map's own buttons, and where the page's menu ends. For somebody
   * who has read on past the panel's top, it is where it will be when they come back up.
   */
  const page = () => {
    const now = panel.getBoundingClientRect();
    const top = Math.max(0, menu?.getBoundingClientRect().bottom ?? 0);
    const box = now.top >= top && now.top < innerHeight ? now : { top: Math.min(now.top + scrollY, roomOver(now.height)), right: now.right, height: now.height };
    const row = buttons.getBoundingClientRect(); // not shown yet when the answer came before the map: then about as high as they are
    const floor = row.height ? row.top : innerHeight - 90;
    const window = { width: innerWidth, height: innerHeight, floor: floor > innerHeight / 2 && floor < innerHeight ? floor : innerHeight };
    return [box, window, top];
  };
  /**
   * In a low window the map gets the upper part, and what there is no room for of the panel is a scroll away. Somebody
   * who has read on is left where they are, unless it is what they just `asked` for.
   */
  function makeRoom(asked) {
    const now = panel.getBoundingClientRect();
    const [box, window, top] = page();
    const down = roomOver(now.height) - now.top;
    const here = now.top < innerHeight && (asked ? now.bottom > 0 : now.top >= top);
    if (here && down > 1 && !besidePanel(box, window, top)) scrollBy({ top: -down, behavior: "instant" });
  }

  let [size, wide] = ["", 0];
  let shot = null;
  const fit = () => {
    const now = `${world.width}x${world.height}`;
    if (now !== size) {
      // Again when the phone is turned, but not when its address bar comes and goes.
      if (world.width !== wide) { makeRoom(!wide && pressed); wide = world.width; }
      size = now; shot = fitTo(world, all, freeArea(world, ...page()), { e, f: 36, nearest: 0.2, spare: 0 });
    }
    return shot;
  };
  let drawnOn = []; // the ground and the size of the window the line was drawn for
  function draw(again) {
    const { r, f } = fit();
    const places = evenRoad(road, (STEP * 200 * Math.tan((f * Math.PI) / 360) * r) / world.height).map(onGround);
    const [end, light] = [places.at(-1), [...world.positionOf(id)]];
    if (Math.hypot(light[0] - end[0], light[2] - end[2]) < 0.012) places.push(light); // from the road up to the farm's light
    world.road(places, 3.2, { again, lift: 0 });
    drawnOn = [map.near, map.wide, size];
  }
  draw(false);
  const off = world.onFrame(() => { if (map.near !== drawnOn[0] || map.wide !== drawnOn[1] || size !== drawnOn[2]) draw(true); });
  /** A mark where the visitor is, and the farm's name, moved in from the edge of the window when it must be. */
  function ends(wanted, room) {
    const { name, place } = world.byId.get(id);
    const text = withoutPlace(name, place);
    const half = text.length * 4.3 + 4;
    const [start, goal] = [whole && world.toScreen(onGround(road[0])), world.toScreen(world.positionOf(id))];
    const [mark, words] = [[start.x, start.y + 12, 14, 20], [clamp(goal.x, half + 10, world.width - half - 10), goal.y - 14, half * 2, 22]];
    // On a short road the two are close together: only the page keeps them away, never one the other.
    const [marked, named] = [!!start.inFront && room(...mark, false), goal.inFront && room(...words, false)];
    if (named) { room(...words); wanted.set(id, { text, className: "kl-valgt", at: () => world.positionOf(id), up: 12, within: true }); }
    if (marked) { room(...mark); wanted.set("start", { text: "", className: "kl-fra", at: () => onGround(road[0]), up: -10 }); }
  }
  return {
    view: () => ({
      near: fit().r < CLOSE ? world.byId.get(id) : null, farm: null, mist: 0.35, light: { ids: [id], hit: 1.8, rest: 0.1 },
      shot: () => ({ ...fit(), a: 0.02 + Math.sin(world.time * 0.05) * 0.03, s: "evening" }),
    }),
    ends,
    close() { off(); world.road(null); },
  };
}
