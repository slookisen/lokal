// A list and a clinic's page: the porcelain map beside it goes to the clinics on the page. Point at a card and its gold
// lights up; press the gold and its card is found. Everything the map shows is in the list, so it is not read aloud.
import { $, $$, calm, canLive, menu, mostOf, onMap, phone } from "./felles.js";

menu();
const box = $("[data-kart]");
const cards = box?.dataset.p ? [box] : $$(".kk[data-p]").filter((c) => !c.closest(".pr"));
const read = (e) => e.dataset.p.split(",").map(Number);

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
  const alone = cards[0] === box;
  const note = $(".note", box);
  if (note && cards.some((c) => read(c)[2])) note.hidden = false;
  map.show(mostOf(points), () => {
    const { width, height } = canvas.getBoundingClientRect();
    const edge = Math.min(width, height) * 0.13;
    return { x: edge, y: edge, width: width - 2 * edge, height: height - 2 * edge - (note && !note.hidden ? 34 : 0) };
  });
  map.drop(points, 0.7);
  if (alone) return;

  const choose = (i) => { map.mark(i); cards.forEach((c, k) => c.classList.toggle("valgt", k === i)); };
  cards.forEach((c, i) => {
    c.addEventListener("pointerenter", (e) => { if (e.pointerType !== "touch") map.mark(i); });
    c.addEventListener("pointerleave", () => map.mark(-1));
    c.addEventListener("focusin", () => map.mark(i));
    c.addEventListener("focusout", () => map.mark(-1));
  });
  const under = (e, reach) => { const b = canvas.getBoundingClientRect(); return map.dropAt(e.clientX - b.x, e.clientY - b.y, reach); };
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return;
    const i = under(e, 16);
    canvas.style.cursor = i < 0 ? "" : "pointer";
    choose(i);
  });
  canvas.addEventListener("pointerleave", () => choose(-1));
  canvas.addEventListener("click", (e) => {
    const i = under(e, 26);
    if (i < 0) return;
    choose(i);
    cards[i].scrollIntoView({ behavior: calm() ? "auto" : "smooth", block: "center" });
  });
}

if (box && cards.length && canLive()) {
  const eye = new IntersectionObserver((seen) => {
    if (!seen.some((s) => s.isIntersecting)) return;
    eye.disconnect();
    start().catch((err) => console.warn("kart:", err));
  }, { rootMargin: "200px" });
  eye.observe(box);
}
