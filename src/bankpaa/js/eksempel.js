// The invented place: a request that is never sent, the e-mail the place gets, and the door that only a yes opens.
import { $, $$, bank, fyll, glatt, klipp, retning, rolig, side, siden, skilter, slag, snudd, spar, stopper, stoppet, vises } from "./felles.js";

document.documentElement.classList.add("js");
const O = side.ord;
skilter($("#skilt"), $("#skilt2"));

/* A long name: the letters shrink until the longest word fits on one line. */
const h1 = $("#navn");
function pass() {
  if (side.eget) return;
  h1.style.cssText = "";
  const s = getComputedStyle(h1);
  const size = parseFloat(s.fontSize);
  const c = document.createElement("canvas").getContext("2d");
  c.font = `800 ${size}px Bricolage`;
  c.letterSpacing = s.letterSpacing;
  const longest = Math.max(...h1.textContent.split(/\s+/).map((w) => c.measureText(w).width)) * 1.03;
  const room = h1.parentElement.clientWidth - 2 * parseFloat(getComputedStyle(h1.parentElement).paddingLeft);
  if (longest <= h1.clientWidth) return;
  const scale = Math.min(1, room / longest);
  h1.style.maxWidth = "none";
  h1.style.width = `${Math.max(longest * scale, Math.min(room, h1.clientWidth))}px`;
  h1.style.fontSize = `${size * scale}px`;
}
document.fonts.load("800 60px Bricolage").then(pass, pass);
addEventListener("resize", pass);

/* The room moves a little. Only where the place is invented. */
const moving = $(".lerret video");
if (moving && !rolig && !spar) {
  let near = true;
  const spill = () => {
    if (!moving.src || !near || stoppet()) return moving.pause();
    vises(moving).then(() => moving.classList.add("paa")).catch(() => {});
  };
  const rom = () => {
    const src = klipp(`rom-${side.type}-${retning()}`);
    $(".stopp").hidden = !src;
    moving.classList.remove("paa");
    if (src) moving.src = src;
    else moving.removeAttribute("src");
    spill();
  };
  siden(() => {
    stopper($(".stopp"), spill);
    rom();
    snudd(rom);
  });
  new IntersectionObserver((seen) => {
    near = seen[0].isIntersecting;
    spill();
  }).observe(moving);
}

/* ---------- the form ---------- */
const box = $("#bank");
const doorClip = $(".dor video", box);
if (!rolig && !spar) {
  new IntersectionObserver((seen, o) => {
    if (!seen[0].isIntersecting) return;
    const src = klipp(`port-${side.eget ? "annet" : side.type}`);
    if (src) {
      doorClip.preload = "auto";
      doorClip.src = src;
    }
    o.disconnect();
  }, { rootMargin: "400px" }).observe(box);
}
let people = 2;
let when = "";
const count = () => fyll(O.personer, { antall: people });
for (const b of $$(".teller button")) {
  b.onclick = () => {
    people = Math.min(12, Math.max(2, people + Number(b.dataset.d)));
    $("#ant").textContent = count();
  };
}
// Saturdays only, from the next one.
const day = new Date();
do day.setDate(day.getDate() + 1); while (day.getDay() !== 6);
const two = (n) => String(n).padStart(2, "0");
$("#dag").min = `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
$("#dag").step = 7;

/** The top of the box in view. */
function oppe() {
  const top = box.getBoundingClientRect().top;
  if (top < 0 || top > innerHeight * .4) scrollBy({ top: top - 14, behavior: glatt() });
}
function vis(view, focus) {
  box.dataset.t = view;
  box.classList.toggle("gaar", view === "ja");
  $(focus).focus({ preventScroll: true });
  oppe();
  if (view === "ja") setTimeout(oppe, 760); // the door has grown
}
$("#skjema").onsubmit = (e) => {
  e.preventDefault();
  let first = null;
  for (const id of ["dag", "tid", "hvem", "post"]) {
    const field = $(`#${id}`);
    const ok = field.value.trim() !== "" && (id === "tid" ? field.value >= "10:00" && field.value <= "16:00" : field.checkValidity());
    field.setAttribute("aria-invalid", String(!ok));
    $(`#f-${id}`).hidden = ok;
    if (!ok) first ??= field;
  }
  if (first) return first.focus();
  bank();
  const date = new Date(`${$("#dag").value}T12:00`).toLocaleDateString("nb-NO", { weekday: "long", day: "numeric", month: "long" });
  const slot = `${date[0].toUpperCase()}${date.slice(1)} kl. ${$("#tid").value.replace(":", ".")}`;
  const message = $("#mld").value.trim();
  when = `${slot}, ${count()}.`;
  $("#kvitt").textContent = when;
  $(".b-hvem").textContent = $("#hvem").value.trim();
  $(".b-post").textContent = $("#post").value.trim();
  $(".b-dag").textContent = slot;
  $(".b-ant").textContent = count();
  $(".brev .mld").hidden = !message;
  $(".brev .mld").textContent = `«${message}»`;
  setTimeout(() => vis("sendt", "#takk"), rolig ? 0 : 850);
};
$("#se-brev").onclick = () => vis("brev", ".brev h2");
for (const b of $$(".brev .valg button")) {
  b.onclick = () => {
    const yes = b.dataset.s === "ja";
    const [title, text] = O[b.dataset.s];
    $("#utfall h2").textContent = title;
    $("#utfall p").textContent = fyll(text, { naar: when });
    $("#ny").textContent = yes ? O.seSkjemaet : O.annenDag;
    const own = $("#ja-eier");
    if (own) own.hidden = !yes;
    slag(0, .7, yes ? 1.1 : .6);
    vis(yes ? "ja" : "nei", "#utfall");
    if (!yes || !doorClip.src || doorClip.readyState < 2) return;
    box.classList.add("film");
    doorClip.currentTime = 0;
    doorClip.play().catch(() => box.classList.remove("film"));
  };
}
$("#ny").onclick = () => {
  box.classList.remove("film");
  vis("skjema", "#dag");
};
