// The front page for buyers. The page works without this file: the search is a plain form to /sok, and every text is
// in the HTML. This makes the search answer on the page, and lays the map over the still picture once the page is ready.
// It holds no words: they come from the page's #v3-tekst.
import { spread } from "./naaler.js";
import { fill, sentenceFor } from "./ord.js";
import { oneAtATime, whenInView } from "./vente.js";

const $ = (selector, within = document) => within.querySelector(selector);
const page = $("#v3");
const { tekst: T, adresser, samtale } = JSON.parse($("#v3-tekst").textContent);
const finn = $("#finn");
const form = $("#v3-form");
const input = $("input[name=q]", form);
const near = $("#v3-naer");
const nearButton = $("button", near);
const radius = $("select", near);
const answerBox = $("#v3-svar");
const sentence = $("#v3-setning");
const aloud = $("#v3-lyd"); // for a screen reader: it is there before the answer, so the answer is read out
const list = $("#v3-treff");
const all = $("#v3-alle");
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const narrow = matchMedia("(max-width: 899px)"); // the size for phones
const upright = matchMedia("(max-width: 899px) and (max-aspect-ratio: 1/1)"); // the words over the map, not beside it
const ROWS = 5;
const NUMBERED = 3;

let scene = null;
let hits = []; // the ids of the search on the map now
let pins = [];
let flight = null; // where the search is, for the camera

// ── The search ──────────────────────────────────────────────────────────────

const asking = oneAtATime((busy) => { if (busy) finn.setAttribute("aria-busy", "true"); else finn.removeAttribute("aria-busy"); });
const params = (search) => new URLSearchParams(Object.entries(search).filter(([, v]) => v !== undefined && v !== ""));
const sokPage = (search) => `${form.action}?${params(search)}`;

/** The map search's answer; null when a newer search has taken over, or the visitor has cleared it. Rejects when there is no answer. */
async function ask(search, mine) {
  const slow = setTimeout(() => mine.abort(), 12_000);
  try {
    const answer = await fetch(`${adresser.sok}?${params(search)}`, { signal: mine.signal, headers: { Accept: "application/json" } });
    if (!answer.ok) throw new Error(String(answer.status));
    const json = await answer.json();
    return asking.is(mine) ? json : null;
  } catch (err) {
    if (!asking.is(mine)) return null;
    throw err;
  } finally {
    clearTimeout(slow);
  }
}

async function find(search, { restore = false } = {}) {
  const own = search.lat !== undefined;
  const mine = asking.start();
  try {
    let answer = await ask(search, mine);
    if (!answer) return;
    if (answer.go_to) { location.assign(answer.go_to); return; }
    let words = sentenceFor(answer, T, { near: own });
    const place = own ? T.deg : answer.place?.name;
    if (answer.unmatched_terms.length && place) {
      // Unknown goods near a known place: say so, and show who is there.
      const there = await ask(own ? { ...search, q: "" } : { q: answer.place.name }, mine);
      if (!there) return;
      if (there.count) {
        words = fill(T.K20, { ord: answer.unmatched_terms.join(" "), sted: place });
        answer = there;
      }
    }
    show(answer, words, search, own);
    if (!restore) history.replaceState({ ...history.state, sok: search }, "");
  } catch {
    // The search page can still answer.
    if (restore) reset(); else location.assign(sokPage(search));
  } finally {
    asking.done(mine);
  }
}

function row(hit, number) {
  const li = document.createElement("li");
  const a = document.createElement("a");
  a.href = hit.path;
  const badge = document.createElement("i");
  if (number) badge.textContent = number;
  const name = document.createElement("b");
  name.textContent = hit.name;
  name.translate = false;
  const where = document.createElement("span");
  const km = hit.distance_km === null ? "" : hit.distance_km < 1 ? "< 1 km" : `${Math.round(hit.distance_km)} km`;
  where.textContent = [hit.place, km].filter(Boolean).join(" · ");
  a.append(badge, name, where);
  li.append(a);
  return li;
}

