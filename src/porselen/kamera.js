// The camera over the porcelain map: numbers only, so it can be tried without a graphics card. x goes across the
// land, y north, z up; 1 is 100 km, as in the pictures from Blender (scripts/porselen/kart.py).
import { AREA, fromPlane, toPlane } from "../kart3d/projeksjon.js";

export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const mix = (a, b, t) => a + (b - a) * t;
export const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
export const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
export const toward = (from, to, seconds, half) => to + (from - to) * 2 ** (-seconds / half);

const MID = { u: (AREA.u0 + AREA.u1) / 2, v: (AREA.v0 + AREA.v1) / 2 };
/** A place on the map, or null when it is outside it (Svalbard). */
export function place(lat, lng) {
  const { u, v } = toPlane(lat, lng);
  return u < AREA.u0 || u > AREA.u1 || v < AREA.v0 || v > AREA.v1 ? null : [(MID.v - v) / 100, (u - MID.u) / 100];
}

/** The two cameras of the still pictures (kart.py, V): where it stands, what it looks at. */
export const STILLS = {
  bred: shotOf([1.2, -20.3, 17.5], [0.15, -1.55, 0]),
  hoy: shotOf([0.6, -21.5, 23.5], [0, -0.35, 0]),
};
/** Their field of view, top to bottom. */
export const STILL_FOV = (30 * Math.PI) / 180;

/** A camera as a point to look at, how far off, from which side (a) and how high (e). */
export function shotOf(from, at) {
  const d = from.map((x, i) => x - at[i]);
  const r = Math.hypot(...d);
  return { at, r, a: Math.atan2(d[0], -d[1]), e: Math.asin(d[2] / r) };
}
export const eyeOf = ({ at, r, a, e }) => [at[0] + Math.sin(a) * Math.cos(e) * r, at[1] - Math.cos(a) * Math.cos(e) * r, at[2] + Math.sin(e) * r];

/** From one shot to the next; `lift` takes the camera up and out on the way, so it travels over the country. */
export function between(a, b, t, lift = 0) {
  if (t >= 1) return b;
  const over = Math.sin(Math.PI * t);
  return {
    at: a.at.map((x, i) => mix(x, b.at[i], t)), r: Math.exp(mix(Math.log(a.r), Math.log(b.r), t) + over * lift),
    a: mix(a.a, b.a, t), e: mix(a.e, b.e, t) + over * Math.min(0.2, lift * 0.2),
  };
}

/** The shot that holds all `points` within `width` × `height` pixels of free room, seen with the focal length `f` (pixels). */
export function shotFor(points, { width, height, f, least = 0.9 }) {
  const xs = points.map((p) => p[0]).sort((p, q) => p - q);
  const ys = points.map((p) => p[1]).sort((p, q) => p - q);
  // A few far away (a branch in another county) must not push the rest together.
  const cut = points.length > 24 ? Math.floor(points.length * 0.04) : 0;
  const [x0, x1, y0, y1] = [xs[cut], xs[xs.length - 1 - cut], ys[cut], ys[ys.length - 1 - cut]];
  const e = 0.92;
  const w = Math.max(least, (x1 - x0) * 1.25);
  const h = Math.max(least, (y1 - y0) * 1.3) * Math.sin(e);
  const shot = { at: [(x0 + x1) / 2, (y0 + y1) / 2, 0.12], r: Math.min(27, Math.max((w * f) / width, (h * f) / height)), a: 0.05, e };
  // What is nearer the camera takes more room than what is far off: back until the four corners are inside too.
  const corners = [[x0, y0, 0], [x0, y1, 0], [x1, y0, 0], [x1, y1, 0]];
  const inside = () => {
    const view = matrix(shot, { width, height, f, cx: 0, cy: 0 });
    return corners.every((c) => { const [x, y] = project(view, c, width, height); return Math.abs(x / width - 0.5) < 0.46 && Math.abs(y / height - 0.5) < 0.46; });
  };
  while (shot.r < 27 && !inside()) shot.r = Math.min(27, shot.r * 1.04);
  return shot;
}

/** Column-major view-projection: focal length `f` pixels, the shot's point at (cx, cy) from the middle of the canvas. */
export function matrix(shot, { width, height, f, cx, cy }) {
  const eye = eyeOf(shot);
  const n = norm(eye.map((x, i) => x - shot.at[i]));
  const s = norm(cross([0, 0, 1], n));
  const u = cross(n, s);
  const near = Math.max(0.02, shot.r * 0.1);
  const far = shot.r + 40;
  const sx = (2 * f) / width;
  const sy = (2 * f) / height;
  const ox = (2 * cx) / width;
  const oy = (-2 * cy) / height;
  const zz = -(far + near) / (far - near);
  const zw = (-2 * far * near) / (far - near);
  const rows = [
    [sx * s[0] - ox * n[0], sx * s[1] - ox * n[1], sx * s[2] - ox * n[2]],
    [sy * u[0] - oy * n[0], sy * u[1] - oy * n[1], sy * u[2] - oy * n[2]],
    [zz * n[0], zz * n[1], zz * n[2]],
    [-n[0], -n[1], -n[2]],
  ].map((r) => [...r, -(r[0] * eye[0] + r[1] * eye[1] + r[2] * eye[2])]);
  rows[2][3] += zw;
  const m = new Float32Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) m[c * 4 + r] = rows[r][c];
  return { m, eye, right: s, up: u };
}
/** Where a point is on the canvas, in pixels from its top left corner, and how far from the camera. */
export function project({ m }, [x, y, z], width, height) {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [((m[0] * x + m[4] * y + m[8] * z + m[12]) / w + 1) * width * 0.5, (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * height * 0.5, w];
}

/** Which spot of flat ground lies under a point on the canvas, [lat, lng], or null above the horizon: project() the other way. */
export function groundAt({ m }, x, y, width, height) {
  const X = (2 * x) / width - 1;
  const Y = 1 - (2 * y) / height;
  const [a, b, c] = [m[0] - X * m[3], m[4] - X * m[7], X * m[15] - m[12]];
  const [d, e, f] = [m[1] - Y * m[3], m[5] - Y * m[7], Y * m[15] - m[13]];
  const det = a * e - b * d;
  if (Math.abs(det) < 1e-9) return null;
  const [px, py] = [(c * e - b * f) / det, (a * f - c * d) / det];
  return m[3] * px + m[7] * py + m[15] > 0 ? fromPlane(MID.u + py * 100, MID.v - px * 100) : null;
}

const norm = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
