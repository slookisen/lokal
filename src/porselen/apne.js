// The way from the porcelain map to the street map: the button, a press on the map, and the browser's back button, which
// closes the street map again. The street map itself (gatekart.js, with Leaflet) and the clinics are fetched when
// somebody is about to open it; Kartverket is asked for nothing before it is open.
import { $ } from "./felles.js";

const get = async (url) => { const r = await fetch(url, { headers: { accept: "application/json" } }); if (!r.ok) throw new Error(`${r.status} ${url}`); return r.json(); };

let everyone = null;
/** Every clinic on the map, as rows of [lat, lng, approx, name, key, place, phone, badges]. Fetched once. */
export const clinics = () => (everyone ??= get("/api/kart/tannlege").catch((err) => { everyone = null; throw err; }));

async function load({ valg, klinikk }) {
  if (klinikk) return { rows: [klinikk], count: 1 };
  const [all, picked] = await Promise.all([clinics(), get(`/api/kart/tannlege/utvalg?${valg ?? ""}`)]);
  if (!picked.nokler) return { rows: all, count: picked.antall, all: true };
  const keys = new Set(picked.nokler);
  return { rows: all.filter((r) => keys.has(r[4])), count: picked.antall };
}

/**
 * Makes `button` open the street map. `box()` is where it opens from, `choice()` what it shows ({ tittel, valg, klinikk },
 * GatekartValg in routes/dental-v2.ts; the button's own when left out). It answers with { open(land, hit) }, for a press
 * on the porcelain map: the clinics it hit, as [[lat, lng], …], else what lies there (landAt() in kart.js); without
 * either, all of them. It is null in a browser that cannot show the street map, or while the page has no button.
 * Call it before the page listens for popstate itself: the steps that are the street map's own stop here.
 */
export function gatekart(button, { box, choice = () => JSON.parse(button.dataset.gatekart) }) {
  const words = $("#gk-tekst");
  if (!button || !words || !window.HTMLDialogElement?.prototype.showModal) return null;
  let map = null; // while it is open, or on its way
  let leaving = false; // we asked for the step back ourselves
  let here = location.href; // the page's address when we last looked

  function shut() { map?.close?.(); map = null; }

  /** What goes wrong before it is open: one step back, to the page as it was. */
  function stay(push) { map = null; if (push) { leaving = true; history.back(); } }

  async function start(where, push) {
    if (map) return;
    const mine = (map = {});
    here = location.href;
    // The step is there already when the page came back with it but without the street map.
    if (push && !history.state?.gk) history.pushState({ ...history.state, gk: true }, "");
    let showMap;
    try { ({ showMap } = await import("./gatekart.js")); } catch (err) {
      console.warn("gatekart:", err);
      // Most likely the site has a new version since this page was fetched: fetched again, the page opens the street map.
      // Asked for first: where the network is weak, the page one has is better than none.
      const there = push && await fetch(location.href, { method: "HEAD", cache: "no-store" }).then((r) => r.ok, () => false);
      if (map !== mine) return; // the visitor has gone back already
      if (there) location.reload(); else stay(push);
      return;
    }
    if (map !== mine) return;
    try {
      const chosen = choice();
      map = showMap({
        words: JSON.parse(words.textContent), title: chosen.tittel, alone: !!chosen.klinikk, load: () => load(chosen), where, box: box(),
        // Safari refuses when it is told too often; then the next one will do.
        moved: (view) => { try { if (history.state?.gk) history.replaceState({ ...history.state, gk: view }, ""); } catch { /* the next one */ } },
        done: () => { if (history.state?.gk) { leaving = true; history.back(); } shut(); },
      });
    } catch (err) {
      console.warn("gatekart:", err);
      stay(push);
    }
  }
  const again = (gk) => start(Array.isArray(gk) ? { view: gk } : null, false);

  /** Where a press on the porcelain map leads: to the clinics it hit (`hit`, [lat, lng] each), else to that spot of the land. */
  const whereOf = (land, hit) => (hit.length ? { points: hit } : land);

  button.hidden = false;
  button.addEventListener("click", () => start(null, true));
  // Whoever points at the button is about to press it.
  for (const about of ["pointerenter", "focus"]) button.addEventListener(about, () => { import("./gatekart.js").catch(() => {}); if (!choice().klinikk) clinics().catch(() => {}); }, { once: true });
  // Back from a clinic's page, or the page loaded again: the street map as it was.
  if (history.state?.gk) again(history.state.gk);
  addEventListener("popstate", (e) => {
    const same = location.href === here;
    here = location.href;
    if (leaving) leaving = false;
    else if (e.state?.gk) again(e.state.gk);
    else if (map) shut();
    else return;
    // Several steps at once can also change what the page shows (a search on the front page): that is the page's own to do.
    if (same) e.stopImmediatePropagation();
  });
  return { open: (land = null, hit = []) => start(whereOf(land, hit), true) };
}
