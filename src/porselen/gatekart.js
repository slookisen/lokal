// The street map, over the whole page: Kartverket's pictures in the porcelain map's mint, the clinics as gold on their
// addresses. Fetched, with Leaflet, only when somebody opens it (apne.js). What is drawn at each step inwards is worked
// out in gatekart-bobler.js.
import { CRS, Icon, Map as Chart, Marker, TileLayer } from "leaflet/dist/leaflet-src.esm.js";
import { bubblesOf, CLOSE, DEEPEST, fromEarth, namesOf, reachOf, spotsOf, toEarth, viewOf } from "./gatekart-bobler.js";
import { callLink, calm, el, profilePath } from "./felles.js";
import CSS from "./gatekart.css";

const TILES = "https://cache.kartverket.no/v1/wmts/1.0.0/topograatone/default/webmercator/{z}/{y}/{x}.png";
/** The pictures are 256 pixels. On a sharp screen they are drawn a quarter smaller: crisp, and the street names still readable. */
const TILE = devicePixelRatio > 1.4 ? 192 : 256;
/** All of Norway with Svalbard, and some sea. */
const EDGE = [[55, -4], [81.5, 40]];
const NORWAY = [[57.95, 4.6], [71.2, 31.1]];
/** From here on, a clinic alone at its address has its name beside it. */
const NAMES = 256 * 2 ** 15.6;

const crs = { ...CRS.EPSG3857, scale: (zoom) => TILE * 2 ** zoom, zoom: (scale) => Math.log2(scale / TILE) };
const zoomFor = (world) => Math.log2(world / TILE);

/** A bubble is a button, so the keyboard and those who listen get it as one. */
const Bubble = Icon.extend({ createIcon() { return this.options.button; }, createShadow: () => null });

