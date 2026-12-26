// What the street map shows at each step inwards: numbers only, so it can be tried without a browser. A place on the
// earth is x and y from 0 to 1 (web mercator); times `world`, the width of the whole earth in pixels, it is on the map.
//
// Far out, clinics near each other are one gold bubble with their number. Close up (from `CLOSE`) an address is gold,
// and a clinic whose postnummer is all we know is in a white ring, put beside the gold rather than on top of it.

/** From this width of the earth on, one can tell streets apart: zoom 13.7 with 256-pixel pictures. */
export const CLOSE = 256 * 2 ** 13.7;
/** Kartverket's pictures end at step 18. */
export const DEEPEST = 256 * 2 ** 18;
const GAP = 3;

export function toEarth(lat, lng) {
  const s = Math.sin((lat * Math.PI) / 180);
  return { x: (lng + 180) / 360, y: 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI) };
}
export const fromEarth = ({ x, y }) => [(Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI, x * 360 - 180];

/** Rows of GET /api/kart/tannlege → one spot for each place, with the numbers of the clinics there. */
export function spotsOf(rows) {
  const at = new Map();
  rows.forEach(([lat, lng, approx], i) => {
    const key = `${lat},${lng},${approx ? 1 : 0}`;
    const spot = at.get(key);
    if (spot) spot.rows.push(i); else at.set(key, { ...toEarth(lat, lng), approx: !!approx, rows: [i] });
  });
  return [...at.values()];
}

/** How wide a bubble with `n` clinics is, in pixels. */
export const sizeOf = (n, approx) => (approx ? (n > 99 ? 38 : 32) : n > 1 ? Math.min(62, 29 + Math.sqrt(n) * 2.7) : 24);

/** Bubbles that would lie on each other become one, until none do. The largest take in the smaller. */
function merge(list) {
  let left = list;
  for (;;) {
    left.sort((a, b) => b.n - a.n || a.first - b.first);
    const cells = new Map();
    const cell = (b) => [Math.floor(b.x / 66), Math.floor(b.y / 66)];
    for (const b of left) { const k = cell(b).join(); (cells.get(k) ?? cells.set(k, []).get(k)).push(b); }
    const gone = new Set();
    for (const a of left) {
      if (gone.has(a)) continue;
      const [cx, cy] = cell(a);
      for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++) {
        for (const b of cells.get(`${i},${j}`) ?? []) {
          if (b === a || gone.has(b) || Math.hypot(a.x - b.x, a.y - b.y) >= (a.size + b.size) / 2 + GAP) continue;
          const n = a.n + b.n;
          a.x = (a.x * a.n + b.x * b.n) / n;
          a.y = (a.y * a.n + b.y * b.n) / n;
          a.n = n;
          a.approx &&= b.approx;
          a.size = sizeOf(n, a.approx);
          a.first = Math.min(a.first, b.first);
          a.spots.push(...b.spots);
          gone.add(b);
        }
      }
    }
    if (!gone.size) return left;
    left = left.filter((b) => !gone.has(b));
  }
}

/** The rings are only about there: each is moved until it is clear of the gold and of the rings before it. */
function aside(rings, gold) {
  const cells = new Map();
  const cell = (b) => [Math.floor(b.x / 66), Math.floor(b.y / 66)];
  const lay = (b) => { const k = cell(b).join(); (cells.get(k) ?? cells.set(k, []).get(k)).push(b); };
  gold.forEach(lay);
  for (const r of rings) {
    const [x, y] = [r.x, r.y];
    const free = () => {
      const [cx, cy] = cell(r);
      for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++) {
        if (cells.get(`${i},${j}`)?.some((o) => Math.hypot(o.x - r.x, o.y - r.y) < (o.size + r.size) / 2 + GAP)) return false;
      }
      return true;
    };
    for (let step = 1; step <= 40 && !free(); step++) {
      const far = 9 * Math.sqrt(step);
      r.x = x + Math.cos(step * 2.399963) * far;
      r.y = y + Math.sin(step * 2.399963) * far;
    }
    if (!free()) [r.x, r.y] = [x, y];
    lay(r);
  }
  return rings;
}

/** The bubbles when the earth is `world` pixels wide: { x, y (pixels), n, size, approx, spots, first }. */
export function bubblesOf(spots, world) {
  const one = (s) => ({ x: s.x * world, y: s.y * world, n: s.rows.length, approx: s.approx, size: sizeOf(s.rows.length, s.approx), spots: [s], first: s.rows[0] });
  if (world < CLOSE) return merge(spots.map(one));
  const gold = merge(spots.filter((s) => !s.approx).map(one));
  return [...gold, ...aside(merge(spots.filter((s) => s.approx).map(one)), gold)];
}

/** How wide each of `bubbles` can be pressed: 36 pixels where there is room for it, but never into its neighbour. → Map(bubble → pixels) */
export function reachOf(bubbles) {
  return new Map(bubbles.map((a) => {
    let wide = 36;
    for (const b of bubbles) { if (b === a) continue; const d = Math.hypot(a.x - b.x, a.y - b.y); wide = Math.min(wide, d, 2 * d - b.size); }
    return [a, Math.max(a.size, Math.floor(wide))];
  }));
}

/**
 * Which of `bubbles` have room for a name beside them, between `left` and `right`; `wide(b)` is how wide the name is.
 * → Map(bubble → "h" to its right | "v" to its left)
 */
export function namesOf(bubbles, wide, left = -Infinity, right = Infinity) {
  const out = new Map();
  const taken = bubbles.map((b) => [b.x - b.size / 2 - 2, b.y - b.size / 2 - 2, b.x + b.size / 2 + 2, b.y + b.size / 2 + 2]);
  for (const b of bubbles) {
    if (b.n !== 1 || b.approx) continue;
    const w = wide(b);
    for (const side of ["h", "v"]) {
      const x0 = side === "h" ? b.x + b.size / 2 + 3 : b.x - b.size / 2 - 3 - w;
      const box = [x0, b.y - 13, x0 + w, b.y + 13];
      if (box[0] < left || box[2] > right || taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) continue;
      taken.push(box);
      out.set(b, side);
      break;
    }
  }
  return out;
}

/** The view that shows most of the spots (or of bare points, { x, y }): without the few far from all the others. [[south, west], [north, east]] */
export function viewOf(spots) {
  if (!spots.length) return null;
  const mid = (k) => { const s = spots.flatMap((p) => Array(p.rows?.length ?? 1).fill(p[k])).sort((a, b) => a - b); return s[s.length >> 1]; };
  const [mx, my] = [mid("x"), mid("y")];
  const far = (s) => Math.hypot(s.x - mx, s.y - my);
  const by = spots.map(far).sort((a, b) => a - b);
  const most = spots.length < 8 ? Infinity : by[Math.floor(by.length * 0.96)];
  const near = spots.filter((s) => far(s) <= most);
  const [xs, ys] = [near.map((s) => s.x), near.map((s) => s.y)];
  const least = (a) => a.reduce((m, v) => Math.min(m, v));
  const top = (a) => a.reduce((m, v) => Math.max(m, v));
  return [fromEarth({ x: least(xs), y: top(ys) }), fromEarth({ x: top(xs), y: least(ys) })];
}
