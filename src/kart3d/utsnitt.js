// Where the camera stands to show one farm, or a group of places in the free part of the window.
import { clamp } from "./kamera.js";
import { CURVE } from "./norge.js";

const RAD = Math.PI / 180;

/**
 * The view of one farm close up, swaying slowly. `where`: where in the window the light stands, 0-1 from the left and
 * from the top. It starts from the south-west and turns to the side with a free view once the ground is there.
 */
export function farmView(world, id, { r = 0.15, where = [0.66, 0.46], s = "evening", f = 34, e = 0.34, sway = 0.13 } = {}) {
  let chosen = null;
  let now = null;
  return () => {
    if (!chosen && world.nearReady) {
      chosen = world.lookout(id, { r, e });
      now ??= { a: -0.5, e: 0.42 };
    }
    const goal = chosen ?? { a: -0.5, e: 0.42 };
    now = !now || world.paused ? goal : { a: now.a + (goal.a - now.a) * 0.045, e: now.e + (goal.e - now.e) * 0.045 };
    return { l: world.drawnAt(world.positionOf(id)), r, a: now.a + Math.sin(world.time * 0.05) * sway, e: now.e, f, o: [0.5 - where[0], 0.5 - where[1]], s };
  };
}

const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];

/**
 * The view that just holds all the places. `area`: the part of the window they are to stand in, 0-1, as [left, top,
 * right, bottom]. It works out where each place lands in the window, and moves the camera until the outermost touch
 * the edges. With many places the outermost 3 % may fall outside, so one far away does not make the rest tiny.
 */
export function fitTo({ width, height }, places, area, { a = 0.02, e = 0.86, f = 34, nearest = 0.5, spare = places.length > 14 ? 0.03 : 0 } = {}) {
  const t = Math.tan((f * RAD) / 2);
  const side = width / height;
  const [wide, high] = [area[2] - area[0], area[3] - area[1]];
  const [sa, ca, se, ce] = [Math.sin(a), Math.cos(a), Math.sin(e), Math.cos(e)];
  const back = [sa * ce, se, ca * ce];
  const right = [ca, 0, -sa];
  const up = [-sa * se, ce, -ca * se];
  const ends = (list) => {
    list.sort((x, y) => x - y);
    const i = Math.floor(list.length * spare);
    return [list[i], list[list.length - 1 - i]];
  };
  let l = [0, 1, 2].map((k) => (k === 1 ? 0 : places.reduce((sum, p) => sum + p[k], 0) / places.length));
  let r = 6;
  for (let round = 0; round < 14; round++) {
    const xs = [];
    const ys = [];
    for (const p of places) {
      const fall = ((p[0] - l[0] - back[0] * r) ** 2 + (p[2] - l[2] - back[2] * r) ** 2) * CURVE;
      const d = [p[0] - l[0], p[1] * 0.7 - l[1] - fall, p[2] - l[2]];
      const depth = Math.max(r * 0.15, r - dot(d, back));
      xs.push(dot(d, right) / (depth * t * side));
      ys.push(dot(d, up) / (depth * t));
    }
    const [x0, x1] = ends(xs);
    const [y0, y1] = ends(ys);
    const mx = ((x0 + x1) / 2) * r * t * side;
    const my = (((y0 + y1) / 2) * r * t) / Math.max(0.3, se);
    l = [l[0] + ca * mx - sa * my, 0, l[2] - sa * mx - ca * my];
    r = Math.max(nearest, r * clamp(Math.max((x1 - x0) / 2 / wide, (y1 - y0) / 2 / high, 0.02), 0.35, 2.2));
  }
  return { l, r, a, e, f, o: [0.5 - (area[0] + area[2]) / 2, 0.5 - (area[1] + area[3]) / 2] };
}

/** fitTo() for these producers, worked out again when the window changes. Null when none of them is on the map. */
export function groupView(world, ids, area, { s = "dawn", ...rest } = {}) {
  const places = ids.map((id) => world.positionOf(id)).filter(Boolean);
  if (!places.length) return null;
  let size = "";
  let shot = null;
  return () => {
    const now = `${world.width}x${world.height}`;
    if (now !== size) { size = now; shot = fitTo(world, places, area, rest); }
    return { ...shot, a: shot.a + Math.sin(world.time * 0.05) * 0.035, s };
  };
}

/** Kilometres between two places. */
export const kmBetween = (a, b) => 12742 * Math.asin(Math.sqrt(
  Math.sin(((b.lat - a.lat) * RAD) / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(((b.lng - a.lng) * RAD) / 2) ** 2,
));

/**
 * Where «Forrige» and «Neste» go. The hits of a search go round and round. With `all`, `way` grows at both ends: on to
 * the nearest of them that is not on the way already, and back along it. So no step is long, and there is always one more.
 */
export function stepFrom(way, point, step, all) {
  const i = way.indexOf(point) + step;
  if (all && !way[i]) {
    const next = nearestOf(point, all.filter((p) => !way.includes(p)))[0]?.point;
    if (next) { if (step > 0) way.push(next); else way.unshift(next); return next; }
  }
  return way[(i + way.length) % way.length];
}

/** The nearest of these to a point, nearest first: { point, km }. */
export const nearestOf = (from, points, most = 1) => points.filter((p) => p !== from).map((point) => ({ point, km: kmBetween(from, point) })).sort((a, b) => a.km - b.km).slice(0, most);

/** Which of these ([key, { left, top, right, bottom }]) is at x, y, or at most `reach` from it: the nearest one's key. */
export function boxAt(boxes, x, y, reach) {
  let found = null;
  for (const [key, b] of boxes) {
    const d = Math.hypot(Math.max(b.left - x, 0, x - b.right), Math.max(b.top - y, 0, y - b.bottom));
    if (d <= reach) { reach = d; found = key; }
  }
  return found;
}

/** «Aarvik Gard — Bjørnafjorden» is «Aarvik Gard» where the place stands beside it anyway. */
export function withoutPlace(name, place) {
  const found = /^(.*?)\s+[—–-]\s+(.+)$/.exec(name);
  if (!found || !place) return name;
  const [last, here] = [found[2].toLowerCase(), place.toLowerCase()];
  return here.includes(last) || last.includes(here) ? found[1] : name;
}
