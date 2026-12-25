// Opplevagent's front page: the door to knock on, the craft step by step, and the street of doors.
import { $, $$, bank, fil, fyll, glatt, grow, klipp, retning, rolig, side, siden, slag, spar, stopper, stoppet, vises } from "./felles.js";

document.documentElement.classList.add("js");

/* ---------- the door ---------- */
const inn = $("#inngang");
const doorClip = $("video", inn);
const KNOCKED = 1; // the clip starts with the knocks; the door moves from here
const INSIDE = 6.2;
let knocking = false;

function hentDor() {
  if (doorClip.src || spar || rolig) return;
  const src = klipp(`dor-${retning()}`);
  if (!src) return;
  doorClip.preload = "auto";
  doorClip.src = src;
}
siden(hentDor);

/** The still picture: the closed door, or the room behind it. */
function stille(name) {
  const [tall, wide] = $$("source", inn);
  tall.srcset = fil(`bilder/${name}-h.avif`);
  wide.srcset = fil(`bilder/${name}-b.avif`);
  $(".lerret img", inn).src = fil(`bilder/${name}-b.jpg`);
}
const fremme = () => {
  inn.classList.add("fremme");
  $("#inne .h").focus({ preventScroll: true });
};
$("#bank").onclick = async () => {
  if (knocking) return;
  knocking = true;
  hentDor();
  inn.classList.add("banker");
  bank();
  await new Promise((r) => setTimeout(r, 980));
  inn.classList.remove("banker");
  inn.classList.add("apen");
  if (rolig || spar || !doorClip.src) {
    stille("dor-inne");
    return fremme();
  }
  let there = false;
  const done = () => {
    if (there) return;
    there = true;
    fremme();
  };
  doorClip.currentTime = KNOCKED;
  doorClip.classList.add("paa");
  doorClip.play().then(() => {
    doorClip.onended = done;
    doorClip.ontimeupdate = () => { if (doorClip.currentTime > INSIDE) done(); };
  }).catch(() => {
    doorClip.classList.remove("paa");
    stille("dor-inne");
    done();
  });
  setTimeout(done, 9000);
};
$("#ut").onclick = () => {
  slag(0, .7, .6);
  inn.classList.remove("apen", "fremme");
  doorClip.classList.remove("paa");
  knocking = false;
  stille("dor");
  setTimeout(() => {
    doorClip.pause();
    if (doorClip.src) doorClip.currentTime = 0;
  }, 400);
  $("#bank").focus({ preventScroll: true });
};

/* ---------- the craft: the page scrolls, the picture stands, one step after another ---------- */
const runs = $$(".lop").map((el) => ({
  el, steps: $$(".trinn li", el), buttons: $$(".steg button", el), room: $(".rom", el), video: $("video", el), track: $(".rulle", el), at: -1, shown: "", timer: 0,
}));
const tabs = $$(".fane");
const fetched = new Map();
const STILL_AT_END = new Set(["tanker", "lager", "kjeller"]); // these clips end at rest instead of starting over

/** At rest. folg() plays on where a clip was showing, and starts the step again where none was. */
function hvil(r) {
  clearTimeout(r.timer);
  r.video.pause();
  if (!r.video.classList.contains("paa")) r.shown = "";
}
function velg(which, focus) {
  for (const t of tabs) {
    const on = t.id === `fane-${which}`;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    if (on && focus) t.focus();
  }
  for (const r of runs) {
    r.el.hidden = r.el.dataset.lop !== which;
    if (r.el.hidden) hvil(r);
  }
  folg();
}
tabs.forEach((t, i) => {
  t.onclick = () => {
    slag(0, .6, 1.1);
    velg(t.id.slice("fane-".length));
  };
  t.onkeydown = (e) => {
    const move = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!move) return;
    e.preventDefault();
    velg(tabs[(i + move + tabs.length) % tabs.length].id.slice("fane-".length), true);
  };
});
for (const a of $$("[data-velg]")) a.addEventListener("click", () => velg(a.dataset.velg));

