// The top of the producers' page. The page works without this file: the field is a plain form to /selger, which makes
// the same search, and every text is in the HTML. This makes the check answer on the page, sets the corn in motion over
// the still picture, and flies to the farm on the map. It holds no words: they come from the page's #p2-tekst.
import { calm, fit, later, narrow, storePause, storedPause } from "./felles.js";
import { setUpFilm } from "./film.js";
import { readCard } from "./kortet.js";
import { report } from "./maaling.js";
import { choose } from "./navn.js";
import { oneAtATime } from "./vente.js";
import { fill } from "./ord.js";

const $ = (selector, within = document) => within.querySelector(selector);
const { tekst: T, adresser } = JSON.parse($("#p2-tekst").textContent);
const top = $("#gard");
const form = $("#p2-form");
const input = $("input[name=agent]", form);
const message = $("#p2-melding");
const missing = $("#p2-ingen");
const choice = $("#p2-valg");
const card = $("#p2-kort");
const other = $("#p2-annen");
const upright = matchMedia("(max-width: 899px) and (max-aspect-ratio: 1/1)");

const make = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
};

// ── The check ───────────────────────────────────────────────────────────────

const asking = oneAtATime((on) => {
  if (on) { form.setAttribute("aria-busy", "true"); message.textContent = T.loading; return; }
  form.removeAttribute("aria-busy");
  if (message.textContent === T.loading) message.textContent = "";
});
async function ask(url, mine) {
  const slow = setTimeout(() => mine.abort(), 12_000);
  try {
    const answer = await fetch(url, { signal: mine.signal, headers: { Accept: "application/json" } });
    return { ok: answer.ok, status: answer.status, json: answer.ok ? await answer.json() : null };
  } finally {
    clearTimeout(slow);
  }
}

/** Runs one question at a time: a newer one takes over, and the older one's answer is dropped. */
async function busy(work, failed) {
  const mine = asking.start();
  const current = () => asking.is(mine);
  try {
    await work(current, mine);
  } catch {
    if (current()) failed();
  } finally {
    asking.done(mine);
  }
}

const sellerPage = (name) => `${form.action}?${new URLSearchParams({ agent: name })}`;

const look = (name) => busy(async (current, mine) => {
  const { ok, json } = await ask(`${adresser.finn}?${new URLSearchParams({ name })}`, mine);
  if (!current()) return;
  if (!ok) throw new Error("find-match");
  clear();
  const { one, same, list } = choose(json.matches ?? [], name);
  wayOn(same ? null : name);
  if (one) await openCard(one, current, mine);
  else if (list.length) showChoice(list, name);
  else showMissing(name);
}, () => location.assign(sellerPage(name)));

/** Perhaps not the farm that was meant: then the way on to register stands on the card too. */
let writtenName = null;
function wayOn(name) {
  writtenName = name;
  other.hidden = name === null;
  if (name !== null) other.href = sellerPage(name);
}

async function openCard({ id, name }, current, mine) {
  const { ok, status, json } = await ask(adresser.sjekk.replace("{id}", encodeURIComponent(id)), mine);
  if (!current()) return;
  // 404: AI assistants get no card for this profile. Trying again would not help, so the page says what is so.
  if (!ok) { message.textContent = status === 404 && name ? fill(T.noCard, { navn: name }) : T.cardFailed; return; }
  showCard(json);
}
const openMatch = (match) => busy((current, mine) => openCard(match, current, mine), () => { message.textContent = T.cardFailed; });

function showChoice(list, written) {
  $("ol", choice).replaceChildren(...list.map((m) => {
    const li = make("li");
    const button = make("button");
    button.type = "button";
    const name = make("b", m.name);
    name.translate = false;
    button.append(name, make("span", m.city ?? ""));
    button.addEventListener("click", () => { wayOn(null); openMatch(m); });
    li.append(button);
    return li;
  }));
  $("a", choice).href = sellerPage(written);
  choice.hidden = false;
  $("h2", choice).focus({ preventScroll: true });
}

function showMissing(name) {
  message.textContent = fill(T.notFound, { navn: name });
  for (const a of missing.querySelectorAll("a")) {
    a.href = a.dataset.lag === undefined ? sellerPage(name) : `${a.pathname}?${new URLSearchParams({ navn: name })}`;
  }
  missing.hidden = false;
}

function lineOf({ kind, parts }) {
  const element = make({ title: "h3", heading: "h4", item: "li" }[kind] ?? "p", "", kind === "note" ? "p2-fot" : "");
  for (const { text, href, strong } of parts) {
    if (!href) { element.append(strong ? make("strong", text) : text); continue; }
    const a = make("a", text);
    a.href = href;
    a.target = "_blank";
    a.rel = "nofollow noopener";
    element.append(a);
  }
  return element;
}

