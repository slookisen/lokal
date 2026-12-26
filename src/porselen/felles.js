// What the pages' scripts share: whether this machine can show the live map, points on it, and a clinic's address.
import { place } from "./kamera.js";

export const $ = (q, from = document) => from.querySelector(q);
export const $$ = (q, from = document) => [...from.querySelectorAll(q)];
export const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
export const phone = () => matchMedia("(max-width:899px)").matches;

/** The live map is for machines that draw it themselves; others keep the still picture, which says the same. */
export function canLive() {
  if (navigator.connection?.saveData) return false;
  try {
    const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return !!gl;
  } catch { return false; }
}

/** [lat, lng, …] → { x, y } on the map. Clinics on the very same spot are laid in a small spiral, so each can be seen and pressed.
 * One that is off the map (Svalbard, or a coordinate in another country) is left out; `i` is its number in `list`. */
export function onMap(list) {
  const at = new Map();
  return list.flatMap(([lat, lng], i) => {
    const on = place(lat, lng);
    if (!on) return [];
    const [x, y] = on;
    const key = `${lat},${lng}`;
    const n = at.get(key) ?? 0;
    at.set(key, n + 1);
    const r = 0.0085 * Math.sqrt(n);
    return { x: x + Math.cos(n * 2.399963) * r, y: y + Math.sin(n * 2.399963) * r, i };
  });
}

/** The points the camera should take in: without the few that lie far from all the others. */
export function mostOf(points) {
  if (points.length < 8) return points.map((p) => [p.x, p.y]);
  const mid = (k) => points.map((p) => p[k]).sort((a, b) => a - b)[points.length >> 1];
  const [mx, my] = [mid("x"), mid("y")];
  const far = points.map((p) => Math.hypot(p.x - mx, p.y - my)).sort((a, b) => a - b)[Math.floor(points.length * 0.94)];
  return points.filter((p) => Math.hypot(p.x - mx, p.y - my) <= far).map((p) => [p.x, p.y]);
}

/** The same address as clinicProfileUrl() in routes/dental-seo.ts gives. `key` is an org.nr or an id. */
export function profilePath(name, key) {
  if (!/^\d{9}$/.test(key)) return `/klinikk/id/${encodeURIComponent(key)}`;
  const slug = name.toLowerCase().replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `/klinikk/${slug}--${key}`;
}

/** Kilometres between two places. */
export function km(aLat, aLng, bLat, bLng) {
  const rad = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * rad) / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLng - aLng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

/** Text into the page is always text: el("b", { class: "x" }, "words", child). */
export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? "" : v);
  e.append(...children.filter((c) => c !== null && c !== undefined && c !== ""));
  return e;
}

const PHONE = "M3.5 2A1.5 1.5 0 0 0 2 3.5v.5C2 9.3 6.7 14 12 14h.5A1.5 1.5 0 0 0 14 12.5v-1.38a1 1 0 0 0-.72-.96l-2.38-.67a1 1 0 0 0-1.08.42l-.66 1C8.07 10.32 5.68 7.93 5.09 6.84l1-.66A1 1 0 0 0 6.51 5.1L5.84 2.72A1 1 0 0 0 4.88 2H3.5Z";
/** «22 11 00 99» with a handset, or null without a number. `label` for other words, «Ring 22 11 00 99». */
export function callLink(phoneNumber, label = phoneNumber) {
  if (!phoneNumber) return null;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [k, v] of [["viewBox", "0 0 16 16"], ["width", "15"], ["height", "15"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", PHONE); path.setAttribute("fill", "currentColor");
  svg.append(path);
  return el("a", { class: "ring", href: `tel:${phoneNumber.replace(/[^+\d]/g, "")}` }, svg, label);
}

/** The menu on phones closes when a link in it is chosen, on Escape, and when something else is pressed. */
export function menu() {
  const m = $(".meny");
  if (!m) return;
  m.addEventListener("click", (e) => { if (e.target.closest("a")) m.open = false; });
  addEventListener("keydown", (e) => { if (e.key === "Escape" && m.open) { m.open = false; $("summary", m).focus(); } });
  addEventListener("pointerdown", (e) => { if (m.open && !m.contains(e.target)) m.open = false; });
}
