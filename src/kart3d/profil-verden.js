// What the profile page shows on the map (profil.js), loaded once the page is ready to use.
import { farmView, groupView } from "./utsnitt.js";
import { upright } from "./kartlag.js";

export { openWorld } from "./verden.js";
export { MapLayer } from "./kartlag.js";

/** The producer's own land, and the same light among its neighbours. A producer without a light gets the country. */
export function profileViews(world, id, near) {
  const point = id === null ? null : world.byId.get(id);
  const country = () => ({
    near: null, farm: null, light: null,
    shot: () => (upright.matches
      ? { p: [-2.0, 7.2, 13.6], l: [-0.15, 0, 4.1], f: 41, o: [0, -0.12], s: "evening" }
      : { p: [-3.7, 3.9, 10.6], l: [0.4, 0, 2.6], f: 34, o: [-0.15, 0], s: "evening" }),
  });
  if (!point) return { top: country, near: country };
  const all = [id, ...near];
  return {
    top: () => ({
      near: point, farm: id, light: { ids: [id], hit: 1.6, rest: 0.5 },
      shot: farmView(world, id, upright.matches ? { r: 0.19, where: [0.5, 0.31], f: 42, e: 0.42 } : { r: 0.16, where: [0.67, 0.42] }),
    }),
    near: () => ({
      near: point, farm: null, light: { ids: all, hit: 1.5, rest: 0.12 },
      shot: groupView(world, all, upright.matches ? [0.12, 0.12, 0.88, 0.42] : [0.46, 0.18, 0.92, 0.84], { s: "evening", nearest: 0.3, e: 0.78 }),
    }),
  };
}