function hent(name) {
  if (!name || fetched.has(name)) return;
  const i = new Image();
  i.src = fil(`bilder/${name}-${retning()}.avif`);
  fetched.set(name, i);
}
/** The picture that stood here is cut in two and swings away like a double door, also when it was moving. */
function blader(r) {
  const img = $("img", r.room);
  const from = r.video.classList.contains("paa") && r.video.readyState > 1 ? r.video : img;
  const w = from.videoWidth || from.naturalWidth;
  const h = from.videoHeight || from.naturalHeight;
  if (!w) return [];
  const W = r.room.clientWidth;
  const H = r.room.clientHeight;
  const scale = Math.max(W / w, H / h);
  const density = Math.min(devicePixelRatio, 1.5);
  return ["v", "h"].map((which) => {
    const leaf = document.createElement("canvas");
    const c = leaf.getContext("2d");
    leaf.className = `blad ${which}`;
    leaf.width = W / 2 * density;
    leaf.height = H * density;
    c.scale(density, density);
    c.drawImage(from, (W - w * scale) / 2 - (which === "h" ? W / 2 : 0), (H - h * scale) / 2, w * scale, h * scale);
    leaf.onanimationend = () => leaf.remove();
    r.room.append(leaf);
    return leaf;
  });
}
function vis(r, n) {
  const name = r.steps[n].dataset.f;
  if (r.shown === name) return;
  const first = !r.shown;
  r.shown = name;
  hent(name);
  hent(r.steps[n + 1]?.dataset.f);
  for (const old of $$(".blad", r.room)) old.remove();
  const leaves = first || rolig ? [] : blader(r);
  r.video.classList.remove("paa");
  r.video.pause();
  const [tall, wide] = $$("source", r.room);
  const img = $("img", r.room);
  tall.srcset = fil(`bilder/${name}-h.avif`);
  wide.srcset = fil(`bilder/${name}-b.avif`);
  img.src = fil(`bilder/${name}-b.jpg`);
  Promise.race([img.decode?.().catch(() => {}), new Promise((done) => setTimeout(done, 500))]).then(() => {
    if (r.shown !== name) return leaves.forEach((l) => l.remove());
    leaves.forEach((l) => l.classList.add("ut"));
    if (!leaves.length) return;
    r.room.classList.remove("gaar");
    void r.room.offsetWidth;
    r.room.classList.add("gaar");
  });
  clearTimeout(r.timer);
  const src = rolig || spar || stoppet() ? "" : klipp(`bit/${name}-${retning()}`);
  if (!src) return;
  r.timer = setTimeout(() => {
    if (r.shown !== name) return;
    r.video.loop = !STILL_AT_END.has(name);
    r.video.src = src;
    vises(r.video).then(() => { if (r.shown === name && !stoppet()) r.video.classList.add("paa"); }).catch(() => {});
  }, 420);
}
for (const r of runs) {
  if (!rolig && !spar && r.steps.some((s) => klipp(`bit/${s.dataset.f}-${retning()}`))) {
    stopper($(".stopp", r.el), () => {
      runs.forEach(hvil);
      folg();
    });
  }
  r.buttons.forEach((b, n) => {
    b.onclick = () => {
      const step = r.steps[n];
      $("[role=status]", r.el).textContent = `${$("h3", step).textContent}. ${$("p", step).textContent}`;
      scrollTo({ top: r.el.getBoundingClientRect().top + scrollY + (n + .35) * r.track.clientHeight / r.steps.length, behavior: glatt() });
    };
  });
}
function folg() {
  const r = runs.find((x) => !x.el.hidden);
  if (!r) return;
  const box = r.el.getBoundingClientRect();
  if (box.top > innerHeight * 1.2) return;
  if (box.bottom < 0) return hvil(r);
  const passed = -box.top / r.track.clientHeight * r.steps.length;
  const n = Math.max(0, Math.min(r.steps.length - 1, Math.floor(passed)));
  if (r.at !== n) {
    r.at = n;
    r.steps.forEach((s, i) => s.classList.toggle("na", i === n));
    r.buttons.forEach((b, i) => (i === n ? b.setAttribute("aria-current", "step") : b.removeAttribute("aria-current")));
  }
  r.buttons.forEach((b, i) => b.style.setProperty("--p", Math.max(0, Math.min(1, passed - i)).toFixed(3)));
  if (box.top < innerHeight * .8) vis(r, n);
  if (r.video.paused && !r.video.ended && !stoppet() && r.video.classList.contains("paa")) r.video.play().catch(() => {}); // back from below
}
let frame = 0;
addEventListener("scroll", () => {
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    folg();
  });
}, { passive: true });
addEventListener("resize", () => {
  folg();
  mal();
});
folg();

