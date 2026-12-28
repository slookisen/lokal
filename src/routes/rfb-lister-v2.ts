/**
 * The pages with a list of producers in the look of Rett fra Bonden's new pages
 * (A2A dev-request 2026-12-24-rfb-nye-undersider-kart-og-profiler, S4),
 * behind RFB_LISTER_V2_ENABLED (services/rfb-nye-forsider-flags.ts), in English behind RFB_ENGELSK_V2_ENABLED too:
 * the search, a place or county, the sales channels, goods in a place, and
 * «Verifisert av eier».
 *
 * The words of the page over the land, the list on paper under them, and the
 * same producers as lights on the map beside it, with the number of their row.
 * On a phone the map lies between the words and the list.
 *
 * It says what the page has always said, in the same order. routes/seo.ts
 * finds the producers and writes the words for both looks. Every row is in the
 * HTML and visible without script; a script of the page's own folds a long list
 * and shows one kind of goods at a time, and the map comes from
 * src/kart3d/liste.js. The few new words are in rfb-undersider-tekster.ts.
 */
import { kart3dEntryUrl } from "../services/rfb-kart-filer";
import { mapPointsAnswer } from "../services/rfb-kart";
import { MAT_CATEGORIES } from "../services/rfb-mat-landing";
import { serializeJsonForScript } from "../services/safe-script-json";
import { groundUrl } from "../services/rfb-terreng";
import { RFB_KART_POINTS_PATH, RFB_KART_SEARCH_PATH } from "./rfb-kart";
import { kartkortButton, kartkortForScript, kartlagCss, searchSentences } from "./rfb-kartkort";
import { esc, nyeForsiderCss, picture } from "./rfb-nye-forsider-grunn";
import { adresse, tekster, type SideLang, type Tekster } from "./rfb-engelske-tekster";

/** A producer in a list, as the cards of the other look have it. */
export interface ListRow {
  id: string;
  href: string;
  name: string;
  /** Finished: the place, and how far away it is. */
  placeHtml: string;
  about: string;
  /** The kinds of goods it sells, as they are named on the site. */
  kinds: string[];
  verified: boolean;
  /** Finished: when one passes it on the way («Langs ruten»). */
  whenHtml?: string;
  /** `about` is in Norwegian on a page that is not. */
  aboutNb?: boolean;
}

export interface RfbListeV2Input {
  /** The page's language; Norwegian when it is left out. */
  lang?: SideLang;
  /** What is before this page: Home, and the page over this one. */
  crumbs: Array<{ name: string; href: string }>;
  here: string;
  headingHtml: string;
  /** A line over the heading that is no part of it («Marked-nettverk»). */
  overHeadingHtml?: string;
  /** Finished lines under the heading; the first is the larger one. */
  lines: string[];
  /** The search field with what belongs to it, and what the search has to say about itself. */
  searchHtml?: string;
  rows: ListRow[];
  /** What stands in place of the list when it is empty. */
  emptyHtml?: string;
  /** Finished parts of the paper before and after the list. */
  beforeHtml?: string;
  afterHtml?: string;
  faqHtml?: string;
  /** The map holds every producer in the list (a place), not only the best hits (a search). */
  wholeArea?: boolean;
  /** The one kind of goods the page is about (a category key): its picture stands over the list. */
  food?: string;
  /** The list is a way to drive: the places it starts and ends, as [latitude, longitude]. */
  way?: [[number, number], [number, number]];
  allKinds: Array<{ key: string; label: string }>;
  searchButton: string;
}

/** Rows that are open at once, and that «Vis … til» adds. */
const OPEN = 12;
const MORE = 24;
/** Kinds of goods to choose between, and that a row says. */
const KINDS = 8;
const SAID = 3;
/** A kind of goods as an attribute value. */
const kindKey = (label: string): string => label.toLowerCase().replace(/\s+/g, "-");