function showCard(d) {
  $("#p2-leder").textContent = fill(T.cardLead, { navn: d.name });
  const body = $("#p2-svar");
  body.replaceChildren();
  let list = null;
  for (const line of readCard(d.card)) {
    const element = lineOf(line);
    if (line.kind !== "item") { list = null; body.append(element); continue; }
    if (!list) { list = make("ul"); body.append(list); }
    list.append(element);
  }
  body.scrollTop = 0;
  const count = (n) => Number(n).toLocaleString("nb-NO");
  const withPeriod = (label, n, period) => `${label}: ${count(n)}${period ? ` (${period})` : ""}`;
  const stats = $("#p2-tall");
  stats.hidden = !d.stats;
  if (d.stats) {
    stats.textContent = [
      withPeriod(T.views, d.stats.humanViews, d.stats.humanViewsPeriod),
      withPeriod(T.aiSearch, d.stats.aiDeliveries, d.stats.aiDeliveriesPeriod),
    ].join(" · ");
  }
  const lacks = d.missing.map((key) => T.missing[key]).filter(Boolean);
  const lack = $("#p2-mangler");
  lack.hidden = !lacks.length;
  lack.replaceChildren(make("strong", T.missingLead), ` ${lacks.join(", ")}`);
  for (const part of card.querySelectorAll("[data-eid]")) part.hidden = (part.dataset.eid === "1") !== Boolean(d.claimed);
  $("#p2-ta-over").href = `${form.action}?${new URLSearchParams({ agent: d.agentId, ref: "ai_sjekk" })}`;
  top.classList.add("p2-har-kort");
  card.hidden = false;
  scrollTo({ top: 0, behavior: "instant" });
  $("#p2-leder").focus({ preventScroll: true });
  history.replaceState({ ...history.state, gard: { id: d.agentId, navn: d.name, skrevet: writtenName } }, "");
  flyTo(d.agentId, d.name);
}

function clear() {
  message.textContent = "";
  choice.hidden = true;
  missing.hidden = true;
  card.hidden = true;
  top.classList.remove("p2-har-kort");
  history.replaceState({ ...history.state, gard: null }, "");
  farm = null;
  show("field");
}

if (adresser.sjekk) {
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (name.length < 2) { asking.stop(); clear(); input.focus(); return; }
    if (matchMedia("(pointer: coarse)").matches) input.blur(); // the keyboard goes away, the answer comes into view
    look(name);
  });
  $("#p2-igjen").addEventListener("click", () => { asking.stop(); clear(); input.value = ""; input.focus({ preventScroll: true }); });
}

// ── The picture: corn in the wind, and the map when a farm is shown ─────────

const stage = $("#p2-scene");
const film = $("#p2-film");
const cards = $("#p2-tre");
const [fieldCanvas, mapCanvas] = stage.querySelectorAll("canvas");
const pause = $("#p2-stans");
const label = $("#p2-navn");
let field = null;
let map = null;
let farm = null; // { id, name } shown on the card now
let showing = "field";
let stopped = false; // by the visitor

/** Only the picture on top moves; the other one sleeps, and draws nothing. */
function rest() {
  for (const [picture, name] of [[field, "field"], [map, "map"]]) {
    if (!picture) continue;
    picture.paused = stopped;
    picture.asleep = showing !== name;
  }
}
function show(which) {
  if (showing === which) return;
  showing = which;
  stage.classList.toggle("p2-paa-kartet", which === "map");
  rest();
}

/** How far down the field the page is: 0 at the top, 1 at the end of the cards. */
const step = () => {
  const long = film.offsetHeight - innerHeight;
  return long > 40 ? Math.min(1, Math.max(0, scrollY / long)) : 0;
};

/** The whole country by night, and near the farm: beside the card, or above it on a phone held upright. */
const country = () => [upright.matches
  ? { p: [-2.0, 7.2, 13.6], l: [-0.15, 0, 4.1], f: 41, o: [0, 0], s: "night" }
  : { p: [-3.4, 4.6, 11.4], l: [0.2, 0, 2.8], f: 34, o: [0, 0], s: "night" }];
const farmShot = ([x, , z]) => (upright.matches
  ? { p: [x - 0.62, 0.95, z + 1.35], l: [x, 0, z], f: 40, o: [0, 0.26] }
  : { p: [x - 0.74, 0.66, z + 1.1], l: [x, 0.05, z], f: 31, o: [-0.2, -0.02] });

