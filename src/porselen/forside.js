// The front page: the search answers on the map, «Nær meg», and the tooth one can turn. Without this the search field
// goes to /sok, the names on the map to their pages, and the tooth is a picture.
import { gatekart } from "./apne.js";
import { $, $$, callLink, calm, canLive, el, km, menu, mostOf, onMap, phone, profilePath } from "./felles.js";

menu();
const hero = $(".f-hero");
const form = $(".f-sok");
const field = $("input", form);
const panel = $(".f-treff");
const canvas = $("canvas", hero);
const label = $(".f-kartord");
const note = $(".f-note");
const nearButton = $(".naer");
const text = JSON.parse($("#f-tekst").textContent);
const say = (template, ...values) => values.reduce((t, v) => t.replace("%", v), template);
const number = (n) => n.toLocaleString("nb");

// The street map shows what the front page shows: a search, else every clinic.
const streetButton = $("[data-gatekart]", hero);
let heading = { of: "", text: "" }; // what was asked for, as the answer says it
const streets = gatekart(streetButton, {
  box: () => $(".f-scene").getBoundingClientRect(),
  choice: () => { const what = asked(); const all = JSON.parse(streetButton.dataset.gatekart); if (!what) return all; const valg = String(new URLSearchParams(what)); return { tittel: (heading.of === valg && heading.text) || what.q || all.tittel, valg }; },
});

let map = null;
let mapFor = null; // «bred» or «hoy»: which still the live map lies on
let found = []; // the drops on the map, as [lat, lng, approx, name, key]
let marked = -1;
let turn = 0; // the newest search; answers to older ones are dropped

// ─── The live map ───────────────────────────────────────────
const kindNow = () => (phone() ? "hoy" : "bred");

async function mount() {
  const { mountMap } = await import("./kart.js");
  mapFor = kindNow();
  const still = $(".f-still");
  map = await mountMap(canvas, {
    kind: mapFor, light: phone(), calm: calm(),
    frame: () => { const [c, s] = [canvas.getBoundingClientRect(), still.getBoundingClientRect()]; return { x: s.x - c.x, y: s.y - c.y, width: s.width, height: s.height }; },
    onFrame: follow,
    onLost: () => { map = null; hero.classList.remove("klar"); if (panel.childElementCount) leave(); },
  });
  hero.classList.add("klar");
}

/** The part of the map that is free of text. */
function room() {
  const { width, height } = canvas.getBoundingClientRect();
  if (phone()) return { x: width * 0.12, y: height * 0.14, width: width * 0.76, height: height * 0.72 };
  return { x: width * 0.52, y: height * 0.12, width: width * 0.42, height: height * 0.76 };
}

function follow() {
  if (marked < 0 || !map) return;
  const at = map.dropPlace(marked);
  if (at) label.style.transform = `translate(calc(${at[0].toFixed(1)}px - 50%), calc(${at[1].toFixed(1)}px - 100% - 14px))`;
}

function mark(i) {
  if (i === marked) return;
  marked = i;
  map?.mark(i);
  label.hidden = i < 0;
  if (i >= 0) { label.textContent = found[i][3]; follow(); }
  $$("li", panel).forEach((li) => li.classList.toggle("valgt", i >= 0 && Number(li.dataset.i) === i));
}

