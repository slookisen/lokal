// What the scripts of the subpages share: the 3D map laid over the still picture, the visitor's own stop, the cards of
// kartlag.js, and rest for the graphics card while the page's paper lies over all of the map.
import { calm, fit, later, narrow, storePause, storedPause } from "./felles.js";

/** Those of the page's elements that can be seen now. */
export const inSight = (elements) => elements.some((element) => {
  const box = element?.getBoundingClientRect();
  return !!box && box.bottom > 6 && box.top < innerHeight - 6;
});

/**
 * Lays the map over the still picture once the page is ready to use; a machine that is not fit for it keeps the picture.
 *   data      the page's words and addresses for its script: { tekst, adresser, kortet }
 *   on        the class the page has while the map is there
 *   load()    the module with openWorld() and MapLayer, and the page's own views
 *   begin(world, module)  gives the page's part: { home(options), follow(busy), layer }. home() shows the page's own
 *             view; follow() is called when the page is scrolled or the window changes; layer: more for MapLayer
 *   seen()    is any of the map in sight? Nothing is fetched before it is.
 *   tappable(event)  is this spot of the page the map?
 */
export function showMap({ data: { tekst, adresser, kortet }, on, load, begin, seen, tappable }) {
  const $ = (selector) => document.querySelector(selector);
  const page = $("#v3");
  const stage = $("#v3-scene");
  const canvas = $("#v3-scene canvas");
  const pause = $("#v3-stans");
  const exploreButton = $("#v3-utforsk"); // only with `kortet`
  let world = null;
  let layer = null;
  let mine = null;

  function toStill(why) {
    layer?.end();
    layer = null;
    exploreButton?.setAttribute("hidden", "");
    world?.stop();
    world = null;
    mine?.end?.();
    mine = null;
    stage.classList.remove("v3-3d");
    page.classList.remove(on);
    stage.dataset.bilde = why;
    pause.hidden = true;
  }
  function setPaused(paused) {
    world.paused = paused;
    pause.querySelector("span").textContent = paused ? tekst.start : tekst.stans;
    pause.classList.toggle("v3-stanset", paused);
    storePause(paused);
  }
  function follow() {
    if (!world) return;
    if (layer?.busy) {
      world.asleep = false;
      if (!layer.explorer && !seen()) layer.leave();
      return;
    }
    mine.follow?.();
    world.asleep = !seen();
  }

  async function start() {
    if (!adresser.kart || !fit()) { stage.dataset.bilde = "still"; return; }
    try {
      const [module, { points }] = await Promise.all([
        load(),
        fetch(adresser.punkter).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))),
      ]);
      canvas.hidden = false;
      world = await module.openWorld(canvas, { points, small: narrow.matches, nearUrl: adresser.bakke ?? undefined, onFail: toStill });
      if (!world) { canvas.hidden = true; stage.dataset.bilde ||= "still"; return; }
      mine = begin(world, module);
      const home = (options) => { if (world) mine.home(options); };
      if (kortet) {
        layer = new module.MapLayer(world, {
          points, words: { ...kortet.tekst, svar: tekst.svar }, cardUrl: kortet.adresse, searchUrl: adresser.sok, home, among: () => null, tappable, ...mine.layer,
        });
        exploreButton.hidden = false;
        exploreButton.addEventListener("click", () => layer?.explore());
      }
      home({ cut: true });
      follow();
      addEventListener("scroll", follow, { passive: true });
      addEventListener("resize", follow);
      stage.classList.add("v3-3d");
      page.classList.add(on);
      stage.dataset.bilde = "3d";
      pause.hidden = false;
      pause.addEventListener("click", () => setPaused(!world.paused));
      if (storedPause()) setPaused(true);
      calm.addEventListener("change", () => { if (calm.matches && world) toStill("still"); });
    } catch (err) {
      if (world) toStill("feil");
      canvas.hidden = true;
      stage.dataset.bilde = "feil";
      console.warn("[kart] the still picture stays:", err);
    }
  }
  later(() => {
    const look = new AbortController();
    const first = () => { if (!seen()) return; look.abort(); start(); };
    for (const what of ["scroll", "resize"]) addEventListener(what, first, { passive: true, signal: look.signal });
    first();
  });
  /** For the page's own script: the page's view again, unless the visitor is looking at a card or at the map alone. */
  return { get world() { return world; }, get busy() { return !!layer?.busy; }, home: (options) => { if (world && !layer?.busy) mine.home(options); } };
}
