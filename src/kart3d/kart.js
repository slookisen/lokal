// The entry the pages load (`import("/kart3d/kart-….js")`), after the page itself is ready to use. It draws nothing
// until openMap() is called, and holds no words: every text the visitor reads belongs to the page.
import { NorwayMap } from "./norge.js";
import { loadTerrain } from "./terreng.js";
import { Pace } from "./takt.js";
import { createRenderer } from "./tegner.js";

export { mixMoods, MOODS } from "./lys.js";
export { toPlane } from "./projeksjon.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Opens the map in `canvas`. Resolves to null when this machine should keep the still picture; rejects when a file
 * could not be loaded. `points`: GET /api/kart/rfb. `small`: the size for phones. `onFail(why)` is called at most
 * once, when the machine turns out too slow ("slow") or loses the picture ("lost"): the page then goes back to its
 * still picture. A picture lost on the way in calls it before this resolves to null. `near`: naer.js, for a map that can
 * go close to a farm. `tint`: norge.js. `dress(map)` may hang more in the map before it is made ready. The page moves `map.camera` and calls draw() for each frame.
 */
export async function openMap(canvas, { points, small, near = null, tint = null, dress = null, onFail }) {
  const renderer = createRenderer(canvas);
  if (!renderer) return null;
  let failed = false;
  const fail = (why) => { if (!failed) { failed = true; onFail?.(why); } };
  const onLost = (e) => { e.preventDefault(); fail("lost"); };
  canvas.addEventListener("webglcontextlost", onLost);

  let map;
  let width = 1;
  let height = 1;
  const resize = (w, h) => {
    width = Math.max(1, w);
    height = Math.max(1, h);
    renderer.setSize(width, height, false);
    map.camera.aspect = width / height;
    map.camera.updateProjectionMatrix();
  };
  const close = () => {
    canvas.removeEventListener("webglcontextlost", onLost);
    map?.dispose();
    renderer.dispose();
  };
  try {
    map = new NorwayMap(await loadTerrain({ small }), points, { small, near, tint });
    dress?.(map);
    resize(canvas.clientWidth, canvas.clientHeight);
    await map.prepare(renderer, pause);
  } catch (err) {
    close();
    throw err;
  }
  if (failed) { // the graphics card was lost on the way: there is no map to hand over
    close();
    return null;
  }
  const device = window.devicePixelRatio || 1;
  const pace = new Pace({
    max: Math.min(device, small ? 2 : 1.6), floor: Math.min(device, small ? 1 : 0.8),
    apply: (ratio) => renderer.setPixelRatio(ratio), onSlow: () => fail("slow"),
  });

  let time = 0;
  return {
    map, pace, resize, close,
    get width() { return width; },
    get height() { return height; },
    /** Draws one frame. `elapsed`: seconds since the last one. `still`: the sea, the mist and the stars stand still. */
    draw(elapsed, { still = false } = {}) {
      if (failed) return;
      if (!pace.frame(elapsed)) return;
      if (!still) time += Math.min(elapsed, 0.05);
      map.draw(renderer, time);
    },
    /** toScreen() and lightAt() in the canvas's own CSS pixels. */
    toScreen: (position) => map.toScreen(position, width, height),
    lightAt: (x, y, reach) => map.lightAt(x, y, width, height, reach),
  };
}