/** «Hafjell Slakteri — Øyer»: the place after the dash is lighter; the name is whole. */
function name(text: string): string {
  const at = text.slice(3).search(/\s[—–]\s/) + 3;
  return at > 2 ? `${esc(text.slice(0, at))}<span>${esc(text.slice(at))}</span>` : esc(text);
}

/** Many stored texts stop in the middle of a word at a fixed length: all of it stands, and says that there is more. */
const more = (text: string): string => (text.length >= 160 && /[\p{L},]/u.test(text.slice(-1)) ? `${text}…` : text);

function row(r: ListRow, i: number, lit: Set<string>, T: Tekster): string {
  const where = [r.placeHtml && `<span translate="no">${r.placeHtml}</span>`, r.verified && `<em>${esc(T.I.verifisertAvEier)}</em>`].filter(Boolean).join(" · ");
  return `<li class="li2-rad"${lit.has(r.id) ? ` data-id="${esc(r.id)}"` : ""} data-slag="${esc(r.kinds.map(kindKey).join(" "))}"><a href="${esc(r.href)}"><i class="li2-nr" aria-hidden="true">${i + 1}</i> <span class="li2-tekst">${r.whenHtml ? `<span class="li2-nar">${r.whenHtml}</span> ` : ""}<b translate="no">${name(r.name)}</b>${where ? ` <span class="li2-hvor">${where}</span>` : ""}${r.about ? ` <span class="li2-om"${r.aboutNb ? ' lang="nb"' : ""}>${esc(more(r.about))}</span>` : ""}${r.kinds.length ? ` <span class="li2-slag">${r.kinds.map((k, n) => `<span${n < SAID ? "" : " hidden"}>${esc(k)}</span>`).join(" ")}</span>` : ""}</span></a></li>`;
}

/** The kinds of goods worth choosing between: more than one producer has it, and not all of them. */
function filter(rows: ListRow[], heading: string, T: Tekster): string {
  const count = new Map<string, { label: string; n: number }>();
  for (const r of rows) for (const label of r.kinds) count.set(kindKey(label), { label, n: (count.get(kindKey(label))?.n ?? 0) + 1 });
  const said = heading.toLowerCase();
  const kinds = [...count].filter(([, k]) => k.n > 1 && k.n < rows.length && !said.includes(k.label.toLowerCase())).sort((a, b) => b[1].n - a[1].n || a[1].label.localeCompare(b[1].label, "nb")).slice(0, KINDS);
  if (kinds.length < 2) return "";
  const button = (key: string, label: string, n: number) => `<button type="button" aria-pressed="${!key}" data-slag="${esc(key)}">${esc(label)} <small>${n}</small></button>`;
  return `<div class="li2-filter" id="li2-filter" role="group" aria-label="${esc(T.L.visBare)}" hidden>${button("", T.KART.alle, rows.length)} ${kinds.map(([key, k]) => button(key, k.label, k.n)).join(" ")}</div>
        <p class="li2-lyd" id="li2-lyd" role="status"></p>`;
}

/**
 * Folds the list and shows one kind of goods at a time. It stands right after the list, so nothing moves once the page
 * is drawn, and it does not need the map. A folded row can still be found with the browser's own search in the page,
 * and Back from a profile finds the list as it was left.
 */