const icon = (d) => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [k, v] of [["viewBox", "0 0 18 18"], ["width", "18"], ["height", "18"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "2"], ["stroke-linecap", "round"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
};

/**
 * Opens it. `load()` gives { rows, count, all } (rows of GET /api/kart/tannlege); `where` is { at, perKm } or { points }
 * from the porcelain map, { view } from the history, or nothing for all of them; `alone` for a clinic's own page. `box`
 * is where on the page it opens from. `moved(view)` is told where one is; `done()` that the visitor wants out.
 * When it cannot open it throws, and leaves nothing behind.
 */
export function showMap(given) {
  const undo = [];
  try { return open(given, undo); } catch (err) { for (const step of undo) step(); throw err; }
}

function open({ words, title, alone, load, where, box, moved, done }, undo) {
  if (!document.getElementById("gk-stil")) document.head.append(el("style", { id: "gk-stil" }, CSS));
  const say = (template, ...values) => values.reduce((t, v) => t.replace("%", v), template);
  const number = (n) => n.toLocaleString("nb");

  // ─── The parts ───
  const button = (attrs, ...children) => el("button", { type: "button", ...attrs }, ...children);
  const count = el("p", { role: "status" });
  const out = button({ class: "gk-lukk" }, words.lukk);
  const head = el("div", { class: "gk-flate gk-topp" }, el("div", {}, el("h2", { id: "gk-t", tabindex: "-1" }, title), count), out);
  const more = button({ "aria-label": words.inn }, icon("M9 3v12M3 9h12"));
  const less = button({ "aria-label": words.ut }, icon("M3 9h12"));
  const steps = el("div", { class: "gk-flate gk-steg" }, more, less);
  const message = el("p", { class: "gk-flate gk-beskjed", role: "status", hidden: true });
  const card = el("section", { class: "gk-flate gk-kort", hidden: true, "aria-labelledby": "gk-k" });
  const chart = el("div", { class: "gk-kart", role: "group", "aria-label": words.tittel });
  const legend = el("ul", { class: "gk-flate gk-fork", hidden: true }, el("li", {}, el("i", { class: "gull" }), words.eksakt), el("li", {}, el("i", { class: "ring" }), words.omtrentlig));
  const source = el("a", { class: "gk-kilde", href: "https://www.kartverket.no/api-og-data/vilkar-for-bruk", target: "_blank", rel: "noopener" }, "© Kartverket");
  const dialog = el("dialog", { class: "gk", "aria-labelledby": "gk-t" }, head, steps, message, card, chart, legend, source);
  document.body.append(dialog);
  undo.push(() => dialog.remove());
  dialog.showModal();
  const measure = () => dialog.style.setProperty("--gk-topp", `${head.offsetHeight}px`);
  measure();
  if (box && !calm()) {
    const from = [box.top, innerWidth - box.right, innerHeight - box.bottom, box.left].map((x) => `${Math.max(0, x).toFixed(0)}px`).join(" ");
    dialog.animate([{ clipPath: `inset(${from} round 26px)` }, { clipPath: "inset(0px 0px 0px 0px round 0px)" }], { duration: 480, easing: "cubic-bezier(.3,.75,.2,1)" });
  }

  // ─── The map ───
  const map = new Chart(chart, {
    crs, zoomControl: false, attributionControl: false, minZoom: zoomFor(256 * 2 ** 3.6), maxZoom: zoomFor(DEEPEST), maxBounds: EDGE, maxBoundsViscosity: 0.7,
    // Any step between, where the screen is sharp enough for it; else the pictures' own.
    zoomSnap: TILE < 256 ? 0 : 1, zoomAnimation: !calm(), fadeAnimation: !calm(), markerZoomAnimation: !calm(), inertia: !calm(), wheelPxPerZoomLevel: 90,
  });
  undo.unshift(() => map.remove());
  const tiles = new TileLayer(TILES, { tileSize: TILE, maxNativeZoom: 18, maxZoom: 19, minZoom: 0, keepBuffer: 3 });
  let came = 0, failed = 0;
  // A hair wider than their room, or the seams between them shine through at the steps between.
  tiles.on("tileloadstart", ({ tile }) => { tile.style.width = tile.style.height = `${TILE + 0.7}px`; });
  tiles.on("tileload", () => { if (!came++) tell({ noStreets: false }); });
  tiles.on("tileerror", () => { if (!came && ++failed === 4) tell({ noStreets: true }); });
  // One message at a time, the weightiest: without clinics it is no use to say that they stand where they should.
  const state = {};
  function tell(news) {
    Object.assign(state, news);
    const text = state.noClinics ? words.feilKlinikker : state.waiting ? words.henter : state.noStreets ? words.feilKart : "";
    if (message.textContent !== text) message.textContent = text;
    message.hidden = !text;
  }
  const world = () => TILE * 2 ** map.getZoom();

  let rows = [];
  let spots = [];
  let chosen = ""; // the key of the clinic in the card
  let shown = new Map(); // bubble's name → { bubble, marker, button }
  let drawn = { world: 0, bubbles: [] };
  let closed = false;

  // Room for the bubbles beside what lies over the map.
  const wide = () => innerWidth >= 760;
  const room = () => {
    const beside = wide() && !card.hidden ? card.offsetWidth + 20 : 0;
    const under = !wide() && !card.hidden ? card.offsetHeight + 34 : legend.hidden ? 0 : 20;
    return { paddingTopLeft: [beside + 34, (wide() ? 20 : head.offsetHeight + 12) + 34], paddingBottomRight: [wide() ? 90 : 64, under + 34] };
  };

  const pen = document.createElement("canvas").getContext("2d");
  const nameWidth = (b) => { pen.font = `580 14.1px ${getComputedStyle(dialog).fontFamily}`; return pen.measureText(rows[b.first][3]).width + 18; };

  function draw() {
    if (closed || !spots.length) return;
    const w = world();
    if (w !== drawn.world) drawn = { world: w, bubbles: bubblesOf(spots, w) };
    const view = map.getPixelBounds();
    const pad = 80;
    const inside = drawn.bubbles.filter((b) => b.x > view.min.x - pad && b.x < view.max.x + pad && b.y > view.min.y - pad && b.y < view.max.y + pad);
    const names = w >= NAMES ? namesOf(inside, nameWidth, view.min.x + 4, view.max.x - 4) : new Map();
    const reach = reachOf(inside);
    const before = shown;
    // Where each spot's bubble was, for the new ones to come from.
    const old = new Map();
    for (const { bubble, at } of before.values()) for (const s of bubble.spots) old.set(s, at);
    const focused = document.activeElement?.closest?.(".gk-b") ? [...before.values()].find((s) => s.button === document.activeElement) : null;
    shown = new Map();
    for (const b of inside) {
      const id = `${b.approx ? "r" : "g"}${b.first}/${b.n}/${b.spots.length}`;
      const at = fromEarth({ x: b.x / w, y: b.y / w });
      const was = before.get(id);
      if (was) { before.delete(id); was.marker.setLatLng(at); was.bubble = b; was.at = at; shown.set(id, was); paint(was, names.get(b), reach.get(b)); continue; }
      const it = make(b, at);
      const from = old.get(b.spots[0]);
      if (from && !calm()) {
        const a = map.latLngToLayerPoint(from), c = map.latLngToLayerPoint(at);
        if (Math.hypot(a.x - c.x, a.y - c.y) < 420) { it.button.style.setProperty("--dx", `${(a.x - c.x).toFixed(0)}px`); it.button.style.setProperty("--dy", `${(a.y - c.y).toFixed(0)}px`); }
      }
      shown.set(id, it);
      paint(it, names.get(b), reach.get(b));
      it.marker.addTo(map);
    }
    for (const gone of before.values()) gone.marker.remove();
    if (focused && !focused.button.isConnected) [...shown.values()].find((s) => s.bubble.spots.includes(focused.bubble.spots[0]))?.button.focus({ preventScroll: true });
    // Far out a gold bubble may hold both kinds, so the two are only told apart from where the streets are.
    legend.hidden = w < CLOSE || !inside.some((b) => b.approx && b.x > view.min.x && b.x < view.max.x && b.y > view.min.y && b.y < view.max.y) || (!wide() && !card.hidden);
    more.setAttribute("aria-disabled", String(map.getZoom() >= map.getMaxZoom() - 0.01));
    less.setAttribute("aria-disabled", String(map.getZoom() <= map.getMinZoom() + 0.01));
  }

  function make(b, at) {
    const face = el("span", { style: `width:${b.size}px;height:${b.size}px` }, b.n > 1 ? number(b.n) : "");
    const btn = button({ class: `leaflet-marker-icon gk-b ny ${b.approx ? "gk-ring" : "gk-gull"}`, style: `--r:${b.size / 2}px` }, face);
    const it = { bubble: b, at, button: btn, marker: new Marker(at, { icon: new Bubble({ button: btn }), keyboard: true, autoPanOnFocus: false }) };
    it.marker.on("click", () => press(it.bubble));
    btn.addEventListener("focus", () => { if (btn.matches(":focus-visible")) map.panInside(it.at, room()); });
    return it;
  }

  function paint(it, side, reach) {
    const { bubble: b, button: btn } = it;
    if (it.reach !== reach) { it.reach = reach; btn.style.width = btn.style.height = `${reach}px`; btn.style.margin = `${-reach / 2}px 0 0 ${-reach / 2}px`; }
    const label = b.n > 1 ? say(words.flere, number(b.n)) : rows[b.first][3];
    btn.setAttribute("aria-label", b.approx ? `${label}. ${words.omtrentlig}` : label);
    btn.classList.toggle("valgt", !!chosen && b.spots.some((s) => s.rows.some((i) => keyOf(i) === chosen)));
    const name = btn.querySelector("em");
    if (!side) { name?.remove(); return; }
    if (name) name.className = side; else btn.append(el("em", { class: side }, rows[b.first][3]));
  }
  const keyOf = (i) => rows[i][4] || "her";

  // ─── A press ───
  function press(b) {
    const w = world();
    const members = b.spots.flatMap((s) => s.rows);
    if (b.n === 1) { choose(members); return; }
    // As far in as it takes to part them, when that can be done.
    const parts = bubblesOf(b.spots, DEEPEST).length > 1;
    if (!parts && (w >= CLOSE || !b.approx)) { choose(members); return; }
    if (w >= DEEPEST * 0.99) { choose(members); return; }
    shut(false);
    go(b.spots, { least: Math.min(DEEPEST, w * 2.2) });
  }

  /** Goes to where all of `some` are in view, at least `least` and at most `most` wide. */
  function go(some, { least = 0, most = DEEPEST, animate = true } = {}) {
    const view = some.length > 7 ? viewOf(some) : [fromEarth({ x: Math.min(...some.map((s) => s.x)), y: Math.max(...some.map((s) => s.y)) }), fromEarth({ x: Math.max(...some.map((s) => s.x)), y: Math.min(...some.map((s) => s.y)) })];
    const { paddingTopLeft: a, paddingBottomRight: c } = room();
    let zoom = map.getBoundsZoom(view, false, [a[0] + c[0], a[1] + c[1]]);
    zoom = Math.min(zoomFor(most), map.getMaxZoom(), Math.max(zoom, zoomFor(Math.max(least, 1))));
    if (map.options.zoomSnap) zoom = Math.floor(zoom + 0.001);
    if (animate && !calm() && Math.abs(zoom - map.getZoom()) <= 4) map.setView(middle(view, zoom, a, c), zoom, { animate: true });
    else map.setView(middle(view, zoom, a, c), zoom, { animate: false });
  }
  /** The middle of the map that puts `view` in the middle of the free room. */
  function middle(view, zoom, [left, top], [right, bottom]) {
    const [p, q] = view.map((ll) => map.project(ll, zoom));
    return map.unproject([(p.x + q.x) / 2 + (right - left) / 2, (p.y + q.y) / 2 + (bottom - top) / 2], zoom);
  }

  // ─── The card ───
  function choose(members, { focus = true, pan = true } = {}) {
    const one = members.length === 1 ? rows[members[0]] : null;
    chosen = keyOf(members[0]);
    const heading = el("h3", { id: "gk-k", tabindex: "-1" }, one ? one[3] : say(words.her, number(members.length)));
    const about = rows[members[0]][2] ? el("p", { class: "cirka" }, words.omtrent) : null;
    const away = button({ class: "gk-bort", "aria-label": words.lukkKort }, icon("m4 4 10 10M14 4 4 14"));
    away.addEventListener("click", () => shut(true));
    const badges = (r) => (r[7]?.length ? el("div", { class: "merker" }, ...r[7].map((b) => { const [cls, label] = b.split("|"); return el("span", { class: `badge ${cls}` }, label); })) : null);
    let body;
    if (one) {
      const call = callLink(one[6], one[6] && say(words.ring, one[6]));
      if (call) call.className = "knapp";
      const page = alone ? null : el("a", { class: call ? "knapp lys" : "knapp", href: profilePath(one[3], one[4]) }, words.se);
      body = [one[5] ? el("p", { class: "sted" }, one[5]) : null, badges(one), about, call || page ? el("div", { class: "gk-gjor" }, call, page) : null];
    } else {
      const list = [...members].sort((i, j) => rows[i][3].localeCompare(rows[j][3], "nb"));
      body = [about, el("ul", {}, ...list.map((i) => el("li", {}, el("a", { class: "navn", href: profilePath(rows[i][3], rows[i][4]) }, rows[i][3]), el("span", { class: "sted" }, rows[i][5]), callLink(rows[i][6]))))];
    }
    card.replaceChildren(away, el("div", { class: "gk-kort-in" }, heading, ...body.filter(Boolean)));
    card.hidden = false;
    if (focus) heading.focus({ preventScroll: true });
    draw();
    if (pan) map.panInside(rows[members[0]].slice(0, 2), { ...room(), animate: !calm() });
    remember();
  }

  function shut(back) {
    if (card.hidden) return;
    const was = [...shown.values()].find((s) => s.button.classList.contains("valgt"));
    card.hidden = true;
    chosen = "";
    draw();
    remember();
    if (back) (was?.button.isConnected ? was.button : chart).focus({ preventScroll: true });
  }

  const remember = () => { if (!closed && spots.length) { const c = map.getCenter(); moved([Number(c.lat.toFixed(5)), Number(c.lng.toFixed(5)), Math.round(world()), chosen]); } };

  // ─── What the visitor does ───
  out.addEventListener("click", () => done());
  // Escape closes the card first, then the map.
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); if (!card.hidden && !alone) shut(true); else done(); });
  dialog.addEventListener("close", () => { if (!closed) done(); });
  more.addEventListener("click", () => map.zoomIn(1));
  less.addEventListener("click", () => map.zoomOut(1));
  // The page behind lies still.
  dialog.addEventListener("wheel", (e) => { const list = e.target.closest?.(".gk-kort-in"); if (!list || list.scrollHeight <= list.clientHeight) e.preventDefault(); }, { passive: false });
  map.on("click", () => { if (!alone) shut(false); });
  map.on("moveend zoomend", () => { draw(); remember(); });
  const onSize = () => { measure(); map.invalidateSize({ pan: false }); };
  addEventListener("resize", onSize);
  undo.push(() => removeEventListener("resize", onSize));

  // ─── The first view ───
  const start = where?.view;
  if (start) map.setView([start[0], start[1]], Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), zoomFor(start[2]))), { animate: false });
  else if (where?.at) {
    const [lat] = where.at;
    // Some five times nearer than the porcelain map showed it.
    const w = Math.min(256 * 2 ** 14, Math.max(256 * 2 ** 7.5, 5 * where.perKm * 40075 * Math.cos((lat * Math.PI) / 180)));
    map.setView(where.at, map.options.zoomSnap ? Math.round(zoomFor(w)) : zoomFor(w), { animate: false });
  } else if (where?.points) go(where.points.map(([lat, lng]) => toEarth(lat, lng)), { most: 256 * 2 ** 15.4, animate: false });
  else map.fitBounds(NORWAY, { animate: false });
  tiles.addTo(map);
  document.getElementById("gk-t").focus({ preventScroll: true });

  const slow = setTimeout(() => tell({ waiting: true }), 500);
  load().then(({ rows: found, count: n, all }) => {
    clearTimeout(slow);
    if (closed) return;
    tell({ waiting: false });
    rows = found;
    spots = spotsOf(rows);
    if (!alone) count.textContent = rows.length < n ? say(words.kart, number(rows.length), number(n)) : n === 1 ? words.en : say(words.flere, number(n));
    measure();
    if (alone) {
      choose([0], { focus: false, pan: false });
      if (!start) go(spots, { most: 256 * 2 ** (rows[0][2] ? 13.9 : 16.4), animate: false });
    } else if (!where && spots.length && !all) go(spots, { most: 256 * 2 ** 16, animate: false });
    else if (where?.at) nearest(where.at, all);
    draw();
    const i = start?.[3] ? rows.findIndex((r) => r[4] === start[3]) : -1;
    if (i >= 0) { const b = drawn.bubbles.find((x) => x.spots.some((s) => s.rows.includes(i))); choose(b && (b.spots.length === 1 || world() >= DEEPEST * 0.99) ? b.spots.flatMap((s) => s.rows) : [i], { focus: false, pan: false }); }
    remember();
  }).catch((err) => { clearTimeout(slow); console.warn("gatekart:", err); if (!closed) tell({ noClinics: true }); });

  /** A press far from any clinic: out until the nearest is in view, clear of what lies over the map. On a page that shows some of them: to those. */
  function nearest(at, all) {
    if (!spots.length) return;
    const p = toEarth(...at);
    const s = spots.reduce((a, b) => (Math.hypot(a.x - p.x, a.y - p.y) <= Math.hypot(b.x - p.x, b.y - p.y) ? a : b));
    const { paddingTopLeft: [left, top], paddingBottomRight: [right, bottom] } = room();
    const on = map.latLngToContainerPoint(fromEarth(s)), size = map.getSize();
    if (on.x < left || on.y < top || on.x > size.x - right || on.y > size.y - bottom) go(all ? [{ ...p }, s] : spots, { most: 256 * 2 ** 16, animate: false });
  }

  return {
    close() {
      closed = true;
      clearTimeout(slow);
      removeEventListener("resize", onSize);
      let over = false;
      const end = () => { if (over) return; over = true; dialog.close(); map.remove(); dialog.remove(); };
      if (box && !calm() && dialog.animate) {
        dialog.style.pointerEvents = "none";
        const a = dialog.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 170, easing: "ease-out", fill: "forwards" });
        a.onfinish = a.oncancel = end;
        setTimeout(end, 300); // a browser that is busy, or a page out of sight, may not say when it is over
      } else end();
    },
  };
}