function under(e, reach) {
  const b = canvas.getBoundingClientRect();
  return map ? map.dropAt(e.clientX - b.x, e.clientY - b.y, reach) : -1;
}
/** On a wide screen the words lie to the left on the same canvas: a press beside them is not a press on the map. */
const onWords = (e) => !phone() && e.clientX < innerWidth * 0.5;
canvas.addEventListener("pointermove", (e) => {
  if (e.pointerType === "touch") return;
  const i = under(e, 15);
  canvas.style.cursor = i >= 0 ? "pointer" : streets && !onWords(e) ? "zoom-in" : "";
  mark(i);
});
canvas.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch") mark(-1); });
canvas.addEventListener("click", (e) => {
  const touch = e.pointerType === "touch" || phone();
  const i = under(e, touch ? 26 : 15);
  if (streets && !map) { if (!onWords(e)) streets.open(); return; } // the still picture, before the live map or without it
  if (streets) {
    const b = canvas.getBoundingClientRect();
    const at = [e.clientX - b.x, e.clientY - b.y];
    // Bare land, or gold so close together that one cannot say which: the street map.
    const crowd = map.dropsAt(...at, touch ? 16 : 8);
    if (i < 0 ? !onWords(e) : crowd.length > 2) { mark(-1); streets.open(map.landAt(...at), crowd.map((n) => found[n].slice(0, 2))); return; }
  }
  // On a phone the first press says which clinic it is, the next one opens it.
  if (touch && i !== marked) { mark(i); return; }
  if (i >= 0) location.href = profilePath(found[i][3], found[i][4]);
});

// ─── The answer ─────────────────────────────────────────────
function row({ name, href, where, badges, call, i, extra }) {
  const li = el("li", { "data-i": i },
    el("a", { class: "navn", href }, name),
    el("span", { class: "om" }, extra ? el("b", {}, extra) : null, [extra ? "" : null, where, ...badges].filter((x) => x !== null && x !== undefined && (x !== "" || extra)).join(" · ").replace(/^ · /, extra ? " · " : "")),
    callLink(call));
  li.addEventListener("pointerenter", (e) => { if (e.pointerType !== "touch") mark(i); });
  li.addEventListener("pointerleave", () => mark(-1));
  li.addEventListener("focusin", () => mark(i));
  li.addEventListener("focusout", () => mark(-1));
  return li;
}

/** Shows an answer in the panel and on the map. `points` as [lat, lng, approx, name, key]. */
function show({ heading, lines, rows, more, points, focusOn }) {
  mark(-1);
  found = points;
  const back = el("button", { type: "button", class: "knapp lys" }, text.tilbake);
  back.addEventListener("click", () => { history.pushState(null, "", "/"); leave(); field.focus({ preventScroll: true }); });
  panel.replaceChildren(
    el("h2", { tabindex: "-1" }, heading),
    ...lines.map((l) => el("p", { class: "lest" }, l)),
    ...(rows.length ? [el("ul", { class: "f-liste" }, ...rows)] : []),
    el("div", { class: "f-videre" }, more, back),
  );
  hero.classList.add("har-treff", "borte");
  if (!map) return;
  map.size();
  const on = onMap(points);
  if (!on.length) { map.home(); return; }
  map.show(focusOn ? onMap(focusOn).map((p) => [p.x, p.y]) : mostOf(on), room);
  map.drop(on, calm() ? 0 : 0.75);
}

function leave() {
  turn++;
  mark(-1);
  found = [];
  panel.replaceChildren();
  hero.classList.remove("har-treff", "borte");
  field.value = "";
  note.textContent = "";
  form.removeAttribute("aria-busy");
  if (map) { map.size(); map.home(); }
}

/** The clinics of a /sted page, or what the search finds. `q` or `sted`, as in the page's own address. */
const asked = () => { const p = new URLSearchParams(location.search); const q = p.get("q")?.trim(); const sted = p.get("sted")?.trim(); return q ? { q } : sted ? { sted } : null; };
/** «sted: Bergen (poststed + kommune)» → «Bergen». */
const plain = (read) => read.replace(/^[^:]{1,24}:\s*/, "").replace(/\s*\([^)]*\)$/, "");