const listScript = (lang: SideLang): string => `
    <script>
    (function () {
      var list = document.getElementById("li2-rader"), more = document.getElementById("li2-flere"), kinds = document.getElementById("li2-filter"), aloud = document.getElementById("li2-lyd");
      var rows = [].slice.call(list.children), before = (history.state && history.state.li2) || {}, open = before.open || ${OPEN}, kind = before.kind || "";
      function hits() { return rows.filter(function (row) { return !kind || (" " + row.getAttribute("data-slag") + " ").indexOf(" " + kind + " ") >= 0; }); }
      function draw() {
        var some = hits(), left = some.length - open;
        rows.forEach(function (row) {
          row.setAttribute("hidden", "");
          [].forEach.call(row.querySelectorAll(".li2-slag > span"), function (said, i) { said.hidden = i >= ${SAID} && said.textContent.toLowerCase().replace(/\\s+/g, "-") !== kind; });
        });
        some.forEach(function (row, i) {
          row.querySelector(".li2-nr").textContent = i + 1;
          if (i < open) row.removeAttribute("hidden"); else row.setAttribute("hidden", "until-found");
        });
        more.hidden = left <= 0;
        more.textContent = more.getAttribute("data-tekst").replace("{n}", Math.min(left, ${MORE}));
        if (kinds) [].forEach.call(kinds.children, function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-slag") === kind)); });
        return some;
      }
      function change() {
        var some = draw(), state = {}, key;
        for (key in history.state) state[key] = history.state[key];
        state.li2 = { open: open, kind: kind };
        try { history.replaceState(state, ""); } catch (e) { /* Back finds the list folded */ }
        list.dispatchEvent(new CustomEvent("li2-endret"));
        return some;
      }
      if (kind && !hits().length) kind = "";
      draw();
      more.addEventListener("click", function () { var next = open; open += ${MORE}; change()[next].querySelector("a").focus({ preventScroll: true }); });
      list.addEventListener("beforematch", function (e) { open = Math.max(open, hits().indexOf(e.target.closest("li")) + 1); change(); }); // before the browser goes there
      if (!kinds) return;
      kinds.hidden = false;
      kinds.addEventListener("click", function (e) {
        var b = e.target.closest("button");
        if (!b) return;
        kind = b.getAttribute("data-slag");
        open = ${OPEN};
        var n = change().length;
        aloud.textContent = n + (n === 1 ? ${lang === "en" ? `" producer" : " producers"` : `" produsent" : " produsenter"`});
      });
    })();
    </script>`;

/** A drawn table with one kind of goods. It says itself that it is a drawing: it shows nobody's goods. Goods without a picture get none. */
function foodPicture(key: string | undefined, T: Tekster): string {
  const slug = MAT_CATEGORIES.find((c) => c.key === key)?.slug;
  const src = slug ? kart3dEntryUrl(`vare-${slug}.webp`) : null;
  return src ? `<div class="li2-vare"><img src="${src}" alt="" width="1680" height="535" decoding="async"><small>${esc(T.L.illustrasjon)}</small></div>` : "";
}

export function renderRfbListeV2(i: RfbListeV2Input): string {
  const lang = i.lang ?? "no";
  const T = tekster(lang);
  const { K } = T;
  const script = kart3dEntryUrl("liste");
  const lit = new Set(i.rows.length ? mapPointsAnswer().points.map((p) => p.id) : []);
  const food = foodPicture(i.food, T);
  const plainHeading = i.headingHtml.replace(/<[^>]+>/g, "");
  const forScript = {
    alle: !!i.wholeArea,
    ...(i.way ? { vei: i.way } : {}),
    tekst: { stans: K.K23, start: K.K24, svar: searchSentences(lang) },
    adresser: { punkter: adresse(RFB_KART_POINTS_PATH, lang), sok: adresse(RFB_KART_SEARCH_PATH, lang), bakke: groundUrl(), kart: script !== null },
    ...kartkortForScript(i.searchButton, i.allKinds, lang),
  };
  const list = i.rows.length ? `${filter(i.rows, plainHeading, T)}
        <ol class="li2-rader" id="li2-rader">${i.rows.map((r, n) => row(r, n, lit, T)).join("\n")}</ol>
        <button type="button" class="li2-flere" id="li2-flere" data-tekst="${esc(T.L.visFlere)}" hidden></button>${listScript(lang)}` : i.emptyHtml ? `<div class="li2-tomt">${i.emptyHtml}</div>` : "";

  return `
  ${script ? `<script type="module" src="${script}"></script>` : ""}
  <main class="v3 li2${i.way ? " li2-vei" : ""}" id="v3">
    <div class="v3-film">
      <div class="v3-scene" id="v3-scene" aria-hidden="true">
        ${picture("norge-bred.webp", "norge-hoy.webp", 'fetchpriority="high"')}
        <canvas hidden></canvas>
      </div>
      <div class="li2-delt">
        <div class="li2-side">
          <section class="li2-topp" id="li2-topp" data-kart>
            <div class="li2-ord" id="li2-ord">
              <div class="li2-sti">${i.crumbs.map((c) => `<a href="${esc(c.href)}">${esc(c.name)}</a><i aria-hidden="true">/</i>`).join("")}<span>${esc(i.here)}</span></div>
              ${i.overHeadingHtml ?? ""}<h1${plainHeading.length > 44 ? ' class="li2-langt"' : ""}>${i.headingHtml}</h1>
              ${i.lines.filter(Boolean).map((line, n) => `<p class="${n ? "li2-smatt" : "li2-under"}">${line}</p>`).join("\n              ")}
              ${i.searchHtml ?? ""}
            </div>
          </section>
          <div class="li2-papir${food ? " li2-med-vare" : ""}" id="li2-papir">
        ${food}
        ${i.beforeHtml ?? ""}
        ${list}
        ${i.afterHtml ?? ""}
        ${i.faqHtml ?? ""}
        <p class="li2-kilde">${esc(K.K25)}.${groundUrl() ? ` ${esc(T.P.bakken)}.` : ""}</p>
          </div>
        </div>
        <div class="li2-kart" id="li2-kart" data-kart>
          ${kartkortButton(lang)}<button type="button" class="v3-stans" id="v3-stans" hidden><i aria-hidden="true"></i><span>${esc(K.K23)}</span></button>
        </div>
      </div>
    </div>
    <script type="application/json" id="li2-data">${serializeJsonForScript(forScript)}</script>
  </main>`;
}

