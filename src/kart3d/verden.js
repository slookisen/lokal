// The map as one world the camera flies through: over the country, down to one farm, along the visitor's own drag.
// The page gives a view (go()); this file knows nothing about the page's sections or words.
import { around, between, cameraOf, clamp, ease, mix, smooth, turn } from "./kamera.js";
import { openMap, toPlane } from "./kart.js";
import { HEIGHT_SCALE, toMap } from "./projeksjon.js";
import { openLoop, toward } from "./sloyfe.js";

const HOLD = 1.25; // as near as the country's own ground can be seen
const NEAREST = 0.11; // as near as the ground close by can be seen

/**
 * Resolves to null when this machine should keep the still picture.
 * A view: { shot(seconds, time) → shot or around(), near: {lat, lng} or null, farm: id or null, light: {ids, hit, rest, beams} or null }
 */
export async function openWorld(canvas, { points, small, nearUrl, onFail }) {
  let ready = false;
  let early = null;
  const nearby = nearUrl ? await import("./naer.js") : null;
  const drawing = await openMap(canvas, { points, small, near: nearby, onFail: (why) => { if (!ready) { early = why; return; } stop(); onFail(why); } });
  if (early) { drawing?.close(); onFail(early); return null; }
  if (!drawing) return null;
  const { map } = drawing;
  const { u } = map;
  const byId = new Map(points.map((p) => [p.id, p]));
  const at = (lat, lng, metres = 0) => { const q = toPlane(lat, lng); return map.at(q.u, q.v, metres); };
  const listeners = new Set();
  const rings = [];
  let view = { shot: () => ({ p: [-3.7, 3.9, 10.6], l: [0.4, 0, 2.6], f: 34, o: [-0.17, 0], s: "dawn" }) };
  let shown = null; // around() as drawn
  let flight = null;
  let time = 0;
  let near = null; // { name, x, z, ground, none } wanted: a square of the ground close by, and its middle
  let wide = null; // the same for the wider ground around it
  let closeUp = 0;
  let farmPower = 0;
  let roadSpeed = 0;
  let wait = 0; // 1 while the ground close by is on its way: the camera holds a little higher, and goes in when it is there

  const goalNow = (seconds) => {
    const shot = view.shot(seconds, time);
    const g = shot.p ? around(shot) : { ...shot };
    const missing = (near || !nearUrl) && (!map.near || near?.none) ? 1 : 0;
    wait = seconds ? toward(wait, missing, seconds, missing ? 0.15 : 0.6) : missing;
    if (g.r < HOLD) g.r = Math.exp(mix(Math.log(g.r), Math.log(HOLD), wait * wait * (3 - 2 * wait)));
    return g;
  };

  function place(shot) {
    const { camera } = map;
    const { lean } = loop;
    const p = cameraOf(shot);
    const reach = shot.r * 0.022;
    p[0] += lean[0] * reach + Math.sin(time * 0.11) * reach * 0.7;
    p[1] -= lean[1] * reach * 0.5;
    p[2] += Math.cos(time * 0.09) * reach * 0.5;
    const q = [-p[2] * 100, -p[0] * 100];
    const m = map.metresIn(...q);
    const floor = (m === null ? map.at(...q)[1] : m * HEIGHT_SCALE) * u.uSquash.value + Math.min(0.03, shot.r * 0.06);
    p[1] = Math.max(p[1], floor);
    camera.near = clamp(shot.r * 0.03, 0.0015, 0.02);
    camera.fov = shot.f;
    camera.position.set(...p);
    camera.lookAt(...shot.l);
    camera.setViewOffset(drawing.width, drawing.height, shot.o[0] * drawing.width, shot.o[1] * drawing.height, drawing.width, drawing.height);
    camera.updateProjectionMatrix();
    map.setMood(shot.s);
  }

  /** Everything that depends on how close the camera is: the land is drawn less steep, the lights smaller. */
  function setCloseness(r, seconds) {
    closeUp = 1 - smooth(Math.log(0.3), Math.log(2.6), Math.log(r));
    u.uSquash.value = mix(1, 0.52, closeUp);
    u.uHeightScale.value = HEIGHT_SCALE * u.uSquash.value;
    u.uFog.value = mix(1, 3.2, closeUp);
    u.uClose.value = closeUp;
    u.uSmall.value = mix(1, 0.3, closeUp);
    u.uRingWidth.value = mix(0.05, 0.0009, closeUp);
    u.uBeamWidth.value = mix(1, 0.13, closeUp);
    u.uBeamHeight.value = mix(0.55, 0.075, closeUp);
    for (const [wanted, broad, on, from, to] of [[near, false, u.uNearOn, 1.35, 0.8], [wide, true, u.uWideOn, 2.7, 1.3]]) {
      const drawn = broad ? map.wide : map.near;
      const fits = !!wanted?.ground && drawn === wanted.ground;
      if (wanted?.ground && !fits && on.value < 0.02) map.useNear(wanted.ground, broad);
      if (!wanted && drawn && on.value < 0.002) map.useNear(null, broad);
      const want = drawn && wanted && (fits || !wanted.ground) ? smooth(from, to, r) : 0;
      on.value = toward(on.value, want, seconds, want ? 0.32 : 0.12);
    }
    const i = view.farm ? map.indexOf.get(view.farm) : undefined;
    farmPower = toward(farmPower, i === undefined || flight?.t < 0.5 ? 0 : closeUp, seconds, 0.4);
    if (i !== undefined) u.uFarm.value.set(map.positions[i * 3], map.positions[i * 3 + 2], 0.011, farmPower * (0.92 + 0.08 * Math.sin(time * 1.3)));
    else u.uFarm.value.w = farmPower;
  }

  /** Fetches the ground around a place, close and wide; null lets go of it. */
  function seek(place) {
    if (!nearUrl) return; // no ground close by here: the country as it is drawn, from a little higher
    near = level(near, place, false);
    wide = level(wide, place, true);
  }
  function level(now, place, broad) {
    const square = place && nearby.squareFor(place.lat, place.lng, broad); // the same for neighbours, so it is fetched once
    if ((square?.name ?? null) === (now?.name ?? null)) return now;
    if (!square) { map.forgetNear(broad); return null; }
    const mine = { name: square.name, x: -square.v / 100, z: -square.u / 100, ground: null, none: false };
    const none = () => { mine.none = true; loop.touch(); };
    map.openNear(nearUrl, place.lat, place.lng, broad).then((ground) => {
      if (ground === null) none();
      else if (ground && mine === (broad ? wide : near)) { mine.ground = ground; loop.touch(); }
    }).catch((err) => { console.warn("[kart] no ground close by:", err.message); none(); });
    return mine;
  }
  /** While the visitor moves the map: the ground around the producer nearest to the middle of the picture. */
  function follow() {
    const { l, r } = shown;
    if (r > 2.2) { if (r > 3) seek(null); return; }
    const far = near && Math.hypot(near.x - l[0], near.z - l[2]);
    if (near && (far < 0.1 || !(near.ground || near.none))) return;
    let best = null, d = near ? far - 0.04 : 0.6;
    for (const { point, x, z } of spots) { const q = Math.hypot(x - l[0], z - l[2]); if (q < d) { d = q; best = point; } }
    if (best) seek(best);
  }
  const onMap = (x, z) => { const m = toMap(-z * 100, -x * 100); return [m.x, m.y]; };
  const spots = points.map((point) => { const [x, , z] = at(point.lat, point.lng); return { point, x, z }; });

  const draw = (seconds, elapsed) => {
    if (!loop.paused) time += seconds;
    const goal = goalNow(seconds);
    if (flight) {
      flight.t = Math.min(1, flight.t + seconds / flight.lasts);
      shown = between(flight.from, goal, ease(flight.t), flight.lift);
      if (flight.t >= 1) { const { then } = flight; flight = null; then?.(); }
    } else shown = goal;
    if (view.follow) follow();
    setCloseness(shown.r, seconds);
    u.uMist.value = toward(u.uMist.value, view.mist ?? 1, seconds, 0.4);
    place(shown);
    u.uChange.value = Math.min(1, u.uChange.value + seconds * 1.1);
    u.uRise.value = Math.min(1, u.uRise.value + seconds * 0.8);
    if (roadSpeed) u.uDrawn.value = Math.min(1, u.uDrawn.value + seconds * roadSpeed);
    for (let i = rings.length - 1; i >= 0; i--) {
      const r = rings[i];
      r.age += seconds;
      const t = r.age / r.lasts;
      map.ring(r.slot, r.x, r.z, clamp(t) * r.radius, t < 1 ? Math.sin(clamp(t) * Math.PI) * r.power : 0);
      if (t >= 1) rings.splice(i, 1);
    }
    drawing.draw(elapsed, { still: loop.paused });
    for (const f of listeners) f(world, seconds);
  };
  const loop = openLoop(canvas, { longest: 0.15, draw, resize: () => drawing.resize(canvas.clientWidth, canvas.clientHeight) });

  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    loop.stop();
    setTimeout(drawing.close, 0);
  }

  const world = {
    map, at, stop, byId, canvas,
    get width() { return drawing.width; }, get height() { return drawing.height; },
    get closeUp() { return closeUp; }, get flying() { return flight ? flight.t : 1; },
    /** On the way a short distance only, as from one neighbour to the next: what was in the picture still is. */
    get close() { return flight?.lasts < 1.6; }, get shown() { return shown; }, get time() { return time; },
    get paused() { return loop.paused; },
    set paused(v) { loop.paused = v; if (v && roadSpeed) { u.uDrawn.value = 1; loop.touch(); } }, // a road that is being drawn stands there at once
    set asleep(v) { loop.asleep = v; },
    touch: loop.touch,
    /** How near the camera may come, in the scene's units of 100 km. */
    nearest: nearUrl ? NEAREST : HOLD,
    /** Goes to a view: flies there, or stands there at once with `cut`. Resolves when it has arrived. */
    go(next, { cut = false, lasts } = {}) {
      const from = shown;
      view = next;
      if (!next.follow) seek(next.near ?? null);
      if ("light" in next) world.light(next.light);
      const goal = goalNow(0);
      let arrived = Promise.resolve();
      flight?.then?.();
      flight = null;
      if (!cut && from && !loop.paused) {
        const apart = Math.hypot(from.l[0] - goal.l[0], from.l[2] - goal.l[2]);
        const lift = Math.log(1 + (apart / (from.r + goal.r)) * 1.5);
        const way = Math.abs(Math.log(goal.r / from.r)) * 0.42 + lift * 1.15 + Math.abs(turn(from.a, goal.a) - from.a) * 0.3;
        if (way > 0.02) arrived = new Promise((then) => { flight = { from, t: 0, lift, lasts: lasts ?? clamp(0.9 + way, 1.1, 3.6), then }; });
      }
      loop.touch();
      return arrived;
    },
    /** Lights these producers and dims the rest; null lights everyone. */
    light(look) { const n = look ? map.select(look.ids, look) : map.select(null); loop.touch(); return n; },
    ring(slot, [x, , z], { radius = 0.5, power = 1.2, lasts = 2.4 } = {}) { rings.push({ slot, x, z, radius, power, lasts, age: 0 }); loop.touch(); },
    /** A road of light through these places, drawn in so many seconds; null takes it away. `again`: the same road on finer ground. `lift`: how high over the ground. */
    road(places, seconds = 2.6, { again = false, lift = 0.012 } = {}) {
      const drawn = loop.paused ? 1 : again ? u.uDrawn.value : 0;
      map.route(places);
      u.uDrawn.value = drawn;
      u.uLift.value = lift;
      roadSpeed = places ? 1 / seconds : 0;
      loop.touch();
    },
    onFrame(f) { listeners.add(f); return () => listeners.delete(f); },
    positionOf(id) { const i = map.indexOf.get(id); return i === undefined ? null : map.positions.subarray(i * 3, i * 3 + 3); },
    /**
     * Where to stand to see a producer's light with nothing in the way: tried from all sides on the ground as it is
     * drawn close up, with the sun ahead and water in the picture when there is a choice.
     */
    lookout(id, { r = 0.15, e = 0.34, a = -0.55 } = {}) {
      const spot = world.positionOf(id);
      if (!spot) return { a, e };
      const metres = (x, z) => map.metresIn(-z * 100, -x * 100) ?? map.terrain.metresAt(...onMap(x, z));
      const steep = HEIGHT_SCALE * 0.52;
      let best = { cost: Infinity, a, e };
      for (let i = 0; i < 28; i++) {
        const side = (i / 28) * Math.PI * 2;
        const [dx, dz] = [Math.sin(side), Math.cos(side)];
        let need = 0; // the steepest line to the light that clears the ground
        let wet = 0;
        for (let k = 1; k <= 26; k++) {
          const d = (k / 26) ** 1.25 * r;
          const [x, z] = [spot[0] + dx * d, spot[2] + dz * d];
          need = Math.max(need, ((metres(x, z) + 60) * steep - spot[1] * 0.52) / d);
          if (k < 20 && map.near?.wetAt(-z * 100, -x * 100)) wet++;
          if (k < 14 && map.near?.wetAt(-(spot[2] - dz * d) * 100, -(spot[0] - dx * d) * 100)) wet += 0.8;
        }
        const up = Math.max(e, Math.atan(need) + 0.13);
        const cost = Math.max(0, up - e) * 5 + (1 - Math.cos(side - a)) * 0.55 - Math.min(wet, 16) * 0.035;
        if (cost < best.cost) best = { cost, a: side > Math.PI ? side - Math.PI * 2 : side, e: Math.min(up, 0.95) };
      }
      return { a: best.a, e: best.e };
    },
    get nearReady() { return !!map.near && map.near === near?.ground; },
    /** The place in the scene at the height it is drawn now. */
    drawnAt([x, y, z]) { return [x, y * u.uSquash.value, z]; },
    toScreen: drawing.toScreen, lightAt: drawing.lightAt,
  };
  ready = true;
  loop.start();
  return world;
}
