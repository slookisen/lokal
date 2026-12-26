// The pages one reads, the forms, the conversations, and the pages for what is not there. They work without this file:
// it lays the land in motion behind the words, shows where the producers of a conversation are, and marks in the list
// of a page's parts which one is being read.
import { narrow } from "./felles.js";
import { inSight, showMap } from "./underside.js";

const $ = (selector) => document.querySelector(selector);
const data = JSON.parse($("#sd2-data").textContent);
const top = $("#sd2-topp");
const beside = $("#li2-kart"); // the conversations have the map beside them
const lights = $("#sd2-lys");
const rows = lights ? [...lights.children] : [];
const talks = [...document.querySelectorAll("#sd2-prat > li")];
const idsOf = (rows) => [...new Set(rows.flatMap((row) => row.dataset.ider?.split(" ") ?? []))];
const talked = idsOf(talks);
let talk = null; // the conversation that is being read, on a wide window
const claim = $("#viewClaim"); // /selger, whose own script finds the producers
let found = [];

const map = showMap({
  data, on: "sd2-paa",
  load: () => import("./side-verden.js"),
  seen: () => (claim ? !claim.classList.contains("hidden") && $("#v3").getClientRects().length > 0 : // a browser without :has() shows /selger without the land
    inSight(beside && !narrow.matches ? [top, beside] : [top])),
  tappable: (e) => !!e.target.closest?.("[data-kart]") && !e.target.closest("a,button,input,select,textarea,label,form,summary,.sd2-kort"),
  begin(world, { sideView }) {
    const home = (options) => world.go(sideView(world, data.sted, {
      ids: talk ? idsOf([talk]) : talks.length ? talked : claim ? found : rows.map((row) => row.dataset.id), one: !!talk || found.length > 1,
      farm: found.length > 1 ? null : found[0] ?? data.gard, form: !!$(".sd2-skjema"),
    }), options);
    let wait = 0;
    return {
      home,
      layer: beside ? { frame: $("#v3-scene"), townNames: !data.gard, taken: ".li2-ord > *,.sm2-prat,.sm2-slutt,.li2-kart > *" } : {},
      follow() {
        if (beside && narrow.matches) $("#v3").classList.toggle("sm2-leser", scrollY > innerHeight * 0.12); // the names of the towns would lie behind the words
        if (narrow.matches || !talks.length) return;
        let here = null;
        if (scrollY > 60) for (const row of talks) if (!row.hidden && row.dataset.ider && row.getBoundingClientRect().top < innerHeight * 0.45) here = row;
        if (here === talk) return;
        talk = here;
        clearTimeout(wait);
        wait = setTimeout(() => map.home(), 300);
      },
      end: () => clearTimeout(wait),
    };
  },
});

/** On /selger: the producers a search found are lit, and the one that is taken over; the map rests behind the owner's own pages. */
if (claim) {
  new MutationObserver(() => {
    const taken = $("#claimStep2").classList.contains("hidden") && $("#claimStep2b").classList.contains("hidden") ? null : found[0] ?? data.gard;
    const now = taken ? found.slice(0, 1) : [...claim.querySelectorAll("#findMatchList [data-claim-id]")].map((b) => b.dataset.claimId).filter((id) => map.world?.positionOf(id));
    if (now.join() !== found.join()) { found = now; map.home(); }
    dispatchEvent(new Event("resize")); // looks again whether the map is in sight
  }).observe(claim, { attributes: true, attributeFilter: ["class"], childList: true, subtree: true });
  claim.addEventListener("click", (e) => { const id = e.target.closest("[data-claim-id]")?.dataset.claimId; if (id && map.world?.positionOf(id)) { found = [id]; map.home(); } }, true);
}

/** A producer in the list under the mouse or the keyboard shows its light. */
if (lights) {
  const mark = (e) => {
    const at = map.world?.positionOf(e.target.closest("li")?.dataset.id);
    if (at) map.world.ring(0, at, { radius: 0.5, power: 1.6, lasts: 1.6 });
  };
  lights.addEventListener("pointerover", (e) => { if (e.pointerType === "mouse") mark(e); });
  lights.addEventListener("focusin", mark);
}

/** The part of the page that is being read. */
const links = [...document.querySelectorAll(".sd2-innhold a")];
if (links.length) {
  const heads = links.map((link) => document.getElementById(link.hash.slice(1)));
  let now = -1;
  let asked = 0;
  const mark = () => {
    asked = 0;
    let here = 0;
    heads.forEach((head, i) => { if (head?.getBoundingClientRect().top < innerHeight * 0.3) here = i; });
    if (here === now) return;
    now = here;
    links.forEach((link, i) => { if (i === here) link.setAttribute("aria-current", "true"); else link.removeAttribute("aria-current"); });
  };
  addEventListener("scroll", () => { asked ||= requestAnimationFrame(mark); }, { passive: true });
  mark();
}
