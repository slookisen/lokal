// The four times of day of the map: where the sun stands and the colours of sky, light and haze.
import { Color } from "./tre.js";

export const MOODS = {
  dawn: {
    sun: [0.62, 0.135, -0.77], zenith: "#0b3444", horizon: "#4f8f97", glow: "#ffa27a", sunColor: "#ff8f62", sunPower: 2.5,
    ambient: "#3b7785", ambientPower: 0.78, haze: "#4a7d84", stars: 0.8, disc: 1, lights: 1, exposure: 1,
  },
  // Close to a farm: the last sun, a little higher and softer, so forest is green and fields are gold.
  evening: {
    sun: [0.66, 0.2, -0.72], zenith: "#1d5666", horizon: "#8fb0a8", glow: "#ffb487", sunColor: "#ffab72", sunPower: 2.9,
    ambient: "#5c97a2", ambientPower: 0.98, haze: "#7fa3a4", stars: 0.25, disc: 1, lights: 1, exposure: 1.04,
  },
  night: {
    sun: [0.62, 0.1, -0.77], zenith: "#03141c", horizon: "#123a48", glow: "#6b5f6c", sunColor: "#a8788a", sunPower: 0.55,
    ambient: "#173b45", ambientPower: 0.62, haze: "#0d2a31", stars: 1, disc: 0, lights: 1.15, exposure: 1,
  },
  morning: {
    sun: [0.66, 0.3, -0.69], zenith: "#2f7d90", horizon: "#cfd9c4", glow: "#ffc98c", sunColor: "#ffb878", sunPower: 3.4,
    ambient: "#7fb0b2", ambientPower: 0.95, haze: "#b9cdbd", stars: 0, disc: 1, lights: 0.62, exposure: 1.02,
  },
  day: {
    sun: [0.52, 0.62, -0.58], zenith: "#4a9ab4", horizon: "#dfe9dc", glow: "#fbeccb", sunColor: "#fff0d2", sunPower: 3,
    ambient: "#a7cbcc", ambientPower: 1.15, haze: "#dbe6d9", stars: 0, disc: 0.8, lights: 0, exposure: 1.05,
  },
};

const mixNumbers = (a, b, t) => a + (b - a) * t;

/** A mood between two others, `t` from 0 to 1. `a` and `b` are names in MOODS or moods from this function. */
export function mixMoods(a, b, t) {
  const from = typeof a === "string" ? MOODS[a] : a;
  const to = typeof b === "string" ? MOODS[b] : b;
  const mood = {};
  for (const key of Object.keys(from)) {
    const x = from[key];
    const y = to[key];
    if (Array.isArray(x)) mood[key] = x.map((n, i) => mixNumbers(n, y[i], t));
    else if (typeof x === "number") mood[key] = mixNumbers(x, y, t);
    else mood[key] = new Color(x).lerp(new Color(y), t);
  }
  return mood;
}