function show(answer, words, search, own) {
  const { producers } = answer;
  sentence.textContent = words;
  aloud.textContent = words;
  const place = own ? T.deg : answer.place?.name;
  if (place && !answer.widened) list.setAttribute("aria-label", fill(T.K4, { sted: place }));
  else list.setAttribute("aria-label", words);
  const numbered = [];
  list.replaceChildren(...producers.slice(0, ROWS).map((hit) => {
    if (!hit.position || numbered.length === NUMBERED) return row(hit, 0);
    numbered.push(hit);
    return row(hit, numbered.length);
  }));
  list.hidden = !producers.length;
  all.hidden = producers.length <= ROWS;
  all.href = sokPage(search);
  page.classList.add("v3-har-svar");
  answerBox.hidden = false;
  near.classList.toggle("v3-trengs", answer.needs_position);
  hits = producers.filter((p) => p.position).map((p) => p.id);
  const inArea = answer.radius_km !== null && !answer.widened;
  const centre = own ? { lat: Number(search.lat), lng: Number(search.lng) } : answer.place;
  flight = inArea && centre && hits.length ? { ...centre, km: farthest(producers) ?? answer.radius_km } : null;
  pins = numbered.map((hit, i) => ({ id: hit.id, number: i + 1 }));
  onMap();
}

const farthest = (producers) => {
  const km = producers.slice(0, 12).map((p) => p.distance_km).filter((n) => n !== null);
  return km.length > 2 ? Math.max(...km) : null;
};

function reset() {
  asking.stop();
  aloud.textContent = "";
  page.classList.remove("v3-har-svar");
  answerBox.hidden = true;
  near.classList.remove("v3-trengs");
  list.replaceChildren();
  hits = [];
  pins = [];
  flight = null;
  history.replaceState({ ...history.state, sok: null }, "");
  onMap();
}

const toTop = () => scrollTo({ top: 0, behavior: calm.matches ? "auto" : "smooth" });

form.addEventListener("submit", (e) => {
  e.preventDefault();
  const q = input.value.trim();
  if (!q) { reset(); input.focus(); return; }
  if (matchMedia("(pointer: coarse)").matches) input.blur(); // the keyboard goes away, the hits come into view
  find({ q });
});

$("#v3-nullstill").addEventListener("click", () => { input.value = ""; reset(); input.focus({ preventScroll: true }); });

page.addEventListener("click", (e) => {
  const goods = e.target.closest("a[data-sok]");
  if (!goods || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
  e.preventDefault();
  input.value = goods.dataset.sok;
  toTop();
  find({ q: goods.dataset.sok }).then(() => sentence.focus({ preventScroll: true }));
});

if ("geolocation" in navigator) {
  const label = $("span", nearButton);
  const words = label.textContent;
  nearButton.addEventListener("click", () => {
    label.textContent = T.henter;
    nearButton.disabled = true;
    const back = (text, ms) => { label.textContent = text; nearButton.disabled = false; if (ms) setTimeout(() => { label.textContent = words; }, ms); };
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      back(words);
      find({ q: input.value.trim(), lat: coords.latitude.toFixed(3), lng: coords.longitude.toFixed(3), radius: radius.value });
    }, () => back(T.avslaatt, 2500), { enableHighAccuracy: false, timeout: 8000 });
  });
} else near.hidden = true;

// Back from a profile: the search stands where it was.
const before = history.state?.sok;
if (before && performance.getEntriesByType("navigation")[0]?.type === "back_forward") {
  input.value = before.q ?? "";
  if (before.radius) radius.value = before.radius;
  find(before, { restore: true });
}

// ── The map ─────────────────────────────────────────────────────────────────

const stage = $("#v3-scene");
const canvas = $("canvas", stage);
const pinBox = $("#v3-merker");
const talk = $("#samtale");
const pause = $("#v3-stans");

/** The camera on the way down the page: over the country, low in the morning, and by the place in the conversation. */
function shots(at) {
  const [x, , z] = samtale ? at(samtale.lat, samtale.lng) : [-1.05, 0, 5.75];
  return upright.matches
    ? [
      { p: [-2.0, 7.2, 13.6], l: [-0.15, 0, 4.1], f: 41, o: [0, -0.2], s: "dawn" },
      { p: [-1.7, 1.8, 10.2], l: [-0.3, 0.6, 3.6], f: 52, o: [0, -0.1], s: "morning" },
      { p: [x - 1.4, 1.5, z + 2.25], l: [x, 0, z], f: 44, o: [0, -0.3], s: "night" },
    ]
    : [
      { p: [-3.7, 3.9, 10.6], l: [0.4, 0, 2.6], f: 34, o: [-0.17, 0], s: "dawn" },
      { p: [-1.9, 1.5, 9.6], l: [0, 0.62, 3.2], f: 42, o: [0, 0], s: "morning" },
      { p: [x - 1.5, 1.02, z + 1.95], l: [x, 0, z], f: 33, o: [-0.2, 0.02], s: "night" },
    ];
}