export interface ListSearchForm {
  action: string;
  q: string;
  aria: string;
  placeholder: string;
  button: string;
  /** The radius and «Nær meg»; null for a search page before a search. */
  near: { button: string; radiusAria: string; radius: number; choices: number[]; needed: boolean; waiting: string; denied: string } | null;
}

/** The search field on the picture. «Nær meg» asks the browser for the position only when it is pressed, and sends it to about 100 metres. */
export function listSearchForm(f: ListSearchForm): string {
  const { near } = f;
  return `<form class="v3-form li2-sok" id="li2-sok" action="${esc(f.action)}" method="GET" role="search">
                <input type="search" name="q" value="${esc(f.q)}" placeholder="${esc(f.placeholder)}" aria-label="${esc(f.aria)}" autocomplete="off" enterkeyhint="search" maxlength="200">
                <button type="submit">${esc(f.button)}</button>
              </form>${near ? `
              <div class="li2-naer${near.needed ? " li2-trengs" : ""}"><button type="button" id="geoBtn"${near.needed ? ' data-needs-location="1"' : ""} hidden>${esc(near.button)}</button><select name="radius" id="radiusSelect" form="li2-sok" aria-label="${esc(near.radiusAria)}">${near.choices.map((km) => `<option value="${km}"${km === near.radius ? " selected" : ""}>${km} km</option>`).join("")}</select></div>
              <script>
              (function () {
                var button = document.getElementById("geoBtn"), radius = document.getElementById("radiusSelect"), form = document.getElementById("li2-sok"), text = button.textContent;
                if (!navigator.geolocation) return;
                button.hidden = false;
                addEventListener("pageshow", function (e) { if (e.persisted) { button.textContent = text; button.disabled = false; } });
                button.addEventListener("click", function () {
                  button.textContent = ${serializeJsonForScript(near.waiting)};
                  button.disabled = true;
                  navigator.geolocation.getCurrentPosition(function (at) {
                    location.assign(form.action + "?" + new URLSearchParams({ q: form.elements.q.value, lat: at.coords.latitude.toFixed(3), lng: at.coords.longitude.toFixed(3), radius: radius.value }));
                  }, function () {
                    button.textContent = ${serializeJsonForScript(near.denied)};
                    button.disabled = false;
                    setTimeout(function () { button.textContent = text; }, 2500);
                  }, { enableHighAccuracy: false, timeout: 8000 });
                });
              })();
              </script>` : ""}`;
}

