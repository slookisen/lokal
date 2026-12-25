// The page for those who make drinks: somebody knocks, the reader opens; the name over the door; the switch.
import { $, $$, bank, fil, fyll, glatt, klipp, retning, rolig, side, siden, skilt, skilter, slag, snudd, spar } from "./felles.js";

document.documentElement.classList.add("js");
const O = side.ord;

/* ---------- the door: who is knocking, and only a yes opens ---------- */
const hall = $("#hall");
const opening = $("video", hall);
const heroImg = $(".lerret img", hall);
const heroAlt = heroImg.alt;
const rist = () => {
  hall.classList.remove("dunk");
  void hall.offsetWidth;
  hall.classList.add("dunk");
};
setTimeout(rist, 1100);
/** The clip that fits the window, when it is not there already. */
function hentApning() {
  const src = spar || rolig ? "" : klipp(`innenfra-${retning()}`);
  if (opening.src === src) return;
  if (!src) return opening.removeAttribute("src");
  opening.preload = "auto";
  opening.src = src;
}
siden(hentApning);
snudd(() => {
  opening.classList.remove("paa"); // the still picture under it fits the window
  if (!hall.classList.contains("aapen")) hentApning();
});
/** The still picture: the closed door from inside, or the door open. */
function stille(open) {
  const name = open ? "ute" : "inne";
  const [tall, wide] = $$("source", hall);
  tall.srcset = fil(`bilder/${name}-h.avif`);
  wide.srcset = fil(`bilder/${name}-b.avif`);
  heroImg.src = fil(`bilder/${name}-b.jpg`);
  heroImg.alt = open ? O.altUte : heroAlt;
}
const til = (view, focus) => {
  hall.dataset.t = view;
  $(focus, hall).focus({ preventScroll: true });
};
function apne() {
  hall.classList.add("aapen");
  const outside = () => { if (hall.classList.contains("aapen")) stille(true); };
  const still = () => {
    opening.classList.remove("paa");
    outside();
  };
  hentApning();
  if (!opening.src) return still();
  opening.currentTime = 1;
  opening.classList.add("paa");
  opening.play().then(() => setTimeout(outside, 400)).catch(still); // the picture, under the clip
}
$("#hvem").onclick = () => {
  hentApning();
  bank();
  rist();
  setTimeout(() => til("b", ".brev h2"), rolig ? 0 : 700);
};
for (const b of $$(".valg button", hall)) {
  b.onclick = () => {
    const answer = b.dataset.s;
    [$("#utfall").textContent, $("#utfall-t").textContent] = O[answer];
    slag(0, .7, answer === "ja" ? 1.1 : .6);
    til("c", "#utfall");
    if (answer === "ja") apne();
  };
}
$("#igjen").onclick = () => {
  slag(0, .7, .6);
  hall.classList.remove("aapen");
  opening.classList.remove("paa");
  stille(false);
  til("b", ".brev h2");
};