/* ---------- the street ---------- */
const O = side.ord;
const list = $("#liste");
const doors = $$("li", list);
const status = $("#status");
const more = $("#flere");
const all = $("#alle");
const elsewhere = $("#sokalt"); // the search among everything, not only those who make something to drink
const find = $("#finn");
const filter = $(".filter");
const kinds = $$("[data-t]", filter);
const accepting = $("#tar"); // only on the page when somebody does
const standing = status.textContent;
let onlyAccepting = false;
let kind = "";
let room = 0;
let here = null;
let order = doors;

const norm = (s) => s.toLowerCase().replace(/\./g, "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ø/g, "o").replace(/æ/g, "ae");
for (const d of doors) {
  d.words = ` ${norm(`${d.textContent} ${d.dataset.s}`)} `;
  d.pos = d.dataset.p?.split(",").map(Number);
}
const unplaced = doors.filter((d) => !d.pos).length;
const SMALL = /^(i|pa|ved|og|naer|naerheten|av|fra|rundt|omradet)$/;
const SAME = {
  ol: "bryggeri", whisky: "destilleri", gin: "destilleri", akevitt: "destilleri", brennevin: "destilleri", bryggerier: "bryggeri",
  siderier: "sideri", destillerier: "destilleri", brennerier: "brenneri", vingarder: "vingard", vestland: "vestland ",
};
const columns = () => Math.max(2, Math.round(list.clientWidth / Math.max(150, (doors.find((d) => !d.hidden) || doors[0]).offsetWidth || 200)));
const heap = () => Math.max(12, columns() * (innerWidth < 820 ? 6 : 3));

/* ---------- the door goes up, and then the profile comes ---------- */
const design = (a) => a.className.match(/h(\d)/)[1];
const UP = 640; // how long the door is seen before the profile is asked for
const AJAR = .3; // where in the clip the door stands as on the picture of it ajar
const opening = Object.assign(document.createElement("video"), { muted: true, playsInline: true, preload: "auto", tabIndex: -1 });
opening.setAttribute("aria-hidden", "true");
let wayIn = null; // the door that is going up
let goIn = 0; // the timer that asks for the profile
let giveUp = 0;
let asked = false; // the profile has been asked for, and is on its way
const still = () => { grow.media = "not all"; }; // the picture grows only from a door that goes up
siden(still);

/** The clip of this door is fetched when a pointer, a finger or the focus is on it. */
function klargjor(a) {
  const src = rolig || spar || wayIn ? "" : klipp(`gate${design(a)}`);
  if (src && opening.getAttribute("src") !== src) opening.src = src;
}
function steng(a) {
  a.classList.remove("opp");
  $(".b", a).style.viewTransitionName = "";
  if (!a.contains(opening)) return;
  opening.classList.remove("paa");
  opening.remove();
}
function lukk() {
  clearTimeout(goIn);
  clearTimeout(giveUp);
  asked = false;
  wayIn = null;
  still();
  $$(".hus.opp").forEach(steng);
}
const vanlig = (e) => !(e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);
for (const what of ["pointerover", "pointerdown", "focusin"]) {
  $("#dorer").addEventListener(what, (e) => {
    const a = e.target.closest(".hus");
    if (a) klargjor(a);
  }, { passive: true });
}
$("#dorer").addEventListener("click", (e) => {
  const a = e.target.closest(".hus");
  if (!a || rolig || !vanlig(e)) return;
  e.preventDefault();
  if (wayIn === a) return;
  const wait = asked ? 0 : UP; // another profile is on its way: this one goes ahead of it at once
  lukk();
  goIn = setTimeout(() => {
    asked = true;
    location.assign(a.href);
  }, wait);
  giveUp = setTimeout(lukk, 8000); // the profile did not come: the door can be opened again
  klargjor(a);
  wayIn = a;
  const room = $(".b", a);
  const ajar = getComputedStyle(room, "::after").opacity > .5;
  a.classList.add("opp");
  room.style.viewTransitionName = "dor";
  grow.media = "";
  try { sessionStorage.setItem("bp-dor", "1"); } catch { /* the door on the profile goes up once more */ }
  if (!opening.getAttribute("src")?.includes(`gate${design(a)}.`)) return;
  opening.currentTime = ajar ? AJAR : 0;
  opening.playbackRate = 1.5;
  room.append(opening);
  vises(opening).then(() => opening.classList.add("paa")).catch(() => { /* the picture of the door ajar stays */ });
});
// Whoever chooses something else while the door goes up, gets that and not the profile.
document.addEventListener("click", (e) => {
  const other = e.target.closest?.("a,button");
  if (wayIn && other && other !== wayIn && !$("#dorer").contains(other) && vanlig(e)) lukk();
}, true);
addEventListener("submit", lukk, true);
addEventListener("pagehide", () => {
  clearTimeout(goIn);
  clearTimeout(giveUp);
});
// Back from the profile: any door can be opened at once, and the one that stands open closes in a moment.
addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  asked = false;
  wayIn = null;
  setTimeout(() => {
    if (!wayIn) still();
    $$(".hus.opp").forEach((a) => a !== wayIn && steng(a));
  }, 600);
});