/** Added after the shell's own styles, on these pages only. */
export const rfbListerV2Css = (): string => nyeForsiderCss() + kartlagCss() + LISTE_CSS;

/* --kant: the site's own margin, reckoned from a column that is half the window. */
const LISTE_CSS = `
  .li2 { overflow-wrap: anywhere; --kant: max(24px, calc((200% - 1280px) / 2)); --blad: #2D5016; --blekk: #16280f; --dus: #46553e; --strek: #d9d8c6; }
  .li2-delt { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); min-height: 100vh; }
  .li2-side { position: relative; min-width: 0; display: flex; flex-direction: column; }
  .li2-kart { position: sticky; top: 0; height: 100vh; height: 100svh; }
  .li2-kart .v3-stans, .li2-kart .kl-knapp { bottom: 24px; } .li2-kart .v3-stans { right: 24px; } .li2-kart .kl-knapp { right: 212px; }

  /* The words of the page, over the land. */
  .li2-topp { position: relative; min-height: 46vh; display: flex; flex-direction: column; justify-content: flex-end; padding: 92px 40px 34px var(--kant); }
  .li2-topp::before { content: ""; position: absolute; inset: 0 -46% -220px 0; z-index: -1; pointer-events: none; background: linear-gradient(94deg, rgba(4,18,24,.9), rgba(4,18,24,.68) 48%, rgba(4,18,24,0) 95%); -webkit-mask-image: linear-gradient(#000 calc(100% - 300px), transparent); mask-image: linear-gradient(#000 calc(100% - 300px), transparent); transition: opacity .4s; }
  .li2-ord { max-width: 620px; transition: opacity .35s; }
  .li2-sti { display: flex; flex-wrap: wrap; align-items: center; gap: 0 3px; margin: 0 0 6px -7px; font-size: 15px; text-shadow: 0 1px 8px rgba(4,18,24,.8); } .li2-sti span { overflow-wrap: anywhere; }
  .li2-sti a, .li2-sti span { padding-inline: 7px; } .li2-sti a { display: inline-flex; align-items: center; justify-content: center; min-width: 44px; min-height: 44px; text-decoration: none; } .li2-sti a:hover { text-decoration: underline; text-underline-offset: 4px; } .li2-sti i { font-style: normal; opacity: .6; }
  .li2 h1 { font-size: clamp(36px, 4.3vw, 66px); letter-spacing: -.045em; overflow-wrap: anywhere; } .li2 h1.li2-langt { font-size: clamp(30px, 3.1vw, 46px); } .li2 h1 em { font-style: normal; color: var(--glod); }
  .li2 h1 small { display: block; margin-top: .3em; font-size: max(.4em, 19px); font-weight: 500; letter-spacing: -.02em; line-height: 1.2; }
  .li2 .li2-under { margin-top: 14px; font-size: clamp(17px, 1.4vw, 20px); line-height: 1.42; } .li2 .li2-smatt { margin-top: 8px; font-size: 16px; line-height: 1.45; max-width: 38em; color: rgba(246,243,234,.94); }
  .li2-sok { margin-top: 20px; }
  .li2-naer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
  .li2-naer button, .li2-naer select { min-height: 44px; border: 1px solid rgba(246,243,234,.5); border-radius: 12px; background: rgba(6,26,33,.6); color: var(--papir); font-weight: 600; cursor: pointer; } .li2-naer button { padding: 0 16px; } .li2-naer button[hidden] { display: none; }
  .li2-naer select { padding: 0 34px 0 14px; -webkit-appearance: none; appearance: none; background: rgba(6,26,33,.6) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8'%3E%3Cpath d='m1 1 5 5 5-5' fill='none' stroke='%23f6f3ea' stroke-width='2'/%3E%3C/svg%3E") no-repeat right 12px center; } .li2-naer option { color: var(--blekk); background: #fff; }
  .li2-trengs button { background: var(--glod); border-color: var(--glod); color: #2a1804; }
  .li2 .li2-merk { margin-top: 14px; padding: 11px 15px; border-radius: 14px; background: rgba(6,26,33,.78); font-size: 16px; line-height: 1.42; } .li2 .li2-merk a { display: inline-block; padding-block: 11px; margin-block: -11px; font-weight: 600; text-underline-offset: 4px; }

  /* The list, on paper. */
  .li2-papir { position: relative; flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 24px; padding: 30px 40px 64px var(--kant); border-radius: 0 30px 0 0; background: var(--papir); color: var(--blekk); }
  .li2-med-vare { --vare: clamp(150px, 15.5vw, 250px); padding-top: calc(var(--vare) + 28px); } .li2-vare { position: absolute; inset: 0 0 auto; height: var(--vare); border-radius: 0 30px 0 0; overflow: hidden; background: #26211a; } .li2-vare img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: 100% 50%; }
  .li2-vare small { position: absolute; left: var(--kant); bottom: 12px; font-size: 14px; color: rgba(246,243,234,.86); text-shadow: 0 1px 3px rgba(0,0,0,.8); }
  .li2-papir :focus-visible { outline-color: var(--blad); }
  .li2-papir h2 { color: var(--gran); font-size: clamp(26px, 2.5vw, 38px); }
  .li2-filter { display: flex; flex-wrap: wrap; gap: 8px; } .li2-filter[hidden] { display: none; }
  .li2-filter button { display: inline-flex; align-items: center; gap: 7px; min-height: 44px; padding: 0 15px; border: 1px solid #b8c0a2; border-radius: 22px; background: none; color: var(--gran); font-weight: 600; white-space: nowrap; cursor: pointer; } .li2-filter small { font-size: 14px; font-weight: 400; color: var(--dus); }
  .li2-filter button:hover { border-color: var(--gran); } .li2-filter [aria-pressed=true] { background: var(--gran); border-color: var(--gran); color: #fff; } .li2-filter [aria-pressed=true] small { color: #d6e2c4; }
  .li2-lyd { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .li2-rad { border-top: 1px solid var(--strek); } .li2-rad:first-child { border-top: 2px solid var(--gran); } .li2-rad[hidden] { border: 0; }
  .li2-rad a { display: grid; grid-template-columns: 34px minmax(0, 1fr); gap: 0 14px; padding: 18px 12px 18px 0; text-decoration: none; transition: background .2s; } .li2-rad a:hover, .li2-her a { background: linear-gradient(90deg, rgba(232,237,218,0), #e8edda 12%); }
  .li2-nr { width: 30px; height: 30px; margin-top: 1px; border-radius: 50%; background: #e8edda; color: var(--gran); font-style: normal; font-size: 15px; font-weight: 700; line-height: 30px; text-align: center; transition: background .2s; } .li2-paa-kartet .li2-nr { background: var(--glod); color: #2a1804; }
  .li2-tekst > * { display: block; } .li2-tekst b { font-size: 21px; font-weight: 600; line-height: 1.18; letter-spacing: -.02em; color: var(--gran); overflow-wrap: anywhere; } .li2-tekst b span { font-weight: 400; } .li2-rad a:hover b { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 5px; }
  .li2-nar { font-size: 15px; font-weight: 600; color: #7a4a05; }
  .li2-hvor { margin-top: 3px; font-size: 16px; color: var(--dus); } .li2-hvor em { font-style: normal; font-weight: 600; color: #7a4a05; }
  .li2-tekst .li2-om { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin-top: 7px; font-size: 16px; line-height: 1.42; color: #2f3e28; overflow-wrap: anywhere; }
  .li2-tekst .li2-slag { display: flex; flex-wrap: wrap; gap: 0 8px; margin-top: 7px; font-size: 15px; font-weight: 600; color: var(--blad); } .li2-slag span + span::before { content: "·"; margin-right: 8px; color: #6d785f; } .li2-tekst .li2-slag [hidden] { display: none; }
  .li2-flere { width: 100%; min-height: 54px; border: 2px solid var(--gran); border-radius: 15px; background: none; color: var(--gran); font-weight: 600; cursor: pointer; } .li2-flere:hover { background: var(--gran); color: #fff; } .li2-flere[hidden] { display: none; }
  .li2-tomt { padding: 10px 0; font-size: 18px; } .li2-tomt p + p { margin-top: 12px !important; }
  .li2-papir p a, .li2-videre a { display: inline-block; padding-block: 9px; margin-block: -9px; color: var(--blad); font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }
  .ft { position: relative; } /* over the picture, which follows the page to its end */
  .li2 .li2-kilde { margin-top: 12px; font-size: 14.5px; line-height: 1.45; color: var(--dus); }

  /* Ways on: the sales channels and the market networks. */
  .li2-kanaler { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 250px), 1fr)); gap: 12px; }
  .li2-kanaler a { display: flex; flex-direction: column; height: 100%; padding: 20px 22px; border-radius: 20px; background: #fffdf6; box-shadow: 0 0 0 1px #e6e3d2; text-decoration: none; transition: box-shadow .2s, transform .25s; } .li2-kanaler a:hover { box-shadow: 0 0 0 2px var(--blad); transform: translateY(-2px); }
  .li2-kanaler b { font-size: 23px; font-weight: 600; line-height: 1.15; letter-spacing: -.02em; color: var(--gran); } .li2-kanaler span { margin: 8px 0 14px; font-size: 16px; line-height: 1.4; } .li2-kanaler small { margin-top: auto; font-size: 15px; font-weight: 600; color: var(--dus); }
  .li2 .cats-section, .li2 .umb-section { margin: 0; padding: 0; background: none !important; } .li2 .sh { max-width: none !important; margin: 0 0 18px !important; text-align: left; } .li2 .sh-label { display: none; } .li2 .sh-title { font-size: clamp(26px, 2.5vw, 38px); font-weight: 600; letter-spacing: -.03em; line-height: 1.05; color: var(--gran); } .li2 .sh-sub { margin: 8px 0 0; max-width: 40em; font-size: 17px; line-height: 1.45; color: var(--dus); }
  .li2 .cats-grid, .li2 .umb-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 210px), 1fr)); gap: 10px; }
  .li2 .cat-card, .li2 .umb-card { display: block; padding: 17px 19px; border: 0; border-radius: 18px; background: #fffdf6; box-shadow: 0 0 0 1px #e6e3d2; color: var(--blekk); text-align: left; text-decoration: none; transition: box-shadow .2s; } .li2 .cat-card:hover, .li2 .umb-card:hover { box-shadow: 0 0 0 2px var(--blad); }
  .li2 .cat-emoji { display: none; } .li2 .cat-name, .li2 .umb-card-name { font-size: 20px; font-weight: 600; letter-spacing: -.02em; line-height: 1.2; color: var(--gran); } .li2 .cat-count, .li2 .umb-card-meta { margin-top: 5px; font-size: 15px; color: var(--dus); } .li2 .umb-card-badge { display: block; margin-bottom: 6px; font-size: 14px; color: #7a4a05; font-weight: 600; }
  .li2 .umb-section-more, .li2 .v2-browse-links { margin-top: 18px; font-size: 17px; } .li2 .umb-section-more a { display: inline-block; padding-block: 9px; color: var(--blad); font-weight: 600; text-underline-offset: 4px; }

  .li2 .faq { margin: 24px 0 0; padding: 0; } .li2 .faq h2 { margin-bottom: 18px; }
  .li2 .faq-item { padding: 17px 0 19px; border-top: 1px solid var(--strek); } .li2 .faq-item:first-of-type { border-top: 2px solid var(--gran); } .li2 .faq-item h3 { margin: 0; font-size: 19px; font-weight: 600; line-height: 1.25; letter-spacing: -.01em; color: var(--gran); } .li2 .faq-item p { margin-top: 8px; font-size: 17px; line-height: 1.5; color: #36452f; overflow-wrap: anywhere; }

  /* The names and the numbers lie on the map, under the page's words and paper. */
  .li2 .kl-lag { position: absolute; z-index: 0; } .li2 .v3-scene .kl-lag { opacity: 1; }
  .kl-lag > .kl-tall { width: 28px; height: 28px; margin: -44px 0 0 -14px; border-radius: 50% 50% 50% 4px; background: var(--glod); color: #2a1804; font-size: 15px; font-weight: 700; line-height: 28px; text-align: center; } .kl-lag > .kl-her { background: #fff; z-index: 2; }

  /* With a card open, or the map alone, the page's words step back. */
  .kl-med-kort .li2-topp::before { opacity: 0; } .kl-med-kort .li2-ord { opacity: 0; visibility: hidden; transition: opacity .35s, visibility 0s .35s; }
  .kl-i-kartet .li2-delt { visibility: hidden; }

  @media (max-width: 899px) {
    .li2 { --kant: 20px; }
    .li2-delt { display: block; min-height: 0; } .li2-side { pointer-events: none; } .li2-ord > *, .li2-papir { pointer-events: auto; }
    .li2-kart { position: absolute; inset: 0 0 auto; height: 74svh; min-height: 548px; }
    /* The map takes the finger between the page's words, never on them. */
    .li2-ord { position: relative; z-index: 1; } .li2-kart > button { z-index: 2; }
    /* The two buttons of the map on the line of the way back, so all of the map between the words and the paper is free. */
    .li2-kart .v3-stans, .li2-kart .kl-knapp { top: 64px; bottom: auto; } .li2-kart .kl-knapp { left: auto; right: 66px; }
    .li2-kart .v3-stans { right: 14px; justify-content: center; width: 44px; padding: 0; } .li2-kart .v3-stans span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .li2-sti > span, .li2-sti > i, .li2-sti a:not(:last-of-type) { display: none; }
    .li2-topp { min-height: max(74svh, 548px); justify-content: flex-start; padding: 64px 20px 190px; pointer-events: none; }
    .li2-topp::before { inset: 0; -webkit-mask-image: none; mask-image: none; background: linear-gradient(rgba(4,18,24,.84), rgba(4,18,24,.56) 42%, rgba(4,18,24,0) 70%); }
    .li2 h1 { font-size: clamp(31px, 9.2vw, 46px); } .li2 h1.li2-langt { font-size: clamp(26px, 7vw, 34px); } .li2 .li2-under { margin-top: 10px; }
    .li2-sti { margin-bottom: 0; } .li2-sok { margin-top: 14px; }
    .li2-papir { z-index: 1; padding: 22px 20px 56px; border-radius: 24px 24px 0 0; gap: 20px; }
    .li2-med-vare { --vare: 112px; padding-top: calc(var(--vare) + 20px); } .li2-vare { border-radius: 24px 24px 0 0; } .li2-vare small { bottom: 8px; }
    .li2-filter { flex-wrap: nowrap; overflow-x: auto; margin-inline: -20px; padding: 3px 20px; scrollbar-width: none; } .li2-filter::-webkit-scrollbar { display: none; }
    .li2-rad a { grid-template-columns: 30px minmax(0, 1fr); gap: 0 12px; padding: 16px 0; } .li2-tekst b { font-size: 19.5px; }
  }
  /* A phone held sideways: the words to the left, the map to the right of them. */
  @media (max-width: 899px) and (min-aspect-ratio: 1/1) {
    .li2-topp { min-height: 100svh; padding-bottom: 60px; } .li2-topp::before { background: linear-gradient(94deg, rgba(4,18,24,.9), rgba(4,18,24,.66) 50%, rgba(4,18,24,0) 82%); } .li2-ord { max-width: 56%; } .li2-kart { height: 100svh; min-height: 0; }
  }
  @media (prefers-reduced-motion: reduce) { .li2-topp::before, .li2-ord { transition: none; } }
`;