/** Where the page is among the shots: 0 at the top, 1 when the promise fills the screen, 2 at the conversation. */
function step() {
  const h = innerHeight;
  const seen = (element) => Math.min(1, Math.max(0, 1 - element.getBoundingClientRect().top / h));
  return seen($("#loftet")) + seen(talk);
}

/** Upright, the place searched from stands between the field and the list; the beams need the most room above it. */
function gapInAnswer() {
  const above = near.getBoundingClientRect().bottom;
  return scrollY + above + (answerBox.getBoundingClientRect().top - above) * 0.62;
}

function searchShot(at) {
  const [x, , z] = at(flight.lat, flight.lng);
  const far = Math.min(2.6, Math.max(0.75, flight.km / 55));
  return upright.matches
    ? { p: [x - 0.75 * far, 1.9 * far, z + 2.6 * far], l: [x, 0, z], f: 40, o: [0, 0.5 - gapInAnswer() / scene.height] }
    : { p: [x - 1.0 * far, 1.35 * far, z + 2.05 * far], l: [x, 0, z], f: 32, o: [-0.17, 0] };
}

let talking = false;

/** Shows the search, or the producers in the conversation, on the map. */
function onMap() {
  if (!scene) return;
  scene.select(hits.length ? hits : null);
  scene.fly(flight ? searchShot(scene.at) : null);
  if (flight) scene.ring(0, scene.at(flight.lat, flight.lng), { radius: Math.min(1, flight.km / 100), power: 1.2 });
  pinBox.replaceChildren(...pins.map((pin) => { pin.element = document.createElement("b"); pin.element.textContent = pin.number; return pin.element; }));
}

const move = (element, x, y, on) => {
  element.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
  element.classList.toggle("v3-paa", on);
};

function onFrame() {
  const near = step() > 1.55;
  if (samtale && near !== talking) {
    talking = near;
    if (near) {
      scene.select(samtale.ids, { hit: 2.2, rest: 0.55 });
      const spot = scene.at(samtale.lat, samtale.lng, 60);
      scene.ring(1, spot, { radius: 0.55, power: 1.5 });
      setTimeout(() => talking && scene.ring(2, spot, { radius: 0.55, power: 1.1 }), 500);
    } else scene.select(hits.length ? hits : null);
  }
  if (pins.length) placePins();
  if (named && !label.hidden) placeName();
}

const PIN_ROOM = 31;
function placePins() {
  const show = !talking && (!flight || scene.flown > 0.8);
  const seen = [];
  for (const pin of pins) {
    const at = scene.positionOf(pin.id);
    const s = at && scene.toScreen([at[0], at[1] + 0.02, at[2]]);
    if (!s?.inFront) pin.element.classList.remove("v3-paa");
    else seen.push({ pin, x: s.x, y: s.y });
  }
  for (const s of spread(seen, PIN_ROOM)) move(s.pin.element, s.x, s.y, show);
}

// The name by a light: under the mouse, or after a tap. The rows are the way there by keyboard.
const label = document.createElement("a");
label.className = "v3-navn";
label.hidden = true;
label.tabIndex = -1;
let named = null;
function placeName() {
  const at = scene.positionOf(named.id);
  const s = scene.toScreen(at);
  if (!s.inFront) { nameLight(null); return; }
  const half = label.offsetWidth / 2 + 8;
  move(label, Math.min(scene.width - half, Math.max(half, s.x)), s.y, true);
}
function nameLight(point) {
  if (point === named) return;
  named = point;
  label.hidden = !point;
  finn.classList.toggle("v3-peker", !!point);
  if (!point) return;
  if (!label.isConnected) finn.append(label);
  label.href = point.path;
  label.textContent = point.name;
  if (point.place && !point.name.includes(point.place)) { const small = document.createElement("small"); small.textContent = point.place; label.append(small); }
  placeName();
}
const CONTROLS = "a,button,input,select,label,form,.v3-svar";
function lightUnder(e, reach) {
  if (!scene || step() > 0.4 || e.target.closest(CONTROLS)) return null;
  const box = canvas.getBoundingClientRect();
  return scene.lightAt(e.clientX - box.left, e.clientY - box.top, reach);
}
function listenForLights() {
  let waiting = 0;
  finn.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" || waiting) return;
    waiting = requestAnimationFrame(() => { waiting = 0; if (scene) nameLight(lightUnder(e, 14)); });
  });
  finn.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") nameLight(null); });
  finn.addEventListener("click", (e) => {
    if (e.target.closest(CONTROLS)) return;
    const point = lightUnder(e, e.pointerType === "mouse" ? 14 : 26);
    // A mouse has seen the name already. A finger gets the name first, and opens the profile by it.
    if (point && e.pointerType === "mouse") location.assign(point.path);
    else nameLight(point);
  });
}

