// The road from the visitor to a farm («Veien dit», veien.js), as the map draws it. Numbers only, so it can be tried
// without a graphics card.
import { toMap, toPlane } from "./projeksjon.js";
import { clamp } from "./kamera.js";

const inside = ([u, v]) => { const m = toMap(u, v); return m.x > 0 && m.x < 1 && m.y > 0 && m.y < 1; };

/**
 * The line of the answer ([[lat, lng], …]) in kilometres on the map's plane, as [[u, v], …]. For somebody who is
 * outside the map (abroad, far to the south) it starts where the road first comes in on it. Null when none of it does.
 */
export function roadOnMap(line) {
  const road = line.map(([lat, lng]) => { const { u, v } = toPlane(lat, lng); return [u, v]; });
  const first = road.findIndex(inside);
  return first < 0 || first > road.length - 2 ? null : { road: road.slice(first), whole: first === 0 };
}

const lengthOf = (road) => road.reduce((sum, p, i) => (i ? sum + Math.hypot(p[0] - road[i - 1][0], p[1] - road[i - 1][1]) : 0), 0);

/**
 * The same road in even steps of about `step` kilometres, so the light runs along it at one speed, and with bends no
 * sharper than the line is wide. Both ends stay where they are.
 */
export function evenRoad(road, step) {
  const length = lengthOf(road);
  const n = clamp(Math.ceil(length / step), 8, 900);
  const even = [];
  let [i, passed] = [1, 0];
  for (let k = 0; k <= n; k++) {
    const want = (k / n) * length;
    let part = Math.hypot(road[i][0] - road[i - 1][0], road[i][1] - road[i - 1][1]);
    while (passed + part < want && i < road.length - 1) {
      passed += part;
      i++;
      part = Math.hypot(road[i][0] - road[i - 1][0], road[i][1] - road[i - 1][1]);
    }
    const t = part ? clamp((want - passed) / part) : 0;
    even.push([0, 1].map((x) => road[i - 1][x] + (road[i][x] - road[i - 1][x]) * t));
  }
  for (let round = 0; round < 4; round++) {
    const was = even.map((p) => [...p]);
    for (let k = 1; k < n; k++) even[k] = [0, 1].map((x) => (was[k - 1][x] + was[k][x] * 2 + was[k + 1][x]) / 4);
  }
  return even;
}

/** Is there more room for the road beside the panel than over it? `panel`: its place in the window. */
export function besidePanel(panel, { width, height }, top = 0) {
  const beside = width - panel.right;
  return beside > 240 && Math.min(beside, (height - top) * 1.2) > Math.min(width, (panel.top - top) * 1.2);
}

/**
 * The part of the map the road is to stand in, 0-1 as in fitTo(): beside the panel or over it, with room at the edges for
 * the farm's name and the mark where the road starts. `map` is as large as the window or a little higher; `top`: where
 * the page's own menu ends; `window.floor`: where the map's own buttons begin. Never so low that the road is a smear: a
 * panel that is higher up than that covers some of it.
 */
export function freeArea(map, panel, window, top = 0) {
  const beside = besidePanel(panel, window, top);
  const [left, right] = [beside ? panel.right : 0, window.width];
  const bottom = beside ? window.floor ?? window.height : clamp(panel.top, top + Math.min(240, (window.height - top) * 0.4), window.height);
  const [x, over, under] = [Math.max((right - left) * 0.1, 34), Math.max((bottom - top) * 0.12, 50), Math.max((bottom - top) * 0.1, 24)];
  return [(left + x) / map.width, (top + over) / map.height, (right - x) / map.width, (bottom - under) / map.height];
}
