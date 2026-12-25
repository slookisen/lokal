// The pictures of agentplatform.no's front page: all three services' lights over the country at night, then one for
// each service in its own light. Numbers only; paraply-scene.js draws them, and the still pictures were taken from them.

/** Each service's light on the map. The same colours stand in the page's words. */
export const LIGHT = { rfb: "#ffae3d", experiences: "#ff7f5e", dental: "#2ae0c8" };

/** Rett fra Bonden has its own page's first light («dawn», lys.js); the others are only used here. */
export const SKIES = {
  midnight: {
    sun: [0.62, 0.1, -0.77], zenith: "#01070f", horizon: "#0c3350", glow: "#2f6f8c", sunColor: "#8fb4d8", sunPower: 0.5,
    ambient: "#1b4560", ambientPower: 0.55, haze: "#0a2233", stars: 1.3, disc: 0, lights: 1.2, exposure: 1.05,
  },
  dawn: "dawn",
  // Deep green dusk, under the northern lights.
  northern: {
    sun: [0.5, 0.07, -0.86], zenith: "#020d14", horizon: "#0e4149", glow: "#3a8186", sunColor: "#b4d6d6", sunPower: 0.6,
    ambient: "#225a60", ambientPower: 0.62, haze: "#0b2f35", stars: 1.3, disc: 0, lights: 1.2, exposure: 1.05,
  },
  // A clear, cold morning.
  clear: {
    sun: [0.55, 0.3, -0.78], zenith: "#071a38", horizon: "#17607a", glow: "#6fd6dc", sunColor: "#cfeef5", sunPower: 1.15,
    ambient: "#1f5878", ambientPower: 0.62, haze: "#103f5c", stars: 0.4, disc: 0, lights: 1.25, exposure: 1.02,
  },
};

/**
 * From the top of the page and down: who is lit, how strong the northern lights are, and the shot (scene.js) on a wide
 * screen and on one held upright, where the words stand under the country. `into`: how far the camera goes in towards
 * what it looks at when a visitor goes on to the service.
 */
export const PICTURES = [
  {
    lit: null, aurora: 0,
    wide: { p: [-4.6, 12.2, 15.4], l: [-0.15, 0, 1.75], f: 35.5, o: [-0.2, 0.045], s: "midnight" },
    tall: { p: [-3.4, 16.5, 17.5], l: [0.02, 0, 0.9], f: 45, o: [0, 0.27], s: "midnight" },
  },
  {
    // The first picture of rettfrabonden.com (forside.js, shots()): the way there ends where that page begins.
    lit: "rfb", aurora: 0, into: 0,
    wide: { p: [-3.7, 3.9, 10.6], l: [0.4, 0, 2.6], f: 34, o: [-0.17, 0], s: "dawn" },
    tall: { p: [-2.0, 7.2, 13.6], l: [-0.15, 0, 4.1], f: 41, o: [0, 0.2], s: "dawn" },
    arriveTall: { p: [-2.0, 7.2, 13.6], l: [-0.15, 0, 4.1], f: 41, o: [0, -0.2], s: "dawn" },
  },
  {
    lit: "experiences", aurora: 0.5, into: 0.3,
    wide: { p: [-3.3, 1.75, -0.9], l: [-0.5, 0.55, -4.6], f: 44, o: [-0.14, 0], s: "northern" },
    tall: { p: [-2.6, 2.3, -0.4], l: [-0.95, 0.45, -4.6], f: 50, o: [0, 0.16], s: "northern" },
  },
  {
    lit: "dental", aurora: 0, into: 0.3,
    wide: { p: [-1.9, 4.6, 10.4], l: [0.95, 0, 4.75], f: 34, o: [-0.17, 0], s: "clear" },
    tall: { p: [-0.7, 7.6, 12.6], l: [0.5, 0, 4.9], f: 40, o: [0, 0.22], s: "clear" },
  },
];
export const pictureOf = (service) => PICTURES.find((p) => p.lit === service);

/** How the lights of the service in the picture stand out from the others': alone in its own picture, and among the rest in the first. */
export const ALONE = { hit: 1.3, rest: 0, beams: false };
export const AMONG = { hit: 1.6, rest: 0.1, beams: false };