let points = null;
let opening = null;
/**
 * The map's files are fetched when somebody is about to use the field, not before. Without the cornfield there is no
 * map either: the machine was too slow for it, or the visitor asked for calm, perhaps while the map was on its way.
 */
function openMap() {
  opening ??= (async () => {
    if (!(await started) || !field) return null;
    const [{ openScene }, answer] = await Promise.all([
      import("./scene.js"),
      fetch(adresser.punkter).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))),
    ]);
    if (!field) return null;
    points = new Map(answer.points.map((p) => [p.id, p]));
    mapCanvas.hidden = false;
    let gone = false;
    const scene = await openScene(mapCanvas, { points: answer.points, small: narrow.matches, shots: country, step: () => 0, onFrame: () => map && placeName(), onFail: () => { gone = true; withoutMap(); } });
    if (!scene || gone || !field) { scene?.stop(); withoutMap(); return null; }
    map = scene;
    rest();
    return map;
  })().catch((err) => { console.warn("[kart] the field stays:", err); withoutMap(); return null; });
  return opening;
}
function withoutMap() {
  map = null;
  mapCanvas.hidden = true;
  label.hidden = true;
  show("field");
}

async function flyTo(id, name) {
  farm = { id, name };
  await openMap();
  const scene = map; // null too when the map has given up since it was opened
  if (!scene || farm?.id !== id) return;
  const at = scene.positionOf(id);
  if (!at) return; // not on the map: the card stands on the field
  scene.select([id], { hit: 2.2, rest: 0.42 });
  scene.fly(() => farmShot(at));
  scene.ring(0, at, { radius: 0.42, power: 1.1 });
  label.replaceChildren(name.split(" — ")[0], ...(points.get(id).exact ? [] : [make("small", T.B16)]));
  label.hidden = false;
  farm.at = at;
  onScroll();
}

function placeName() {
  if (!farm?.at) { label.hidden = true; return; }
  const s = map.toScreen(farm.at);
  const half = label.offsetWidth / 2 + 8;
  label.style.transform = `translate(${Math.min(map.width - half, Math.max(half, s.x)).toFixed(1)}px,${s.y.toFixed(1)}px)`;
  label.classList.toggle("v3-paa", s.inFront && map.flown > 0.8);
}

/** Further down the page the corn is back behind the three cards. */
function onScroll() {
  show(map && farm?.at && cards.getBoundingClientRect().top > innerHeight * 0.45 ? "map" : "field");
}

function toStill(why) {
  field?.stop();
  map?.stop();
  field = null;
  withoutMap();
  stage.classList.remove("v3-3d");
  fieldCanvas.hidden = true;
  stage.dataset.bilde = why;
  pause.hidden = true;
}

function setStopped(value) {
  stopped = value;
  rest();
  $("span", pause).textContent = value ? T.K24 : T.K23;
  pause.classList.toggle("v3-stanset", value);
  storePause(value);
}

async function openTheField() {
  if (!adresser.tredje || !fit()) { stage.dataset.bilde = "still"; return false; }
  try {
    const { openField } = await import("./aker.js");
    fieldCanvas.hidden = false;
    field = await openField(fieldCanvas, { small: narrow.matches, upright: () => innerHeight > innerWidth, step, onFail: toStill });
    if (!field) { fieldCanvas.hidden = true; stage.dataset.bilde ||= "still"; return false; }
    stage.classList.add("v3-3d");
    stage.dataset.bilde = "3d";
    pause.hidden = false;
    pause.addEventListener("click", () => setStopped(!stopped));
    if (storedPause()) setStopped(true); else rest();
    addEventListener("scroll", onScroll, { passive: true });
    calm.addEventListener("change", () => { if (calm.matches && field) toStill("still"); });
    return true;
  } catch (err) {
    fieldCanvas.hidden = true;
    stage.dataset.bilde = "feil";
    console.warn("[kart] the still picture stays:", err);
    return false;
  }
}

let begin;
const started = new Promise((resolve) => { begin = resolve; });
setUpFilm();
later(() => begin(openTheField()));
report(adresser.maaling, "produsenter", () => stage.dataset.bilde);
if (adresser.sjekk) {
  input.addEventListener("focus", openMap, { once: true });
  // Back from the seller page: the card stands where it was.
  const before = history.state?.gard;
  if (before && performance.getEntriesByType("navigation")[0]?.type === "back_forward") { wayOn(before.skrevet ?? null); openMatch({ id: before.id, name: before.navn }); }
}
