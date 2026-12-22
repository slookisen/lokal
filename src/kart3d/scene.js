// The picture behind the top of the new pages: the map, the camera that follows the page down, and when to draw.
// The page gives the shots; this file knows nothing about the page's sections or words.
import { mixMoods, openMap, toPlane } from "./kart.js";

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const mix = (a, b, t) => a + (b - a) * t;
const mixAll = (a, b, t) => a.map((x, i) => mix(x, b[i], t));
const ease = (t) => t * t * t * (t * (t * 6 - 15) + 10);
/** Moves `from` towards `to`, halfway in `half` seconds, whatever the frame rate. */
const toward = (from, to, seconds, half) => mix(to, from, 2 ** (-seconds / half));

/**
 * A shot: { p: camera, l: looks at, f: lens in degrees, o: picture shifted by this share of its width and height,
 * s: mood }. Between two shots everything is mixed.
 */
export function mixShots(a, b, t) {
  if (t <= 0) return a;
  if (t >= 1) return b;
  return { p: mixAll(a.p, b.p, t), l: mixAll(a.l, b.l, t), f: mix(a.f, b.f, t), o: mixAll(a.o, b.o, t), s: mixMoods(a.s, b.s, t) };
}

/** The shot at `step` among `shots` (0 is the first, 1.5 is between the second and the third). */
export function shotAt(shots, step) {
  const s = clamp(step, 0, shots.length - 1);
  const i = Math.min(shots.length - 2, Math.floor(s));
  return shots.length === 1 ? shots[0] : mixShots(shots[i], shots[i + 1], ease(s - i));
}

const SETTLE_SECONDS = 2.5;

/**
 * Opens the map in `canvas` and draws it. Resolves to null when this machine should keep the still picture.
 *   points   GET /api/kart/rfb's points      small   the size for phones
 *   shots(at)  the shots, from top to bottom; `at(lat, lng)` gives a place in the scene; asked again when the size changes
 *   step()   where the page is among the shots
 *   onFrame(scene)  after each frame, for what the page places on the picture
 *   onFail(why)     the map gave up; the page goes back to the still picture
 */
