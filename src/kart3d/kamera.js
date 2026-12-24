// Shots, and the way between two of them. Numbers only: no drawing, so it can be tried without a graphics card.
import { mixMoods } from "./lys.js";

export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const mix = (a, b, t) => a + (b - a) * t;
export const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const mixAll = (a, b, t) => a.map((x, i) => mix(x, b[i], t));
export const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

/** { p, l, f, o, s } (scene.js) as a place to look at, how far off, and from which side and height. */
export function around({ p, l, f, o, s }) {
  const d = p.map((x, i) => x - l[i]);
  const r = Math.hypot(...d);
  return { l, r, a: Math.atan2(d[0], d[2]), e: Math.asin(d[1] / r), f, o, s };
}
export const cameraOf = ({ l, r, a, e }) => [l[0] + Math.sin(a) * Math.cos(e) * r, l[1] + Math.sin(e) * r, l[2] + Math.cos(a) * Math.cos(e) * r];
/** The angle `b` counted so that the way from `a` to it is the short one. */
export const turn = (a, b) => a + ((((b - a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
/** Between two shots; `lift` takes the camera up and out on the way, so a journey goes over the country and not through it. */
export function between(a, b, t, lift = 0) {
  if (t >= 1) return b;
  if (t <= 0) return a;
  const over = Math.sin(Math.PI * t);
  return {
    l: mixAll(a.l, b.l, t), r: Math.exp(mix(Math.log(a.r), Math.log(b.r), t) + over * lift), a: mix(a.a, turn(a.a, b.a), t), e: mix(a.e, b.e, t) + over * Math.min(0.25, lift * 0.2),
    f: mix(a.f, b.f, t), o: mixAll(a.o, b.o, t), s: a.s === b.s ? a.s : mixMoods(a.s, b.s, t),
  };
}
