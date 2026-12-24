// A page with a list of producers: a search, a place, a sales channel. The page works without this file: every row is in
// the HTML, and what shows more of them or one kind of goods is in the page itself. This lays the map beside the list:
// the same producers as lights, with the number of their row.
import { narrow } from "./felles.js";
import { inSight, showMap } from "./underside.js";

const $ = (selector) => document.querySelector(selector);
const data = JSON.parse($("#li2-data").textContent);
const stage = $("#v3-scene");
const top = $("#li2-topp");
const beside = $("#li2-kart");
const words = $("#li2-ord");
const paper = $("#li2-papir");
const list = $("#li2-rader");
const all = list ? [...list.children] : [];
const FIRST = 12; // numbers on the map at a time

const shown = () => all.filter((row) => !row.hidden);
/** Everyone in the list, or of the kind of goods that is chosen; also the rows «Vis … til» still holds back. */
const hits = () => all.filter((row) => row.getAttribute("hidden") !== "").map((row) => row.dataset.id).filter(Boolean);

let numbers = null;
const upright = matchMedia("(max-width: 899px) and (max-aspect-ratio: 1/1)");

/** The part of the window with nothing over the map. On a phone held upright it is what lies between the words and the paper. */
function freeArea() {
  if (!upright.matches) return narrow.matches ? [0.6, 0.38, 0.94, 0.9] : [0.56, 0.16, 0.94, 0.88];
  const from = (words.getBoundingClientRect().bottom + scrollY + 46) / innerHeight;
  const to = (paper.getBoundingClientRect().top + scrollY - 26) / innerHeight;
  return to - from > 0.1 ? [0.1, from, 0.9, Math.min(to, 0.95)] : [0.1, to - 0.1, 0.9, to];
}

const map = showMap({
  data, on: "li2-paa",
  load: () => import("./liste-verden.js"),
  seen: () => inSight(narrow.matches ? [top] : [top, beside]),
  tappable: (e) => !!e.target.closest?.("[data-kart]") && !e.target.closest("a,button,input,select,label,form"),
  begin(world, { Numbers, listView, wayView, drawWay }) {
    numbers = new Numbers(world, stage, {
      hidden: () => map.busy,
      top: () => (upright.matches ? words.getBoundingClientRect().bottom + 6 : narrow.matches ? 112 : 0), // the map's buttons
    });
    const inView = new Set();
    const number = () => {
      const lit = shown().filter((row) => row.dataset.id);
      const here = !narrow.matches && scrollY > innerHeight * 0.35 ? lit.filter((row) => inView.has(row)) : lit.slice(0, FIRST);
      for (const row of all) row.classList.toggle("li2-paa-kartet", here.includes(row));
      numbers.set(here.map((row) => ({ id: row.dataset.id, number: row.querySelector(".li2-nr").textContent })));
    };
    let wait = 0;
    const watcher = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) inView.add(e.target); else inView.delete(e.target);
      clearTimeout(wait);
      wait = setTimeout(number, 120);
    }, { rootMargin: "-40px 0px" });
    for (const row of all) watcher.observe(row);
    const { vei } = data; // the list is a way to drive
    const everyone = all.map((row) => row.dataset.id).filter(Boolean);
    const home = (options) => world.go(vei
      ? wayView(world, { way: vei, on: everyone, ids: hits(), area: freeArea() })
      : listView(world, { ids: hits(), first: data.alle ? Infinity : FIRST, area: freeArea() }), options);
    if (vei) drawWay(world, vei, everyone);
    const again = () => { number(); map.home(); };
    list?.addEventListener("li2-endret", again);
    upright.addEventListener("change", again);
    number();
    return {
      home,
      layer: {
        frame: stage, townNames: true, around: hits, taken: ".li2-ord > *,.li2-papir,.li2-kart > *",
        among: () => shown().map((row) => row.dataset.id).filter(Boolean),
        numberAt: (x, y) => numbers?.at(x, y) ?? null,
        onPoint: (point) => { for (const row of all) row.classList.toggle("li2-her", !!point && row.dataset.id === point.id); numbers?.mark(point?.id); },
      },
      end() {
        watcher.disconnect();
        clearTimeout(wait);
        numbers.end();
        numbers = null;
        list?.removeEventListener("li2-endret", again);
        upright.removeEventListener("change", again);
        for (const row of all) row.classList.remove("li2-paa-kartet", "li2-her");
      },
    };
  },
});

/** A row under the mouse or the keyboard shows its light. */
let marked = null;
function mark(row) {
  const id = row?.dataset.id;
  if (!map.world || id === marked) return;
  marked = id;
  numbers?.mark(id);
  const at = id && map.world.positionOf(id);
  if (at) map.world.ring(0, at, { radius: Math.max(0.05, (map.world.shown?.r ?? 1) * 0.05), power: 1.6, lasts: 1.6 });
}
if (list) {
  list.addEventListener("pointerover", (e) => { if (e.pointerType === "mouse") mark(e.target.closest("li")); });
  list.addEventListener("pointerleave", () => mark(null));
  list.addEventListener("focusin", (e) => mark(e.target.closest("li")));
  list.addEventListener("focusout", () => mark(null));
}
