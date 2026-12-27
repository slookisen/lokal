// A producer's profile. The page works without this file: every word is in the HTML. This lays the map over the still
// picture: the land around the farm at the top, the nearest lights beside «Naboene», and the cards of kartlag.js.
import { inSight, showMap } from "./underside.js";

const data = JSON.parse(document.querySelector("#pf2-data").textContent);
const $ = (selector) => document.querySelector(selector);
const page = $("#v3");
const windows = [...document.querySelectorAll("[data-kart]")]; // the parts of the page the map is seen through
const neighbours = document.querySelector("#pf2-naboer");
let way = null; // the road «Veien dit» (veien.js) has got an answer about, while its panel is open: [[lat, lng], …]

const map = showMap({
  data, on: "pf2-paa",
  load: () => import("./profil-verden.js"),
  seen: () => inSight(windows),
  tappable: (e) => !!e.target.closest?.("[data-kart]") && !e.target.closest("a,button,input,select,label,form,.pf2-glass"),
  begin(world, { profileViews, openRoad }) {
    const views = profileViews(world, data.id, data.naboer);
    let part = "top";
    let road = null; // `way` as it is drawn
    let drawn = null;
    let shown = false; // the map has been there since before this press
    /** The road as the visitor has asked for it, or none. While it shows, the page's own words step back (rfb-veien-felt.ts). */
    function followWay() {
      if (way === drawn) return;
      drawn = way;
      road?.close();
      road = way && openRoad(world, data.id, way, { panel: $("#pf2-veien"), menu: $(".nav"), buttons: $("#v3-stans"), pressed: shown });
      page.classList.toggle("pf2-rute", !!road);
      // The words step back, and so does the button that was just pressed: the keyboard goes on inside the panel.
      const focused = road && document.activeElement?.closest(".pf2-sti,.pf2-ord,.pf2-note");
      if (focused && !$("#pf2-veien").contains(document.activeElement)) $("#pf2-veien .pf2-veien-lukk").focus({ preventScroll: true });
    }
    const home = (options) => {
      followWay();
      shown = true;
      return world.go(part === "top" && road ? road.view() : views[part](), options);
    };
    return {
      home,
      layer: {
        around: () => (data.id ? [data.id, ...data.naboer] : null), // the whole map starts here, not over the country
        ends: () => road?.ends, taken: ".pf2-glass,.pf2-papir,.kl-knapp,.v3-stans",
      },
      end: () => page.classList.remove("pf2-rute"),
      /** Where the reader is decides which view the map shows. */
      follow() {
        const b = neighbours?.getBoundingClientRect();
        const now = b && b.top < innerHeight * 0.75 && b.bottom > 0 ? "near" : "top";
        if (now !== part) { part = now; home(); }
      },
    };
  },
});

document.addEventListener("veien-dit", ({ detail }) => {
  const now = detail?.linje ?? null;
  if (now !== way) { way = now; map.home(); }
});

/** A row of «Naboene» under the mouse or the keyboard shows its light. */
const list = neighbours?.querySelector("ol");
if (list) {
  const show = (e) => {
    const row = e.target.closest("li");
    const at = row && map.world?.positionOf(row.dataset.id);
    if (at) map.world.ring(0, at, { radius: 0.035, power: 1.5, lasts: 1.6 });
  };
  list.addEventListener("pointerover", (e) => { if (e.pointerType === "mouse" && e.target.closest("li") !== e.relatedTarget?.closest?.("li")) show(e); });
  list.addEventListener("focusin", show);
}

/** A picture that does not load leaves no hole. */
for (const picture of document.querySelectorAll(".img-item img")) {
  const away = () => picture.closest(".img-item").remove();
  if (picture.complete && !picture.naturalWidth) away(); else picture.addEventListener("error", away);
}