/* ---------- the name over the door ---------- */
const input = $("#bedrift");
const answer = $("#treff");
const beam = $("#skilt");
const beam2 = $("#skilt2");
const before = [...answer.childNodes];
let names = null; // [name, slug, place, words] for every producer on the site
async function hentNavn() {
  if (names) return names;
  const r = await fetch("/for-produsenter/navn.json");
  if (!r.ok) throw new Error(String(r.status));
  names = await r.json();
  $("#bedrifter").replaceChildren(...names.map(([name]) => Object.assign(document.createElement("option"), { value: name })));
  return names;
}
skilter(beam, beam2);
/** `found`: a name from the catalogue. Otherwise the letters as they are typed. */
function skriv(name, found) {
  skilt(beam, name || side.navnetDitt);
  $("#talenavn").textContent = found ? name : side.bedriftenDin;
  $("#navn").classList.toggle("funnet", found);
}
const link = (href, text, cls = "") => Object.assign(document.createElement("a"), { href, textContent: text, className: cls });
const line = (...parts) => {
  const p = document.createElement("p");
  p.append(...parts);
  answer.append(p);
  return p;
};
input.onfocus = () => { hentNavn().catch(() => {}); };
input.oninput = () => {
  skriv(input.value.trim(), false);
  if (!answer.dataset.fylt) return;
  delete answer.dataset.fylt;
  answer.replaceChildren(...before);
  $("#tilside").href = side.eksempel;
  port("ol", "");
};
const flat = (s) => s.toLowerCase().replace(/\./g, "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ø/g, "o").replace(/æ/g, "ae");
const bare = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\b(as|ans|da|enk)\b/g, "").replace(/[^a-z0-9æø]/g, "");
/** The sign, the field and the answer in view at the same time. */
function frem() {
  const section = $("#navn");
  const a = answer.getBoundingClientRect();
  if (a.bottom - section.getBoundingClientRect().top <= innerHeight + 4) section.scrollIntoView({ block: "start", behavior: glatt() });
  else if (a.bottom > innerHeight - 20 || a.top < 60) scrollBy({ top: a.bottom - innerHeight + 20, behavior: glatt() });
}
function vent() {
  answer.replaceChildren();
  answer.dataset.fylt = "1";
}
function fant([name, slug, place]) {
  vent();
  port("annet", name);
  input.value = name;
  skriv(name, true);
  const at = encodeURIComponent(slug);
  const example = `${side.eksempel}?sted=${at}`;
  line(place ? fyll(O.fantSted, { navn: name, sted: place }) : fyll(O.fant, { navn: name }));
  line(link(`/kategori/gardssalg/eier/${at}`, O.taOver, "knapp"), link(example, O.seEgetEksempel, "knapp stille")).className = "to";
  line(link(`/kategori/gardssalg/produsent/${at}`, O.seProfilen));
  $("#tilside").href = example;
}
function velgMellom(hits) {
  vent();
  skriv("", false);
  line(hits.length === 1 ? O.erDetteDeg : O.erDuEnAv);
  const ul = document.createElement("ul");
  for (const hit of hits.slice(0, 6)) {
    const li = document.createElement("li");
    const b = Object.assign(document.createElement("button"), { type: "button", textContent: [hit[0], hit[2]].filter(Boolean).join(", ") });
    b.onclick = () => {
      fant(hit);
      $("a", answer).focus({ preventScroll: true });
      frem();
    };
    li.append(b);
    ul.append(li);
  }
  answer.append(ul);
  if (hits.length > 6) line(fyll(O.tilTil, { antall: hits.length - 6 }));
}
function ingen() {
  vent();
  const [a, b] = O.ellerSkriv.split("{epost}");
  line(O.fantIkke);
  line(link("/for-tilbydere/finn", O.sokAlle), a, link(`mailto:${side.epost}`, side.epost), b);
}
$("#navneskjema").onsubmit = async (e) => {
  const typed = input.value.trim();
  const name = bare(typed);
  e.preventDefault();
  if (!name) return input.focus();
  let all;
  try { all = await hentNavn(); } catch { return e.target.submit(); } // the search page has the answer too
  const same = all.filter((x) => bare(x[0]) === name);
  const words = flat(typed).split(/[\s,]+/).filter((w) => w && !/^(i|pa|ved|og)$/.test(w));
  const starts = all.filter((x) => ` ${x[0].toLowerCase()}`.includes(` ${typed.toLowerCase()}`));
  const places = all.filter((x) => words.every((w) => ` ${flat(`${x[0]} ${x[2]} ${x[3]}`)} `.includes(w.length < 4 ? ` ${w}` : w)));
  const anywhere = starts.length || places.length ? [] : all.filter((x) => bare(x[0]).includes(name));
  const hits = [...new Set([...starts, ...places, ...anywhere])];
  bank();
  $("#tilside").href = side.eksempel;
  if (same.length === 1) fant(same[0]);
  else if (hits.length === 1 && name.length > 3) fant(hits[0]);
  else if (hits.length) velgMellom(hits);
  else ingen();
  answer.focus({ preventScroll: true });
  frem();
};

/* ---------- the switch. With a real name on the sign the door opens to an empty yard, never to equipment we have not seen ---------- */
const by = $("#bryter");
const doorClip = $(".dor video", by);
let behind = "ol";
let near = false;
function hentDor() {
  const src = near && !spar && !rolig ? klipp(`port-${behind}`) : "";
  if (!src) return doorClip.removeAttribute("src");
  doorClip.preload = "auto";
  doorClip.src = src;
}
function port(what, name) {
  skilt(beam2, name);
  if (what === behind) return;
  behind = what;
  by.classList.remove("film"); // the picture of the open door stands there; the new clip begins with a closed one
  // Made anew, with nothing from the old one: a browser goes on painting the old picture, also in a copy of it,
  // until the next one is there, and the tanks may not stand under a real name. Until then the door is closed.
  const open = document.createElement("picture");
  const img = Object.assign(document.createElement("img"), { alt: "" });
  open.append(Object.assign(document.createElement("source"), { type: "image/avif", srcset: fil(`bilder/port-${what}.avif`) }), img);
  img.src = fil(`bilder/port-${what}.jpg`);
  $(".dor picture + picture", by).replaceWith(open);
  hentDor();
}
new IntersectionObserver((seen, o) => {
  if (!seen[0].isIntersecting) return;
  near = true;
  hentDor();
  o.disconnect();
}, { rootMargin: "700px" }).observe(by);
$("#vipp").onclick = (e) => {
  const b = e.currentTarget;
  const on = by.classList.toggle("paa");
  by.classList.toggle("gaar", on);
  b.setAttribute("aria-checked", String(on));
  $("small", b).textContent = on ? O.pa : side.av;
  $("#sier").textContent = on ? O.sierPa : side.sierAv;
  slag(0, .45, 2.4);
  by.classList.remove("film");
  if (!on || !doorClip.src || doorClip.readyState < 2) return;
  by.classList.add("film");
  doorClip.currentTime = 0;
  doorClip.play().catch(() => by.classList.remove("film"));
};

/* ---------- the examples scroll in their telephones while the page scrolls ---------- */
const phones = $$(".tlf");
if (!rolig) {
  let frame = 0;
  const rull = () => {
    frame = 0;
    for (const t of phones) {
      const box = t.getBoundingClientRect();
      if (box.bottom < 0 || box.top > innerHeight) continue;
      const img = $("img", t);
      const p = Math.max(0, Math.min(1, (innerHeight * .34 - box.top) / (innerHeight * .75)));
      img.style.transform = `translateY(${-p * Math.max(0, img.clientHeight - t.clientHeight)}px)`;
    }
  };
  addEventListener("scroll", () => { frame ||= requestAnimationFrame(rull); }, { passive: true });
  rull();
}