export async function openScene(canvas, { points, small, shots, step, onFrame, onFail }) {
  let ready = false;
  let early = null; // gave up while it was opening
  const view = await openMap(canvas, { points, small, onFail: (why) => { if (!ready) { early = why; return; } stop(); onFail(why); } });
  if (!view) return null;
  if (early) { view.close(); onFail(early); return null; }
  const { map } = view;
  const at = (lat, lng, metres = 0) => { const { u, v } = toPlane(lat, lng); return map.at(u, v, metres); };
  let list = shots(at);
  let current = clamp(step(), 0, list.length - 1);
  let focus = null; // the shot a search flies to
  let shown = null; // that shot as drawn, on its way
  let weight = 0;
  let time = 0;
  let last = 0;
  let settle = SETTLE_SECONDS;
  let frame = 0;
  let paused = false;
  let visible = true;
  let stopped = false;
  let pointer = [0, 0];
  let lean = [0, 0];
  const rings = [];

  const place = (shot) => {
    const { camera } = map;
    const reach = Math.hypot(...shot.p.map((x, i) => x - shot.l[i])) * 0.022;
    camera.fov = shot.f;
    camera.position.set(
      shot.p[0] + lean[0] * reach + Math.sin(time * 0.11) * reach * 0.7,
      shot.p[1] - lean[1] * reach * 0.5,
      shot.p[2] + Math.cos(time * 0.09) * reach * 0.5,
    );
    camera.lookAt(...shot.l);
    camera.setViewOffset(view.width, view.height, shot.o[0] * view.width, shot.o[1] * view.height, view.width, view.height);
    camera.updateProjectionMatrix();
    map.setMood(shot.s);
  };

  const draw = (now) => {
    frame = 0;
    if (stopped || !visible || document.hidden) return;
    const elapsed = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    const seconds = Math.min(elapsed, 0.05);
    settle -= seconds;
    if (!paused) time += seconds;
    current = toward(current, clamp(step(), 0, list.length - 1), seconds, 0.12);
    lean = lean.map((x, i) => toward(x, paused ? 0 : pointer[i], seconds, 0.35));
    weight = toward(weight, focus && current < 0.4 ? 1 : 0, seconds, 0.4);
    let shot = shotAt(list, current);
    if (focus) shown = shown ? { ...focus, p: shown.p.map((x, i) => toward(x, focus.p[i], seconds, 0.35)), l: shown.l.map((x, i) => toward(x, focus.l[i], seconds, 0.35)) } : focus;
    else if (weight < 0.005) shown = null;
    if (shown && weight > 0.001) {
      const t = ease(weight);
      shot = { ...mixShots(shot, { ...shown, s: shot.s }, t), s: shot.s };
      shot.p = [shot.p[0], shot.p[1] + Math.sin(t * Math.PI) * 0.6, shot.p[2]]; // over the mountains, not through them
    }
    place(shot);
    map.u.uChange.value = Math.min(1, map.u.uChange.value + seconds * 1.1);
    map.u.uRise.value = Math.min(1, map.u.uRise.value + seconds * 0.8);
    for (let i = rings.length - 1; i >= 0; i--) {
      const r = rings[i];
      r.age += seconds;
      const t = r.age / r.lasts;
      map.ring(r.slot, r.x, r.z, clamp(t) * r.radius, t < 1 ? Math.sin(clamp(t) * Math.PI) * r.power : 0);
      if (t >= 1) rings.splice(i, 1);
    }
    view.draw(elapsed, { still: paused });
    onFrame?.(scene);
    if (!paused || settle > 0) wake();
    else last = 0;
  };
  const wake = () => { if (!frame && !stopped && visible && !document.hidden) frame = requestAnimationFrame(draw); };
  /** Something changed: draw, also while the motion is stopped, until it has come to rest. */
  const touch = () => { settle = SETTLE_SECONDS; if (!frame) last = 0; wake(); };
  const onShow = () => { last = 0; touch(); };
  const onResize = () => { if (stopped) return; view.resize(canvas.clientWidth, canvas.clientHeight); list = shots(at); touch(); };
  const onMove = (e) => { if (e.pointerType === "mouse") { pointer = [(e.clientX / innerWidth) * 2 - 1, (e.clientY / innerHeight) * 2 - 1]; } };
  const watcher = new IntersectionObserver((seen) => { visible = seen[seen.length - 1].isIntersecting; if (visible) onShow(); });
  const size = new ResizeObserver(onResize);

  function stop() {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(frame);
    watcher.disconnect();
    size.disconnect();
    removeEventListener("scroll", touch);
    removeEventListener("pointermove", onMove);
    document.removeEventListener("visibilitychange", onShow);
    // After the call that brought us here: the map may be in the middle of a frame.
    setTimeout(view.close, 0);
  }

  const scene = {
    map, at, touch, stop,
    get paused() { return paused; },
    set paused(value) { paused = value; touch(); },
    /** Lights these producers and dims the rest; null lights everyone. Returns how many are on the map. */
    select(ids, look) { const n = map.select(ids, look); touch(); return n; },
    /** Flies to a shot; null goes back to where the page is. */
    fly(shot) { focus = shot; touch(); },
    /** A ring that spreads from a place in the scene. `slot` 0-3. */
    ring(slot, [x, , z], { radius = 0.5, power = 1.2, lasts = 2.4 } = {}) { rings.push({ slot, x, z, radius, power, lasts, age: 0 }); touch(); },
    /** How far the picture has flown to the shot from fly(), 0 to 1. */
    get flown() { return weight; },
    /** Where a producer's light is in the scene; null for one that is not on the map. */
    positionOf(id) { const i = map.indexOf.get(id); return i === undefined ? null : map.positions.subarray(i * 3, i * 3 + 3); },
    toScreen: view.toScreen, lightAt: view.lightAt,
    get width() { return view.width; },
    get height() { return view.height; },
    get resolution() { return view.pace.ratio; },
  };
  watcher.observe(canvas);
  size.observe(canvas);
  addEventListener("scroll", touch, { passive: true });
  addEventListener("pointermove", onMove, { passive: true });
  document.addEventListener("visibilitychange", onShow);
  ready = true;
  draw(performance.now()); // the first picture before the page shows the canvas
  return scene;
}