// ── The conversation plays when it comes into view, once the map is there ───

function playConversation() {
  const question = $("#v3-sporsmal");
  if (!question || talk.getBoundingClientRect().top < innerHeight * 0.8) return; // already read: leave it as it is
  const text = question.textContent;
  // The whole question stands there from the start, for a screen reader and so nothing moves; the rest of it is unseen.
  const rest = document.createElement("span");
  rest.style.opacity = 0;
  const type = (shown) => { rest.textContent = text.slice(shown); question.replaceChildren(text.slice(0, shown), rest); };
  type(0);
  talk.classList.add("v3-spiller");
  whenInView(question.parentElement, () => {
    if (scene?.paused) { type(text.length); talk.classList.remove("v3-spiller"); return; }
    let shown = 0;
    const next = () => {
      type(++shown);
      if (shown < text.length) setTimeout(next, 34); else talk.classList.add("v3-spurt");
    };
    talk.classList.add("v3-skriver");
    next();
    setTimeout(() => talk.classList.add("v3-svart"), text.length * 34 + 1500);
  });
}

// ── Loading ─────────────────────────────────────────────────────────────────

/** A machine and a connection fit for the map. Everybody else keeps the still picture, and downloads none of it. */
function fit() {
  const link = navigator.connection;
  if (calm.matches || link?.saveData || /2g/.test(link?.effectiveType ?? "")) return false;
  if ((navigator.deviceMemory ?? 8) < 2 || (navigator.hardwareConcurrency ?? 8) < 3) return false;
  const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return !!gl;
}

function toStill(why) {
  scene?.stop();
  scene = null;
  stage.classList.remove("v3-3d");
  stage.dataset.bilde = why;
  pinBox.replaceChildren();
  nameLight(null);
  pause.hidden = true;
}

const PAUSE_KEY = "rfb-bevegelse";
const stored = () => { try { return localStorage.getItem(PAUSE_KEY); } catch { return null; } };
function setPaused(paused) {
  scene.paused = paused;
  page.classList.toggle("v3-rolig", paused);
  $("span", pause).textContent = paused ? T.K24 : T.K23;
  pause.classList.toggle("v3-stanset", paused);
  try { localStorage.setItem(PAUSE_KEY, paused ? "av" : "paa"); } catch { /* private window */ }
}

async function loadMap() {
  if (!adresser.kart || !fit()) { stage.dataset.bilde = "still"; return; }
  try {
    const [{ openScene }, points] = await Promise.all([
      import("./scene.js"),
      fetch(adresser.punkter).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))),
    ]);
    canvas.hidden = false;
    scene = await openScene(canvas, { points: points.points, small: narrow.matches, shots, step, onFrame: () => scene && onFrame(), onFail: toStill });
    if (!scene) { canvas.hidden = true; stage.dataset.bilde = "still"; return; }
    stage.classList.add("v3-3d");
    stage.dataset.bilde = "3d";
    onMap();
    listenForLights();
    playConversation();
    pause.hidden = false;
    pause.addEventListener("click", () => setPaused(!scene.paused));
    if (stored() === "av") setPaused(true);
    calm.addEventListener("change", () => { if (calm.matches && scene) toStill("still"); });
  } catch (err) {
    canvas.hidden = true;
    stage.dataset.bilde = "feil";
    console.warn("[kart] the still picture stays:", err);
  }
}

// The first second belongs to the page: asked at once, a browser still busy with the page's first picture makes
// everything wait a quarter of a second for the graphics card; a second later it answers in a few milliseconds.
const idle = () => (window.requestIdleCallback ? requestIdleCallback(loadMap, { timeout: 1500 }) : loadMap());
const later = () => setTimeout(idle, 1000);
if (document.readyState === "complete") later(); else addEventListener("load", later, { once: true });
