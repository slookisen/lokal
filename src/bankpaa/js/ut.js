// «Gå ut». Everything stands in the HTML. The script opens the gate, lets the view follow the kind that is chosen,
// narrows the list down, and finds the nearest.
document.documentElement.classList.add("js");
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const rolig = matchMedia("(prefers-reduced-motion: reduce)").matches;
const spar = Boolean(navigator.connection?.saveData) || /2g/.test(navigator.connection?.effectiveType || "");
const SETT = "gaa-ut-porten";
const settFor = () => { try { return sessionStorage.getItem(SETT); } catch { return "1"; } };

// The gate opens once per visit; after that it stands open. It waits until the page is loaded: decoding the clip
// while the page is laid out holds a slow phone up.
const film = $(".port video");
const aapne = () => {
  film.muted = true;
  film.src = film.dataset.src;
  film.addEventListener("playing", () => {
    film.classList.add("paa");
    try { sessionStorage.setItem(SETT, "1"); } catch { /* then it opens again next time */ }
  }, { once: true });
  film.addEventListener("ended", () => film.classList.remove("paa"));
  film.play().catch(() => film.classList.remove("paa"));
};
if (film && !rolig && !spar && !settFor()) addEventListener("load", () => (window.requestIdleCallback || setTimeout)(aapne, { timeout: 2500 }));

// The window beside the kinds shows what is behind the one that is chosen.
const vindu = $(".vindu");
if (vindu) {
  const lenker = $$(".slag a");
  const bilder = new Map($$("img", vindu).map((i) => [i.dataset.v, i]));
  const hent = (a) => { const i = a && bilder.get(a.dataset.v); if (i?.dataset.src) { i.src = i.dataset.src; delete i.dataset.src; } return i; };
  const vis = (a) => {
    const bilde = hent(a);
    const bytt = () => { if (a.classList.contains("paa")) for (const i of bilder.values()) i.classList.toggle("paa", i === bilde); };
    for (const x of lenker) x.classList.toggle("paa", x === a);
    bilde.decode().then(bytt, bytt);
    hent(lenker[lenker.indexOf(a) + 1]); // the next one down is ready when it is reached
  };
  const smal = matchMedia("(max-width: 900px)");
  for (const a of lenker) {
    a.addEventListener("pointerenter", (e) => e.pointerType === "mouse" && vis(a));
    a.addEventListener("focus", () => vis(a));
  }
  // On a phone the scrolling chooses: the one right under the window.
  let venter = 0;
  const ruller = () => {
    venter = 0;
    const r = vindu.getBoundingClientRect();
    if (!smal.matches || r.top > innerHeight * 1.5 || r.bottom < 0) return;
    const a = lenker.find((l) => l.getBoundingClientRect().bottom > r.bottom + 70) ?? lenker.at(-1);
    if (!a.classList.contains("paa")) vis(a);
  };
  addEventListener("scroll", () => { venter ||= requestAnimationFrame(ruller); }, { passive: true });
  new IntersectionObserver((seen, o) => {
    if (!seen.some((x) => x.isIntersecting)) return;
    o.disconnect();
    if (smal.matches) ruller();
    if (!lenker.some((l) => l.classList.contains("paa"))) vis(lenker[0]);
  }, { rootMargin: "50% 0px" }).observe(vindu);
}

// The marks over a list.
const merker = $$(".velg button[data-f]");
if (merker.length) {
  const liste = $(".liste");
  const antall = $("#antall");
  const alle = antall.textContent;
  const snevre = () => {
    const f = merker.filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.f);
    let n = 0;
    for (const s of $$(".fylke", liste)) {
      let k = 0;
      for (const li of $$("li", s)) {
        const med = f.every((m) => (li.dataset.f ?? "").includes(m));
        li.hidden = !med;
        k += med ? 1 : 0;
      }
      s.hidden = k === 0;
      const hopp = s.id && $(`.velg a[href="#${s.id}"]`);
      if (hopp) { hopp.hidden = k === 0; $("small", hopp).textContent = k; }
      n += k;
    }
    $(".ingen", liste).hidden = n > 0;
    antall.textContent = !f.length ? alle : n === 1 ? antall.dataset.en : antall.dataset.flere.replace("{antall}", n);
  };
  for (const b of merker) b.addEventListener("click", () => { b.setAttribute("aria-pressed", b.getAttribute("aria-pressed") !== "true"); snevre(); });
}

// «Nær meg» and «Nærmest deg først»: the same addresses as before.
for (const b of $$("[data-naer]")) {
  if (!("geolocation" in navigator)) { b.hidden = true; continue; }
  b.addEventListener("click", () => {
    b.textContent = b.dataset.henter;
    b.disabled = true;
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      const p = new URLSearchParams(location.search);
      p.delete("page");
      p.delete("sted");
      p.set("lat", String(coords.latitude));
      p.set("lng", String(coords.longitude));
      if (!p.get("radius_km")) p.set("radius_km", b.dataset.naer);
      if ("sorter" in b.dataset) p.set("sort", "distance");
      location.href = `${location.pathname}?${p}`;
    }, () => { b.textContent = b.dataset.avslatt; }, { enableHighAccuracy: false, timeout: 8000 });
  });
}

// «Maks omvei»: the number over the slider follows it.
const omvei = $("#rf-detour");
if (omvei) {
  const ord = $('label[for="rf-detour"]');
  omvei.addEventListener("input", () => { ord.textContent = ord.textContent.replace(/\d+/, omvei.value); });
}

// On a phone the way to the provider follows along, except where it or the footer is on the screen already.
const fast = $(".fast");
if (fast) {
  const sett = new Map();
  const o = new IntersectionObserver((l) => {
    for (const x of l) sett.set(x.target, x.isIntersecting);
    fast.classList.toggle("nede", [...sett.values()].some(Boolean));
  });
  for (const e of $$(".port .knapper, .bunn")) o.observe(e);
}
