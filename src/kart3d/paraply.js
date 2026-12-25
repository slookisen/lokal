// The front page of agentplatform.no. The page works without this file: every text and link is in the HTML, over still
// pictures. This lays the map over them once the page is ready, and opens the services out of it: the camera flies to
// the service, the picture goes out of focus, and the service's own front page starts from that same picture
// (services/paraply-overgang.ts gives both sides the picture, and says how long it takes).
// It stores nothing in the browser: agentplatform.no promises that on /personvern.
import { calm, fit, later, narrow } from "./felles.js";

const root = document.documentElement;
const journey = document.querySelector("#reise");
const { kart, punkter, spor, slor, ord } = JSON.parse(document.querySelector("#ap-data").textContent);
const chapters = [...journey.querySelectorAll("[data-kapittel]")];
const canvas = journey.querySelector("canvas");
const pause = document.querySelector("#stans");
const upright = matchMedia("(max-aspect-ratio: 4/5)"); // TALL in routes/rfb-nye-forsider-grunn.ts
let scene = null;

// ── To a service ────────────────────────────────────────────────────────────

let leaving = null;

/** The picture out of focus, over everything; services/paraply-overgang.ts has its styles. */
const veil = document.createElement("div");
veil.setAttribute("aria-hidden", "true");
document.body.append(veil);

function leave(link) {
  const service = link.dataset.til;
  const to = new URL(link.href);
  to.hash = spor;
  const seen = scene && !scene.paused && journey.getBoundingClientRect().bottom > innerHeight * 0.4;
  const flight = seen ? scene.fly(service) * 1000 : 0;
  root.classList.add("ap-reiser");
  veil.className = `ap-slor ap-slor-${service}`;
  void getComputedStyle(veil, "::before").opacity; // drawn clear first, so there is something to fade from
  const covered = Math.max(0, flight - slor);
  leaving = [
    setTimeout(() => veil.classList.add("ap-paa"), covered),
    setTimeout(() => location.assign(to), covered + slor),
    setTimeout(stay, covered + slor + 8000), // no answer from the other site: give the page back
  ];
}

function stay() {
  if (!leaving) return;
  leaving.forEach(clearTimeout);
  leaving = null;
  root.classList.remove("ap-reiser");
  veil.classList.remove("ap-paa");
  scene?.back();
}

document.addEventListener("click", (e) => {
  const link = e.target.closest?.("a[data-til]");
  if (!link || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || calm.matches) return;
  e.preventDefault();
  if (!leaving) leave(link);
});
addEventListener("pageshow", (e) => { if (e.persisted) stay(); });

// A visitor about to go: the connection is ready before the click.
const greeted = new Set();
function greet(link) {
  const { origin } = new URL(link.href);
  if (greeted.has(origin)) return;
  greeted.add(origin);
  document.head.append(Object.assign(document.createElement("link"), { rel: "preconnect", href: origin }));
}
for (const link of document.querySelectorAll("a[data-til]")) {
  const service = link.dataset.til;
  const on = () => { greet(link); scene?.point(service); };
  const off = () => scene?.point(null);
  link.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") on(); else greet(link); });
  link.addEventListener("pointerleave", off);
  link.addEventListener("focus", () => { if (link.matches(":focus-visible")) on(); });
  link.addEventListener("blur", off);
}

// ── The map ─────────────────────────────────────────────────────────────────

/** Where the page is among the pictures: 0 at the top, 1 when the first service fills the screen, and so on. */
const step = () => chapters.reduce((sum, chapter) => sum + Math.min(1, Math.max(0, 1 - chapter.getBoundingClientRect().top / innerHeight)), 0);

function toStill(why) {
  scene?.stop();
  scene = null;
  journey.classList.remove("ap-3d");
  journey.dataset.bilde = why;
  pause.hidden = true;
}

async function loadMap() {
  if (!kart || !fit()) { journey.dataset.bilde = "still"; return; }
  try {
    const [{ openUmbrella }, answer] = await Promise.all([
      import("./paraply-scene.js"),
      fetch(punkter).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))),
    ]);
    canvas.hidden = false;
    scene = await openUmbrella(canvas, { answer, small: narrow.matches, tall: () => upright.matches, step, onFail: toStill });
    if (!scene) { canvas.hidden = true; journey.dataset.bilde ||= "still"; return; }
    journey.classList.add("ap-3d");
    journey.dataset.bilde = "3d";
    pause.hidden = false;
    pause.addEventListener("click", () => {
      scene.paused = !scene.paused;
      pause.classList.toggle("er-stanset", scene.paused);
      pause.querySelector("span").textContent = scene.paused ? ord.start : ord.stans;
    });
    calm.addEventListener("change", () => { if (calm.matches && scene) toStill("still"); });
  } catch (err) {
    canvas.hidden = true;
    journey.dataset.bilde = "feil";
    console.warn("[kart] the still pictures stay:", err);
  }
}

later(loadMap);
