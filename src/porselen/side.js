// A list and a clinic's page: the porcelain map beside it goes to the clinics on the page. Point at a card and its gold
// lights up; press the gold and its card is found. Everything the map shows is in the list, so it is not read aloud.
import { gatekart } from "./apne.js";
import { $, $$, calm, canLive, menu, mostOf, onMap, phone } from "./felles.js";

menu();
const box = $("[data-kart]");
const cards = box?.dataset.p ? [box] : $$(".kk[data-p]").filter((c) => !c.closest(".pr"));
const read = (e) => e.dataset.p.split(",").map(Number);
const streets = box && gatekart($("[data-gatekart]", box), { box: () => box.getBoundingClientRect() });
const alone = cards[0] === box;
// Beside a list the live map says itself what was pressed. A single clinic's map, and the still picture, are one place.
const whole = () => alone || !box.classList.contains("klar");
if (streets) box.addEventListener("click", (e) => { if (whole() && !e.target.closest("a,button")) streets.open(); });

async function start() {
  const { mountMap } = await import("./kart.js");
  const canvas = $("canvas", box);
  const still = $("img", box);
  const map = await mountMap(canvas, {
    kind: "hoy", light: phone(), calm: calm(),
    frame: () => { const [c, s] = [canvas.getBoundingClientRect(), still.getBoundingClientRect()]; return { x: s.x - c.x, y: s.y - c.y, width: s.width, height: s.height }; },
    onLost: () => box.classList.remove("klar"),
  });
  box.classList.add("klar");
  const points = onMap(cards.map(read));
  const note = $(".note", box);
  if (note && cards.some((c) => read(c)[2])) note.hidden = false;
  map.show(mostOf(points), () => {
    const { width, height } = canvas.getBoundingClientRect();
    const edge = Math.min(width, height) * 0.13;
    return { x: edge, y: edge, width: width - 2 * edge, height: height - 2 * edge - (note && !note.hidden ? 34 : 0) };
  });
  map.drop(points, 0.7);
  const spot = (e) => { const b = canvas.getBoundingClientRect(); return [e.clientX - b.x, e.clientY - b.y]; };
  const under = (e, reach) => map.dropAt(...spot(e), reach);
  if (alone) return;

  const choose = (i) => { map.mark(i); cards.forEach((c, k) => c.classList.toggle("valgt", k === i)); };
  cards.forEach((c, i) => {
    c.addEventListener("pointerenter", (e) => { if (e.pointerType !== "touch") map.mark(i); });
    c.addEventListener("pointerleave", () => map.mark(-1));
    c.addEventListener("focusin", () => map.mark(i));
    c.addEventListener("focusout", () => map.mark(-1));
  });
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return;
    const i = under(e, 16);
    canvas.style.cursor = i >= 0 ? "pointer" : streets ? "zoom-in" : "";
    choose(i);
  });
  canvas.addEventListener("pointerleave", () => choose(-1));
  canvas.addEventListener("click", (e) => {
    if (whole()) return;
    const i = under(e, 26);
    // Bare land, or gold so close together that one cannot say which: the street map.
    const crowd = streets ? map.dropsAt(...spot(e), e.pointerType === "touch" ? 16 : 8) : [];
    if (streets && (i < 0 || crowd.length > 2)) { streets.open(map.landAt(...spot(e)), crowd.map((n) => read(cards[n]).slice(0, 2))); return; }
    if (i < 0) return;
    choose(i);
    cards[i].scrollIntoView({ behavior: calm() ? "auto" : "smooth", block: "center" });
  });
}

const live = box && cards.length && canLive();
if (streets) box.classList.add("trykk");
if (live) {
  const eye = new IntersectionObserver((seen) => {
    if (!seen.some((s) => s.isIntersecting)) return;
    eye.disconnect();
    start().catch((err) => console.warn("kart:", err));
  }, { rootMargin: "200px" });
  eye.observe(box);
}
