// The entry the pages load (`import("/kart3d/kart-….js")`), after the page itself is ready to use. It draws nothing
// until openMap() is called, and holds no words: every text the visitor reads belongs to the page.
import { LinearSRGBColorSpace, NoToneMapping, WebGLRenderer } from "./tre.js";
import { NorwayMap } from "./norge.js";
import { loadTerrain } from "./terreng.js";
import { Pace } from "./takt.js";

export { mixMoods, MOODS } from "./lys.js";
export { toPlane } from "./projeksjon.js";

/** A graphics card drawn by the processor: the still picture is better. */
const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render/i;

/** Null when this browser has no graphics card fit for the map. */
function createRenderer(canvas) {
  // Asked for here: three.js would write an error to the console where there is none.
  const context = canvas.getContext("webgl2", {
    alpha: false, antialias: true, powerPreference: "high-performance", failIfMajorPerformanceCaveat: true,
  });
  if (!context) return null;
  // Chrome and Safari answer «WebKit WebGL» and give the card's name through an extension; Firefox gives it at once,
  // and warns in its console when the extension is asked for.
  let card = String(context.getParameter(context.RENDERER));
  if (card.startsWith("WebKit")) {
    const info = context.getExtension("WEBGL_debug_renderer_info");
    if (info) card = String(context.getParameter(info.UNMASKED_RENDERER_WEBGL));
  }
  if (SOFTWARE.test(card)) return null;
  const renderer = new WebGLRenderer({ canvas, context });
  renderer.outputColorSpace = LinearSRGBColorSpace;
  renderer.toneMapping = NoToneMapping;
  renderer.autoClear = false;
  renderer.setClearColor(0, 1);
  return renderer;
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Opens the map in `canvas`. Resolves to null when this machine should keep the still picture; rejects when a file
 * could not be loaded. `points`: GET /api/kart/rfb. `small`: the size for phones. `onFail(why)` is called at most
 * once, when the machine turns out too slow ("slow") or loses the picture ("lost"): the page then goes back to its
 * still picture. A picture lost on the way in calls it before this resolves to null. The page moves `map.camera` and
 * calls draw() for each frame.
 */
export async function openMap(canvas, { points, small, onFail }) {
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
    map = new NorwayMap(await loadTerrain({ small }), points, { small });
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