/** Every place has its own door. Only when two alike would stand side by side or above each other, the last gets another. */
function mal() {
  const wide = columns();
  const used = [];
  for (const li of list.children) {
    if (li.hidden) continue;
    const i = used.length;
    const a = li.firstElementChild;
    li.own ??= Number(a.className.match(/h(\d)/)[1]);
    const row = used.slice(i - i % wide, i);
    const above = used[i - wide];
    let door = li.own;
    if (row.includes(door) || above === door) {
      const free = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => (door + n * 3) % 10).filter((x) => x !== above);
      door = free.find((x) => !row.includes(x)) ?? free.sort((x, y) => row.lastIndexOf(x) - row.lastIndexOf(y))[0];
    }
    used.push(door);
    a.className = a.className.replace(/h\d/, `h${door}`);
  }
}
function km([a, b], [c, d]) {
  const r = Math.PI / 180;
  const x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}
function filtrer(fresh = true) {
  if (fresh) room = heap();
  const words = norm(find.value).split(/[\s,]+/).filter((w) => w && !SMALL.test(w)).map((w) => (Object.hasOwn(SAME, w) ? SAME[w] : w));
  const fits = order.filter((d) => words.every((w) => d.words.includes(w.length < 3 ? ` ${w}` : w)) && (!here || d.pos) && (!onlyAccepting || d.dataset.tar));
  const hits = fits.filter((d) => !kind || d.dataset.t === kind);
  for (const b of kinds) {
    const n = b.dataset.t ? fits.filter((d) => d.dataset.t === b.dataset.t).length : fits.length;
    $("span", b).textContent = n;
    b.disabled = !n && b.dataset.t !== kind;
  }
  for (const d of doors) d.hidden = true;
  for (const d of hits.slice(0, room)) d.hidden = false;
  more.hidden = hits.length <= room;
  all.hidden = hits.length > 0;
  elsewhere.hidden = hits.length > 0 || !words.length;
  elsewhere.href = `/sok?q=${encodeURIComponent(find.value.trim())}`;
  const count = hits.length === 1 ? O.ett : fyll(O.flere, { antall: hits.length });
  if (!hits.length) status.textContent = O.ingen;
  else if (here) status.textContent = [count, O.naermestForst, unplaced ? fyll(O.uten, { antall: unplaced }) : ""].filter(Boolean).join(" ");
  else status.textContent = words.length || kind || onlyAccepting ? `${count} ${O.etterNavn}` : standing;
  mal();
  glott();
}
function velgSlag(which) {
  kind = which;
  for (const b of kinds) b.setAttribute("aria-pressed", String(b.dataset.t === which));
  filtrer();
}
for (const b of kinds) b.onclick = () => velgSlag(b.dataset.t);
find.oninput = () => filtrer();
find.onkeydown = (e) => { if (e.key === "Enter") status.focus({ preventScroll: true }); };
all.onclick = () => {
  find.value = "";
  onlyAccepting = false;
  accepting?.setAttribute("aria-pressed", "false");
  velgSlag("");
  find.focus({ preventScroll: true });
  filter.scrollIntoView({ block: "start", behavior: glatt() });
};
more.onclick = () => {
  const first = room;
  room += heap() * 2;
  filtrer(false);
  $$("li:not([hidden]) a", list)[first]?.focus({ preventScroll: true });
};
if (accepting) {
  accepting.onclick = () => {
    onlyAccepting = !onlyAccepting;
    accepting.setAttribute("aria-pressed", String(onlyAccepting));
    filtrer();
  };
}
for (const a of $$("[data-vis]")) {
  a.addEventListener("click", () => {
    find.value = "";
    velgSlag(a.dataset.vis);
  });
}
$(".sok").onsubmit = (e) => {
  e.preventDefault();
  find.value = $("#q").value;
  velgSlag("");
  $("#dorer").classList.add("sokt");
  status.focus({ preventScroll: true });
  filter.scrollIntoView({ block: "start", behavior: glatt() });
};
$("#naer").onclick = (e) => {
  const b = e.currentTarget;
  if (here) {
    here = null;
    order = doors;
    b.removeAttribute("aria-pressed");
    for (const d of doors) {
      list.append(d);
      if (d.under !== undefined) $("small", d).textContent = d.under;
    }
    return filtrer();
  }
  if (!navigator.geolocation) {
    status.textContent = O.ingenPosisjon;
    return;
  }
  status.textContent = O.finner;
  navigator.geolocation.getCurrentPosition(({ coords }) => {
    here = [coords.latitude, coords.longitude]; // stays in this browser
    b.setAttribute("aria-pressed", "true");
    const near = doors.filter((d) => d.pos).map((d) => [km(here, d.pos), d]).sort((x, y) => x[0] - y[0]);
    order = near.map(([, d]) => d);
    for (const [far, d] of near) {
      const s = $("small", d);
      if (s) {
        d.under ??= s.textContent;
        s.textContent = `${Math.round(far)} km · ${d.under}`;
      }
      list.append(d);
    }
    filtrer();
  }, () => { status.textContent = O.fikkIkke; }, { timeout: 8000, maximumAge: 600000 });
};

// The pictures of the doors are fetched when the street comes near. On a phone the doors in the middle of the screen light up.
const street = $("#dorer");
new IntersectionObserver((seen, o) => {
  if (!seen[0].isIntersecting) return;
  street.classList.add("las");
  o.disconnect();
}, { rootMargin: "900px" }).observe(street);
const light = new IntersectionObserver((seen) => seen.forEach((e) => e.target.classList.toggle("gl", e.isIntersecting)), { rootMargin: "-38% 0px -38% 0px" });
function glott() {
  if (!matchMedia("(hover:none)").matches) return;
  light.disconnect();
  for (const d of doors) if (!d.hidden) light.observe(d.firstElementChild);
}
filtrer();