async function search(what, { push = true } = {}) {
  const mine = ++turn;
  if (what.q) field.value = what.q;
  note.textContent = text.leter;
  form.setAttribute("aria-busy", "true");
  try {
    const answer = await fetch(`/api/kart/tannlege/sok?${new URLSearchParams(what)}`, { headers: { accept: "application/json" } });
    if (!answer.ok) throw new Error(String(answer.status));
    const a = await answer.json();
    if (mine !== turn) return;
    field.value = a.sporring;
    heading = { of: String(new URLSearchParams(what)), text: a.sporring };
    if (push) history.pushState(null, "", `/?${new URLSearchParams(what)}`);
    note.textContent = "";
    const lines = [];
    if (a.antall === 0) lines.push(text.ingenHjelp);
    else if (a.tolket_som.length && !a.fallback) lines.push(a.tolket_som.map(plain).join(" · "));
    if (a.punkter.length < a.antall) lines.push(say(text.kart, number(a.punkter.length), number(a.antall)));
    show({
      heading: a.antall === 0 ? text.ingen : a.antall === 1 ? text.en : say(text.flere, number(a.antall)),
      lines,
      rows: a.klinikker.map((c) => row({ name: c.navn, href: c.sti, where: c.sted, badges: c.merker.map((m) => m[1]).slice(0, 2), call: c.ring?.label, i: c.punkt })),
      more: a.antall > a.klinikker.length ? el("a", { class: "knapp", href: a.side }, say(text.alle, number(a.antall))) : null,
      points: a.punkter,
    });
    if (phone()) hero.scrollIntoView({ behavior: "auto", block: "start" });
  } catch {
    if (mine === turn) note.textContent = text.feil;
  } finally {
    if (mine === turn) form.removeAttribute("aria-busy");
  }
}

// ─── «Nær meg»: the position stays in this browser ──────────
let everyone = null;
function near() {
  const mine = ++turn;
  form.removeAttribute("aria-busy"); // a search it takes over from
  note.textContent = text.posisjon;
  navigator.geolocation.getCurrentPosition(async ({ coords }) => {
    try {
      everyone ??= fetch("/api/kart/tannlege").then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); });
      const all = await everyone;
      if (mine !== turn) return;
      const sorted = all.map((c) => ({ c, far: km(coords.latitude, coords.longitude, c[0], c[1]) })).sort((a, b) => a.far - b.far).slice(0, 60);
      const first = sorted.slice(0, 7);
      note.textContent = "";
      show({
        heading: text.naermest,
        lines: [`${text.luftlinje} ${text.naerNote}`],
        rows: first.map(({ c, far }, i) => row({ name: c[3], href: profilePath(c[3], c[4]), where: c[5], badges: c[7].map((b) => b.split("|")[1]).slice(0, 1), call: c[6], i, extra: `${c[2] ? "ca. " : ""}${far < 1 ? "under 1" : number(Math.round(far))} km` })),
        more: null,
        points: sorted.map(({ c }) => c.slice(0, 5)),
        focusOn: first.map(({ c }) => c),
      });
    } catch { everyone = null; if (mine === turn) note.textContent = text.feil; }
  }, () => { if (mine === turn) note.textContent = text.nektet; }, { maximumAge: 300000, timeout: 12000 });
}

