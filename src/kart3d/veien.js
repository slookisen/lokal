// «Veien dit» on a producer's profile (routes/rfb-veien-felt.ts). Without this file the button is a plain link to Google
// Maps. This makes it a button that opens the panel under it. The browser is asked for the position only by the press on
// the button inside the panel, once. The position goes in the body of one request and is kept nowhere.
// A file of its own, so a page without the panel is the same to the last byte.
const data = JSON.parse(document.querySelector("#pf2-veien-data").textContent);
const T = data.tekst;
const link = document.querySelector("#pf2-veien-lenke");
const panel = document.querySelector("#pf2-veien");
const ask = panel.querySelector("[data-veien=spor]");
const yes = ask.querySelector("button");
const said = panel.querySelector("[role=status]");
const maps = panel.querySelector("a.pf2-knapp");
const credit = panel.querySelector("[data-veien=kilde]");
const close = panel.querySelector(".pf2-veien-lukk");

const fill = (text, words) => text.replace(/\{(\w+)\}/g, (_, word) => words[word]);
const kilometres = (km) => Math.max(km, 0.1).toLocaleString("nb-NO", { maximumFractionDigits: km < 10 ? 1 : 0 });
function duration(minutes) {
  const [t, m] = [Math.floor(minutes / 60), Math.max(minutes, 1) % 60];
  return [t && fill(T.timer, { t }), (m || !t) && fill(T.minutter, { m })].filter(Boolean).join(" ");
}

/** The words for an answer from the server; none for `ingen` and for anything unknown. */
function words(answer) {
  if (answer?.resultat === "rute") {
    return [fill(T.rute, { km: kilometres(answer.km), tid: duration(answer.minutter) }), answer.ferge && T.ferge].filter(Boolean).join("\n");
  }
  if (answer?.resultat === "omraade") return fill(answer.km ? T.omraade : T.omraadeNaer, answer);
  return null;
}

/** Once per visit and kind, and never for somebody who has asked not to be followed. */
const counted = new Set();
function count(kind) {
  if (counted.has(kind) || navigator.globalPrivacyControl || navigator.doNotTrack === "1") return;
  counted.add(kind);
  navigator.sendBeacon?.(data.tall, new Blob([JSON.stringify({ id: data.id, kind })], { type: "application/json" }));
}

const position = () => new Promise((resolve, reject) => {
  if (!navigator.geolocation) return reject(new Error("no geolocation"));
  navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 15_000, maximumAge: 60_000 });
});

/** About 100 m: finer than that never leaves the browser. */
const rounded = (n) => Math.round(n * 1000) / 1000;

async function route({ latitude, longitude }) {
  const res = await fetch(data.svar, {
    method: "POST", cache: "no-store", signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: data.id, lat: rounded(latitude), lng: rounded(longitude) }),
  });
  return res.ok ? res.json() : null;
}

let answer = null; // the one that is shown
/** Tells the map (profil.js) of the answer, so it draws the road while the panel is open; null when it is closed. */
const tellMap = (detail) => document.dispatchEvent(new CustomEvent("veien-dit", { detail }));

let state = "asks"; // → "busy" → "answered" or "failed"; a failed one may be tried again when the panel is opened anew

function show(text, answered) {
  const hadFocus = ask.contains(document.activeElement);
  state = answered ? "answered" : "failed";
  ask.hidden = true;
  credit.hidden = !answered;
  said.textContent = text;
  if (hadFocus) maps.focus();
  if (!panel.hidden) panel.scrollIntoView({ block: "nearest" });
}

yes.addEventListener("click", async () => {
  if (state !== "asks") return;
  state = "busy";
  yes.setAttribute("aria-disabled", "true");
  said.textContent = T.venter;
  let at;
  try { at = await position(); } catch { return show(T.uten, false); }
  const got = await route(at.coords).catch(() => null);
  const text = words(got);
  show(text ?? T.ikke, !!text);
  if (!text) return;
  answer = got;
  if (!panel.hidden) tellMap(answer);
});

const button = document.createElement("button");
button.type = "button";
button.className = link.className;
button.textContent = link.textContent;
button.setAttribute("aria-controls", panel.id);
button.setAttribute("aria-expanded", "false");
link.replaceWith(button);

function open(on) {
  if (on && state === "failed") {
    state = "asks";
    ask.hidden = false;
    yes.removeAttribute("aria-disabled");
    said.textContent = "";
  }
  panel.hidden = !on;
  button.setAttribute("aria-expanded", String(on));
  if (on) { panel.scrollIntoView({ block: "nearest" }); count("aapnet"); }
  tellMap(on ? answer : null);
}
button.addEventListener("click", () => open(panel.hidden));
close.addEventListener("click", () => { open(false); button.focus(); });
for (const part of [button, panel]) {
  part.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || panel.hidden) return;
    open(false);
    button.focus();
  });
}
maps.addEventListener("click", () => count("google_maps"));
