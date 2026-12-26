// What the «Bank på» pages share: the words and addresses the page hands over, the sound of a knock,
// the sign over the door, the menu and the film window.
const handed = JSON.parse(document.getElementById("bp-data").textContent);
/** What the page itself handed to its script: the words it is to say, and what it shows. */
export const side = handed.side;
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const BASE = new URL("../", import.meta.url).href;
export const fil = (name) => BASE + name;
/** The address of a clip, "" when it is not packed: then the still picture stands. */
export const klipp = (name) => (handed.klipp.includes(name) ? fil(`klipp/${name}.mp4`) : "");
export const fyll = (text, values) => text.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? values[name] : whole));

export const rolig = matchMedia("(prefers-reduced-motion:reduce)").matches;
export const spar = Boolean(navigator.connection?.saveData) || /2g/.test(navigator.connection?.effectiveType || "");
/** The upright version of a picture or clip is for windows narrower than 4:5. */
const upright = matchMedia("not all and (min-aspect-ratio:4/5)");
export const retning = () => (upright.matches ? "h" : "b");
/** When the phone is turned. The still pictures follow by themselves, the clips do not. */
export const snudd = (fn) => upright.addEventListener("change", fn);
/** When the page has loaded and the browser has time to spare. */
export const siden = (fn) => addEventListener("load", () => (window.requestIdleCallback || setTimeout)(fn, { timeout: 2500 }));
/**
 * A picture grows from one page to the next only between the front page and a profile. Chrome reports an
 * error when the next page does not take part, so the rule sleeps when another page is the next one, and
 * on a profile nobody came to through a door: a page the browser has kept is there before the rule can
 * be changed. (The browser does not say where a visitor came from: the site sends no referrer.)
 */
export const grow = $("#overgang");
if (grow) {
  const sove = (url) => { grow.media = url && /^\/(kategori\/gardssalg\/produsent\/[^/]+)?$/.test(new URL(url).pathname) ? "" : "not all"; };
  let throughDoor = null; // read before the profile's own script takes it away
  try { throughDoor = sessionStorage.getItem("bp-dor"); } catch { /* then the rule sleeps */ }
  const hvil = () => { grow.media = throughDoor ? "" : "not all"; };
  siden(hvil);
  addEventListener("pageshow", (e) => e.persisted && setTimeout(hvil, 600));
  window.navigation?.addEventListener("navigate", ({ destination }) => sove(destination.url));
  addEventListener("pagehide", () => { grow.media = ""; }); // for whoever comes back to this page
  for (const what of ["pageswap", "pagereveal"]) {
    addEventListener(what, ({ viewTransition: t }) => t && [t.ready, t.finished, t.updateCallbackDone].forEach((p) => p?.catch(() => { /* left before it was done */ })));
  }
}
export const glatt = () => (rolig ? "auto" : "smooth");

/* ---------- the knock: made here and now, with the tones of the films ---------- */
let context;
function lyd() {
  try {
    context ||= new (window.AudioContext || window.webkitAudioContext)();
    if (context.state === "suspended") context.resume();
  } catch {
    context = null;
  }
  return context;
}
const TONES = [[112, 1, 17], [186, .9, 20], [301, .6, 28], [437, .4, 36], [690, .24, 52], [1130, .12, 80]];
export function slag(at = 0, strength = 1, pitch = 1) {
  const c = lyd();
  if (!c) return;
  const t = c.currentTime + at + .02;
  const out = c.createGain();
  out.gain.value = .55 * strength;
  out.connect(c.destination);
  for (const [hz, amount, q] of TONES) {
    const o = c.createOscillator();
    const g = c.createGain();
    o.frequency.value = hz * pitch * (1 + (Math.random() - .5) * .012);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(amount * .5, t + .002);
    g.gain.exponentialRampToValueAtTime(.0006, t + 5.2 / q);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + .5);
  }
  const noise = c.createBuffer(1, 900, c.sampleRate);
  const d = noise.getChannelData(0);
  for (let i = 0; i < 900; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / 150);
  const s = c.createBufferSource();
  const f = c.createBiquadFilter();
  const g = c.createGain();
  s.buffer = noise;
  f.type = "bandpass";
  f.frequency.value = 1500;
  g.gain.value = .5;
  s.connect(f).connect(g).connect(out);
  s.start(t);
}
export function bank() {
  for (let i = 0; i < 3; i++) slag(i * .26, i === 1 ? .8 : 1);
  try { navigator.vibrate?.([28, 232, 24, 236, 30]); } catch { /* not allowed here */ }
}

/** The name on the beam over the door: a long one shrinks until it fits. */
export function skilt(sign, name) {
  if (!sign) return;
  const text = sign.firstElementChild;
  if (name !== undefined) {
    text.textContent = name;
    sign.hidden = !name;
  }
  if (sign.hidden) return;
  text.style.transform = "";
  const room = sign.clientWidth * .96;
  if (room && text.scrollWidth > room) text.style.transform = `scale(${room / text.scrollWidth})`;
}
/** Fits the signs now, when the letters have come, and when the window changes. */
export function skilter(...signs) {
  const all = () => signs.forEach((s) => skilt(s));
  all();
  document.fonts?.ready.then(all);
  addEventListener("resize", all);
}

/** Plays, and is there to be shown once a picture has been drawn: before that a slow phone shows black. */
export const vises = (video) => video.play().then(() => new Promise((there) => {
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => there());
  else there();
}));

/* ---------- moving pictures that start by themselves can be stopped ---------- */
let stopped = false;
const stoppers = [];
export const stoppet = () => stopped;
export function stopper(button, change) {
  stoppers.push(button);
  button.hidden = false;
  button.onclick = () => {
    stopped = !stopped;
    for (const b of stoppers) {
      const { andre } = b.dataset;
      b.dataset.andre = b.getAttribute("aria-label");
      b.setAttribute("aria-label", andre);
      b.classList.toggle("av", stopped);
    }
    change();
  };
}

/* ---------- the menu on a phone: closes with Escape, a press outside, or a choice ---------- */
const menu = $(".topp details");
if (menu) {
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !menu.open) return;
    menu.open = false;
    menu.firstElementChild.focus();
  });
  addEventListener("click", (e) => {
    if (menu.open && (!menu.contains(e.target) || e.target.closest("a"))) menu.open = false;
  });
}

/* ---------- the film window: the film is fetched when it is asked for ---------- */
const film = $("dialog.film");
if (film) {
  const video = $("video", film);
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-film]");
    if (!b) return;
    const file = fil(`film/${b.dataset.film}-${"bred" in b.dataset ? retning() : "h"}`);
    video.src = `${file}.mp4`;
    video.poster = `${file}.jpg`;
    $("span", film).textContent = b.dataset.tittel;
    film.setAttribute("aria-label", b.dataset.tittel);
    film.showModal();
    video.play().catch(() => {});
  });
  $("button", film).onclick = () => film.close();
  film.addEventListener("click", (e) => { if (e.target === film) film.close(); });
  film.addEventListener("close", () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
  });
}