// ─── The tooth ──────────────────────────────────────────────
function tooth() {
  const stage = $(".f-tann");
  const picture = $(".scene canvas", stage);
  const slider = $("input", stage);
  const pen = picture.getContext("2d");
  const last = Number(slider.max);
  const scenes = new Map(); // details → its frames
  let scene = null, shown = last, playing = 0;

  const draw = () => {
    const frames = scenes.get(scene);
    if (!frames) return;
    // The nearest frame that has come: they arrive coarse first.
    let best = null;
    for (let d = 0; d <= last && !best; d++) best = [frames[shown - d], frames[shown + d]].find((f) => f?.complete && f.naturalWidth) ?? null;
    if (!best) return;
    pen.clearRect(0, 0, picture.width, picture.height);
    pen.drawImage(best, 0, 0, picture.width, picture.height);
    stage.classList.add("klar");
  };
  const load = (details) => {
    if (scenes.has(details)) return;
    const names = details.dataset.ruter.split(" ").filter(Boolean);
    if (names.length !== last + 1) return;
    const frames = [];
    scenes.set(details, frames);
    const order = [last, 0, 10, 5, 15].concat(names.map((_, i) => i)).filter((i, k, all) => i <= last && all.indexOf(i) === k);
    for (const i of order) { const f = new Image(); f.decoding = "async"; f.onload = () => { if (scene === details) draw(); }; f.src = `/porselen/${names[i]}`; frames[i] = f; }
  };
  const to = (n) => { shown = Math.max(0, Math.min(last, Math.round(n))); slider.value = String(shown); draw(); };
  const play = () => {
    cancelAnimationFrame(playing);
    if (calm()) { to(last); return; }
    const from = performance.now() + 120;
    const step = (now) => {
      const t = Math.max(0, Math.min(1, (now - from) / 1150));
      to((1 - (1 - t) ** 3) * last);
      if (t < 1) playing = requestAnimationFrame(step);
    };
    to(0);
    playing = requestAnimationFrame(step);
  };
  const choose = (details, { move = true } = {}) => { scene = details; load(details); draw(); if (move) play(); };

  const all = $$(".f-fag details");
  for (const d of all) {
    d.addEventListener("toggle", () => {
      if (!d.open) return;
      // Browsers without exclusive <details> (name=): close the others here.
      for (const other of all) if (other !== d && other.open) other.open = false;
      if (scene !== d) choose(d);
    });
    // The frames are fetched when somebody is about to open it.
    d.addEventListener("pointerenter", () => load(d), { once: true });
  }
  slider.addEventListener("input", () => { cancelAnimationFrame(playing); to(Number(slider.value)); });
  const box = $(".scene", stage);
  let hold = null;
  box.addEventListener("pointerdown", (e) => { hold = { x: e.clientX, n: shown }; cancelAnimationFrame(playing); box.setPointerCapture(e.pointerId); });
  box.addEventListener("pointermove", (e) => { if (hold) to(hold.n + ((e.clientX - hold.x) / box.clientWidth) * last * 1.5); });
  for (const end of ["pointerup", "pointercancel"]) box.addEventListener(end, () => { hold = null; });

  const eye = new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) { eye.disconnect(); const d = all.find((x) => x.open) ?? all[0]; if (d) choose(d, { move: true }); } }, { rootMargin: "-80px" });
  eye.observe(stage);
}

// ─── Start ──────────────────────────────────────────────────
tooth();
for (const b of $$("[data-kopier]")) {
  if (!navigator.clipboard) continue;
  b.hidden = false;
  const was = b.textContent;
  b.addEventListener("click", async () => { try { await navigator.clipboard.writeText(b.dataset.kopier); b.textContent = b.dataset.kopiert; setTimeout(() => { b.textContent = was; }, 2200); } catch { /* the address can be marked by hand */ } });
}

const elsewhere = () => { const what = asked(); if (what) location.replace(what.sted ? `/sted/${encodeURIComponent(what.sted)}` : `/sok?q=${encodeURIComponent(what.q)}`); };
if (canLive()) {
  mount().then(() => {
    if (navigator.geolocation) { nearButton.hidden = false; nearButton.addEventListener("click", near); }
    form.addEventListener("submit", (e) => { const q = field.value.trim(); e.preventDefault(); if (q) search({ q }); else field.focus(); });
    hero.addEventListener("click", (e) => {
      const a = e.target.closest("a[data-sok],a[data-sted]");
      if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
      e.preventDefault();
      search(a.dataset.sted ? { sted: a.dataset.sted } : { q: a.dataset.sok });
    });
    addEventListener("popstate", () => { const what = asked(); if (what) search(what, { push: false }); else if (panel.childElementCount) leave(); });
    if (asked()) search(asked(), { push: false });
    // Turned on its side, or a window made narrow: the other still picture lies under the map now.
    let wait = 0;
    addEventListener("resize", () => {
      clearTimeout(wait);
      wait = setTimeout(() => { if (map && kindNow() !== mapFor) { mapFor = kindNow(); map.lie(mapFor); } }, 250);
    });
  }).catch((err) => { console.warn("kart:", err); elsewhere(); });
} else elsewhere();
