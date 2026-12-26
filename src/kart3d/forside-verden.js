// The front page's map with cards: the same shots down the page as scene.js, drawn in the world the cards fly in
// (verden.js), with the map layer on top (kartlag.js). forside.js uses it as it uses scene.js.
import { around, clamp } from "./kamera.js";
import { MapLayer } from "./kartlag.js";
import { mixShots, shotAt } from "./scene.js";
import { toward } from "./sloyfe.js";
import { openWorld } from "./verden.js";

const ease = (t) => t * t * t * (t * (t * 6 - 15) + 10);

/** As openScene() in scene.js, and `layer`: what MapLayer needs from the page. The scene has the layer as `layer`. */
export async function openScene(canvas, { points, small, shots, step, onFrame, onFail, layer: page, nearUrl }) {
  const world = await openWorld(canvas, { points, small, nearUrl, onFail });
  if (!world) return null;
  let list = null;
  let size = "";
  let current = 0;
  let goal = null; // gives the shot a search flies to
  let shown = null; // that shot as drawn, on its way
  let weight = 0;
  let look = null; // who is lit by the page

  /** The page's own view: where the page is among its shots, or the shot of a search. */
  const shot = (seconds) => {
    const now = `${world.width}x${world.height}`;
    if (now !== size) { size = now; list = shots(world.at); }
    const at = clamp(step(), 0, list.length - 1);
    current = seconds ? toward(current, at, seconds, 0.12) : at;
    const focus = goal?.();
    weight = toward(weight, focus && current < 0.4 ? 1 : 0, seconds, 0.4);
    let drawn = shotAt(list, current);
    const near = (from, to) => from.map((x, i) => toward(x, to[i], seconds, 0.35));
    if (focus) shown = shown ? { ...focus, p: near(shown.p, focus.p), l: near(shown.l, focus.l) } : focus;
    else if (weight < 0.005) shown = null;
    if (shown && weight > 0.001) {
      const t = ease(weight);
      drawn = { ...mixShots(drawn, { ...shown, s: drawn.s }, t), s: drawn.s };
      drawn.p = [drawn.p[0], drawn.p[1] + Math.sin(t * Math.PI) * 0.6, drawn.p[2]]; // over the mountains, not through them
    }
    return around(drawn);
  };
  const home = (options) => world.go({ near: null, farm: null, light: look, shot }, options);
  home({ cut: true });

  const layer = new MapLayer(world, { ...page, points, home });
  const scene = {
    layer, at: world.at, stop: world.stop, ring: world.ring, positionOf: world.positionOf, toScreen: world.toScreen, lightAt: world.lightAt,
    get paused() { return world.paused; }, set paused(value) { world.paused = value; },
    get width() { return world.width; }, get height() { return world.height; },
    get flown() { return weight; },
    select(ids, how) { look = ids ? { ids, ...how } : null; if (!layer.busy) world.light(look); },
    fly(next) { goal = next; layer.closeCard({ stay: true }); if (!layer.explorer) home(); },
  };
  world.onFrame(() => onFrame?.(scene));
  return scene;
}
