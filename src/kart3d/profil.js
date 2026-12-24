// A producer's profile. The page works without this file: every word is in the HTML. This lays the map over the still
// picture: the land around the farm at the top, the nearest lights beside «Naboene», and the cards of kartlag.js.
import { calm, fit, later, narrow, storePause, storedPause } from "./felles.js";

const $ = (selector) => document.querySelector(selector);
const page = $("#v3");
const { id, naboer, tekst, adresser, kortet } = JSON.parse($("#pf2-data").textContent);
const stage = $("#v3-scene");
const canvas = $("#v3-scene canvas");
const pause = $("#v3-stans");
const exploreButton = $("#v3-utforsk"); // only with `kortet`
const windows = [...document.querySelectorAll("[data-kart]")]; // the parts of the page the map is seen through
const neighbours = $("#pf2-naboer");

let world = null;
let layer = null;
let part = "top";

function toStill(why) {
  layer?.end();
  layer = null;
  exploreButton?.setAttribute("hidden", "");
  world?.stop();
  world = null;
  stage.classList.remove("v3-3d");
  page.classList.remove("pf2-paa");
  stage.dataset.bilde = why;
  pause.hidden = true;
}

function setPaused(paused) {
  world.paused = paused;
  pause.querySelector("span").textContent = paused ? tekst.start : tekst.stans;
  pause.classList.toggle("v3-stanset", paused);
  storePause(paused);
}

async function loadMap() {
  if (!adresser.kart || !fit()) { stage.dataset.bilde = "still"; return; }
  try {
    const [{ openWorld, MapLayer, profileViews }, { points }] = await Promise.all([
      import("./profil-verden.js"),
      fetch(adresser.punkter).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))),
    ]);
    canvas.hidden = false;
    world = await openWorld(canvas, { points, small: narrow.matches, nearUrl: adresser.bakke ?? undefined, onFail: toStill });
    if (!world) { canvas.hidden = true; stage.dataset.bilde ||= "still"; return; }
    const views = profileViews(world, id, naboer);
    const home = (options) => world?.go(views[part](), options);
    const seen = () => windows.some((element) => { const b = element.getBoundingClientRect(); return b.bottom > 6 && b.top < innerHeight - 6; });
    /** Where the reader is: which view the map shows, and whether paper lies over all of it. */
    const follow = () => {
      if (!world) return;
      if (layer?.busy) { world.asleep = false; if (!layer.explorer && !seen()) layer.leave(); return; }
      const b = neighbours?.getBoundingClientRect();
      const now = b && b.top < innerHeight * 0.75 && b.bottom > 0 ? "near" : "top";
      if (now !== part) { part = now; home(); }
      world.asleep = !seen();
    };
    if (kortet) {
      layer = new MapLayer(world, {
        points, words: { ...kortet.tekst, svar: tekst.svar }, cardUrl: kortet.adresse, searchUrl: adresser.sok, home, among: () => null,
        tappable: (e) => !!e.target.closest?.("[data-kart]") && !e.target.closest("a,button,input,select,label,form,.pf2-glass"),
      });
      exploreButton.hidden = false;
      exploreButton.addEventListener("click", () => layer?.explore());
    }
    home({ cut: true });
    follow();
    addEventListener("scroll", follow, { passive: true });
    addEventListener("resize", follow);
    stage.classList.add("v3-3d");
    page.classList.add("pf2-paa");
    stage.dataset.bilde = "3d";
    pause.hidden = false;
    pause.addEventListener("click", () => setPaused(!world.paused));
    if (storedPause()) setPaused(true);
    calm.addEventListener("change", () => { if (calm.matches && world) toStill("still"); });
    pointing();
  } catch (err) {
    if (world) toStill("feil");
    canvas.hidden = true;
    stage.dataset.bilde = "feil";
    console.warn("[kart] the still picture stays:", err);
  }
}

/** A row of «Naboene» under the mouse or the keyboard shows its light, and the light under the mouse its row. */
function pointing() {
  const list = neighbours?.querySelector("ol");
  if (!list) return;
  const show = (e) => {
    const row = e.target.closest("li");
    const at = row && world?.positionOf(row.dataset.id);
    if (at) world.ring(0, at, { radius: 0.035, power: 1.5, lasts: 1.6 });
  };
  list.addEventListener("pointerover", (e) => { if (e.pointerType === "mouse" && e.target.closest("li") !== e.relatedTarget?.closest?.("li")) show(e); });
  list.addEventListener("focusin", show);
}

/** A picture that does not load leaves no hole. */
for (const picture of document.querySelectorAll(".img-item img")) {
  const away = () => picture.closest(".img-item").remove();
  if (picture.complete && !picture.naturalWidth) away(); else picture.addEventListener("error", away);
}

later(loadMap);
