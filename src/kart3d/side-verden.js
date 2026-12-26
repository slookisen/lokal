// What the pages one reads look out over (side.js), loaded once the page is ready to use.
import { upright } from "./kartlag.js";
import { farmView, groupView } from "./utsnitt.js";

export { openWorld } from "./verden.js";
export { MapLayer } from "./kartlag.js";

/** Where in the country a page looks out: latitude, longitude, how far away, from which side, how high up, and the light. */
const PLACES = {
  gry: [68.13, 13.55, 0.5, 4.5, 0.28, "evening"], // Lofoten from the sea
  natt: [59.75, 10.6, 1.5, -0.5, 0.5, "night"], // the Oslo fjord
  sor: [60.72, 10.75, 0.34, 0.35, 0.34, "evening"], // Mjøsa
  vest: [60.33, 6.65, 0.42, 3.3, 0.36, "evening"], // Hardanger
  midt: [63.87, 11.28, 0.42, 1.5, 0.36, "evening"], // the Trondheim fjord
  fjell: [61.4, 7.4, 0.46, 3.2, 0.36, "evening"], // Luster
  nord: [58.75, 5.65, 0.36, -0.7, 0.34, "evening"], // Jæren
};

/**
 * `ids`: the producers the page is about; `one`: they are of one conversation, and the picture is to hold them.
 * `farm`: the one producer it is about.   `form`: a form lies over the middle of the picture.
 */
export function sideView(world, name, { ids = [], one = false, farm = null, form = false } = {}) {
  const place = PLACES[name];
  if (farm && world.byId.has(farm)) {
    return {
      near: world.byId.get(farm), farm, light: { ids: [farm], hit: 1.7, rest: 0.4 },
      shot: farmView(world, farm, upright.matches ? { r: 0.24, where: [0.5, 0.4], f: 42 } : { r: 0.2, where: [0.74, 0.5] }),
    };
  }
  if (!place) { // the country by night, beside what the page has to say
    const beside = name === "samtaler" || name === "selger";
    const sway = () => Math.sin(world.time * 0.05) * 0.04;
    const light = ids.length ? { ids, hit: 1.9, rest: 0.45, beams: ids.length < 40 } : null;
    const close = one && !upright.matches && groupView(world, ids, [0.58, 0.18, 0.94, 0.86], { s: "night", nearest: 2.4, e: 0.6 });
    return {
      near: null, farm: null, light,
      shot: close || (() => (upright.matches
        ? { l: [-0.05, 0, 4.6], r: 15.2, a: 0.02 + sway(), e: 0.9, f: 44, o: [0, beside ? -0.06 : 0.08], s: "night" }
        : { l: [0.1, 0, 4.4], r: 10.6, a: 0.04 + sway(), e: beside ? 0.78 : 0.62, f: 42, o: [beside ? -0.24 : -0.2, 0], s: "night" })),
    };
  }
  const [lat, lng, r, a, e, s] = place;
  const [x, , z] = world.at(lat, lng);
  return {
    near: { lat, lng }, farm: null, light: null,
    shot: () => {
      const tall = upright.matches;
      return {
        l: [x, 0, z], r: r * (tall ? 1.35 : 1), a: a + Math.sin(world.time * 0.045) * 0.12, e, f: tall ? 46 : 36,
        o: tall ? [0, form ? 0.2 : 0.02] : [form ? 0 : -0.14, -0.02], s,
      };
    },
  };
}
