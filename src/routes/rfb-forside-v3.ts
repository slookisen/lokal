/**
 * Rett fra Bonden's front page for buyers (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S2), behind
 * RFB_FORSIDE_V3_ENABLED (services/rfb-nye-forsider-flags.ts), in English
 * behind RFB_ENGELSK_V2_ENABLED too (without the film: it speaks Norwegian).
 *
 * Top to bottom: the search on the map, the promise, the conversation with an
 * assistant, the table with the goods, the film (behind its own switch,
 * rfb-forklaringsfilm.ts), six producers, the band for producers, questions
 * and answers. The first three stand on one picture of Norway: a
 * still picture from the server, and the 3D map over it once the page is ready
 * (src/kart3d/forside.js), where a light can open the producer's card (behind
 * its own switch, rfb-kartkort.ts). Everything a visitor or a machine reads is in this
 * HTML and visible without script; the form then goes to /sok.
 *
 * This file holds markup and styles. routes/seo.ts collects the data; the new
 * words are in rfb-nye-forsider-tekster.ts.
 */
import { kart3dEntryUrl } from "../services/rfb-kart-filer";
import type { DailyConversation } from "../services/rfb-samtale";
import { serializeJsonForScript } from "../services/safe-script-json";
import { noProductMatchText, outsideNorwayText } from "../services/rfb-search-reading";
import { rfbForsideV2Text, v2PeriodText, type RfbForsideV2Input, type V2Producer } from "./rfb-forside-v2";
import { RFB_KART_POINTS_PATH, RFB_KART_SEARCH_PATH } from "./rfb-kart";
import { filmCss, filmSection } from "./rfb-forklaringsfilm";
import { groundCredit, kartkortButton, kartkortCss, kartkortForScript } from "./rfb-kartkort";
import { sidemaalingAddress } from "./rfb-sidemaaling";
import { esc, fill, hitGoods, num, nyeForsiderCss, picture } from "./rfb-nye-forsider-grunn";
import { adresse, tekster, type SideLang } from "./rfb-engelske-tekster";

export interface GoodsCount {
  /** CATEGORY_MAP's key, e.g. «dairy». */
  key: string;
  label: string;
  query: string;
  count: number;
}

export interface RfbForsideV3Input {
  /** The page's language; Norwegian when it is left out. */
  lang?: SideLang;
  heroTitleHtml: string;
  heroSub: string;
  searchAction: string;
  searchAria: string;
  searchButton: string;
  producers: number;
  places: number;
  ai: RfbForsideV2Input["ai"];
  slikTellerViHref: string;
  slikRangererViHref: string;
  conversation: DailyConversation | null;
  samtalerHref: string;
  chatgptUrl: string;
  claudeUrl: string;
  goods: GoodsCount[];
  featured: V2Producer[];
  verifiedHref: string;
  selgerHref: string;
  /** Links to the page for each kind of goods, or "" (RFB_VARELENKER_ENABLED). */
  goodsLinksHtml?: string;
  faqHtml: string;
}

/**
 * Where the goods lie in the two pictures of the table, as shares of the picture's width and height. `at`: how far
 * along the label its point is (0.5 is the middle). `under`: the label hangs under the point. The rest stand in a row.
 */
interface Spot { x: number; y: number; at?: number; under?: true }
const ON_THE_TABLE: Readonly<Record<string, { wide: Spot; tall: Spot }>> = {
  bread: { wide: { x: 0.265, y: 0.335 }, tall: { x: 0.39, y: 0.464, at: 0.62 } },
  dairy: { wide: { x: 0.625, y: 0.31 }, tall: { x: 0.5, y: 0.353 } },
  eggs: { wide: { x: 0.527, y: 0.495 }, tall: { x: 0.765, y: 0.604 } },
  berries: { wide: { x: 0.729, y: 0.64 }, tall: { x: 0.34, y: 0.618 } },
  honey: { wide: { x: 0.872, y: 0.395, at: 0.8 }, tall: { x: 0.795, y: 0.474, at: 0.7 } },
  fruit: { wide: { x: 0.855, y: 0.74, at: 0.8, under: true }, tall: { x: 0.745, y: 0.735 } },
  vegetables: { wide: { x: 0.306, y: 0.612 }, tall: { x: 0.375, y: 0.727, at: 0.6 } },
};
const spotStyle = ({ wide, tall }: { wide: Spot; tall: Spot }): string =>
  [["b", wide], ["h", tall]].map(([k, v]) => { const p = v as Spot; return `--${k}x:${p.x};--${k}y:${p.y};--${k}a:${p.at ?? 0.5};--${k}o:${p.under ? 0 : 1}`; }).join(";");

function goodsLink(g: GoodsCount, lang: SideLang): string {
  return `<a href="${adresse("/sok", lang)}?q=${encodeURIComponent(g.query)}" data-sok="${esc(g.query)}"><span>${esc(g.label)} <small>(${num(g.count, lang)})</small></span></a>`;
}

export function renderRfbForsideV3(i: RfbForsideV3Input): string {
  const lang = i.lang ?? "no";
  const { K, I } = tekster(lang);
  const T = rfbForsideV2Text(lang);
  const numbers = [
    `<strong>${esc(T.numbersProducers(num(i.producers, lang)))}</strong>`,
    esc(T.numbersPlaces(num(i.places, lang))),
    ...(i.ai ? [esc(T.numbersAi(i.ai.valueText, v2PeriodText(lang, i.ai.since, i.ai.sinceLabel)))] : []),
  ].join(" &middot; ");
  const c = i.conversation;
  const script = kart3dEntryUrl("forside");
  const forScript = {
    tekst: {
      K3: K.K3, K3_uten_vare: K.K3_uten_vare, K3_uten_sted: K.K3_uten_sted, K4: K.K4, K20: K.K20, K21: K.K21, K23: K.K23, K24: K.K24, deg: K.deg,
      utenforNorge: outsideNorwayText("{sted}", lang), ingenVare: noProductMatchText(["{ord}"], lang),
      trengerPosisjon: I.trengerPosisjon, ingenResultater: I.ingenResultater,
      henter: T.locating, avslaatt: T.denied,
    },
    adresser: { sok: adresse(RFB_KART_SEARCH_PATH, lang), punkter: adresse(RFB_KART_POINTS_PATH, lang), kart: script !== null, maaling: sidemaalingAddress() },
    samtale: c ? { lat: c.lat, lng: c.lng, ids: c.hits.map((h) => h.id) } : null,
    ...kartkortForScript(i.searchButton, i.goods, lang),
  };

  const search = `<section class="v3-sok" id="finn" data-v3="sok">
      <div class="v3-ord">
        <h1>${i.heroTitleHtml}</h1>
        <p class="v3-under">${esc(i.heroSub)}</p>
        <form class="v3-form" id="v3-form" action="${esc(i.searchAction)}" method="GET" role="search">
          <input type="search" name="q" placeholder="${esc(K.K2)}" aria-label="${esc(i.searchAria)}" autocomplete="off" enterkeyhint="search" maxlength="200">
          <button type="submit">${esc(i.searchButton)}</button>
        </form>
        <div class="v3-naer" id="v3-naer">
          <button type="button"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7Zm0 9.6A2.6 2.6 0 1 1 12 6.4a2.6 2.6 0 0 1 0 5.2Z" fill="currentColor"/></svg><span>${esc(T.nearMe)}</span></button>
          <label for="v3-radius">${esc(T.within)}</label>
          <select id="v3-radius" aria-label="${esc(T.radiusAria)}">${[10, 25, 30, 50, 100].map((km) => `<option value="${km}"${km === 30 ? " selected" : ""}>${km} km</option>`).join("")}</select>
        </div>
        <p class="v3-lyd" id="v3-lyd" role="status"></p>
        <div class="v3-svar" id="v3-svar" hidden>
          <p class="v3-setning" id="v3-setning" tabindex="-1"></p>
          <ol id="v3-treff"></ol>
          <p class="v3-svar-valg"><a id="v3-alle" href="${esc(i.searchAction)}">${esc(K.K22)}</a><button type="button" id="v3-nullstill">${esc(K.K5)}</button></p>
        </div>
        <div class="v3-tall" data-v3="tall">
          <p>${esc(K.K1)}</p>
          <p>${numbers} <a href="${esc(i.slikTellerViHref)}">${esc(T.numbersLink)}</a></p>
        </div>
      </div>
      ${kartkortButton(lang)}<button type="button" class="v3-stans" id="v3-stans" hidden><i aria-hidden="true"></i><span>${esc(K.K23)}</span></button>
    </section>`;

  const promise = `<section class="v3-loftet" id="loftet" data-v3="loftet">
      <div>
        <h2>${esc(I.ingenKanBetale)}</h2>
        <p>${esc(K.K11)}</p>
        <a class="v3-knapp" href="${esc(i.slikRangererViHref)}">${esc(I.slikRangererVi)}</a>
      </div>
    </section>`;

  const answer = c ? `
          <p class="v3-boble v3-du" id="v3-sporsmal">${esc(fill(K.K7, { vare: c.goods, sted: c.place }))}</p>
          <p class="v3-leter" aria-hidden="true"><i></i><i></i><i></i><span>${esc(K.K8)}</span></p>
          <div class="v3-boble v3-hun">
            <p>${esc(K.K9)}</p>
            ${c.hits.map((h) => `<a href="${esc(h.path)}"><b translate="no">${esc(h.name)}</b><span>${hitGoods(h)}</span></a>`).join("\n            ")}
          </div>
          <p class="v3-merknad">${esc(fill(K.K10, { dato: c.date }))} <a href="${esc(i.samtalerHref)}">${esc(T.questionAll)}</a></p>` : `
          <p class="v3-merknad"><a href="${esc(i.samtalerHref)}">${esc(T.questionAll)}</a></p>`;
  const conversation = `<section class="v3-samtale" id="samtale" data-v3="samtale">
      <div class="v3-prat">
        <h2>${esc(K.K6)}</h2>
        <div class="v3-bobler">${answer}
        </div>
      </div>
      <ul class="v3-veier">
        <li><a href="${esc(i.chatgptUrl)}" target="_blank" rel="noopener"><b translate="no">ChatGPT</b><span>${esc(K.K16)}</span></a></li>
        <li><a href="${esc(i.claudeUrl)}" target="_blank" rel="noopener"><b translate="no">Claude</b><span>${esc(K.K17)}</span></a></li>
      </ul>
    </section>`;

  // From left to right, so the Tab key walks along the table.
  const onTable = i.goods.filter((g) => ON_THE_TABLE[g.key]).sort((a, b) => ON_THE_TABLE[a.key].wide.x - ON_THE_TABLE[b.key].wide.x);
  const beside = i.goods.filter((g) => !ON_THE_TABLE[g.key]);
  const table = `<section class="v3-bord" id="bordet" data-v3="kategorier">
      <div class="v3-bilde">
        ${picture("bord-bred.webp", "bord-hoy.webp", 'loading="lazy" decoding="async"')}
        <ul aria-label="${esc(T.categoriesLabel)}">
          ${onTable.map((g) => `<li style="${spotStyle(ON_THE_TABLE[g.key])}">${goodsLink(g, lang)}</li>`).join("\n          ")}
        </ul>
      </div>
      <h2>${esc(I.tilBordet)}</h2>
      ${beside.length ? `<ul class="v3-ved-siden" aria-label="${esc(T.categoriesLabel)}">${beside.map((g) => `<li>${goodsLink(g, lang)}</li>`).join("")}</ul>` : ""}
    </section>`;

  const producers = i.featured.length ? `<section class="v3-hvem" data-v3="produsenter">
        <h2>${esc(K.K14)}</h2>
        <p>${esc(T.producersSub)}</p>
        <ul>
          ${i.featured.map((p) => `<li><a href="${esc(p.href)}"><b translate="no">${esc(p.name)}</b><span>${esc([p.city, p.categoryLabel].filter(Boolean).join(" · "))}</span></a></li>`).join("\n          ")}
        </ul>
        <p><a href="${esc(i.verifiedHref)}">${esc(T.producersAll)}</a></p>
      </section>` : "";

  const band = i.ai ? T.bandWithNumber(i.ai.valueText, v2PeriodText(lang, i.ai.since, i.ai.sinceLabel)) : T.bandWithoutNumber;
  return `
  ${script ? `<script type="module" src="${script}"></script>` : ""}
  <noscript><style>.v3-naer{display:none!important}</style></noscript>
  <main class="v3" id="v3">
    <div class="v3-film">
      <div class="v3-scene" id="v3-scene" aria-hidden="true">
        ${picture("norge-bred.webp", "norge-hoy.webp", 'fetchpriority="high"')}
        <canvas hidden></canvas>
        <div id="v3-merker"></div>
      </div>
      ${search}
      ${promise}
      ${conversation}
    </div>
    ${table}
    ${lang === "no" ? filmSection("kjopere") : ""}
    <div class="v3-lyst">
      ${producers}
      <section class="v3-selger" data-v3="produsentband">
        <div>
          <h2>${esc(T.bandHeading)}</h2>
          <p>${esc(band)}</p>
        </div>
        <a class="v3-knapp" href="${esc(i.selgerHref)}">${esc(T.bandButton)}</a>
      </section>
      ${i.goodsLinksHtml ?? ""}
      ${i.faqHtml}
      <p class="v3-bildene">${esc(K.K19)} ${esc(K.K25)}.${groundCredit(lang)}</p>
    </div>
    <script type="application/json" id="v3-tekst">${serializeJsonForScript(forScript)}</script>
  </main>`;
}

/** Added after the shell's own styles, on this page only. */
export const rfbForsideV3Css = (lang: SideLang = "no"): string => nyeForsiderCss() + V3_CSS + filmCss() + kartkortCss() + (lang === "en" ? V3_CSS_EN : "");

/** The question in the field is longer in English: on a phone the button stands under it, until a search has filled it. */
const V3_CSS_EN = `
  @media (max-width: 439px) {
    .v3:not(.v3-har-svar) #v3-form { flex-wrap: wrap; } .v3:not(.v3-har-svar) #v3-form input { flex-basis: 100%; } .v3:not(.v3-har-svar) #v3-form button { flex: 1; }
  }
  @media (max-width: 359px) { #v3-form input { font-size: 18px; } }
`;

const V3_CSS = `
  #v3-merker b { position: absolute; left: -14px; top: -44px; width: 28px; height: 28px; border-radius: 50% 50% 50% 4px; background: var(--glod); color: #2a1804; font-weight: 700; font-size: 15px; line-height: 28px; text-align: center; opacity: 0; transition: opacity .4s; }
  #v3-merker b.v3-paa { opacity: 1; }
  .v3-peker { cursor: pointer; }

  /* 1. The search */
  .v3-sok { position: relative; min-height: 100vh; min-height: 100svh; display: flex; align-items: center; padding: 88px var(--kant) 56px; }
  .v3-sok::before { content: ""; position: absolute; inset: 0; z-index: -1; pointer-events: none; background: linear-gradient(96deg, rgba(6,26,33,.86), rgba(6,26,33,.66) 34%, rgba(6,26,33,0) 62%); }
  .v3-ord { width: min(600px, 100%); }
  .v3-sok h1 { font-size: clamp(38px, min(6vw, 11.5vh), 92px); letter-spacing: -.042em; line-height: .96; }
  .v3-sok h1 em { font-style: normal; color: var(--glod); }
  .v3-under { font-size: clamp(17px, 1.4vw, 21px); margin-top: 18px !important; max-width: 520px; }
  [aria-busy=true] .v3-form button { opacity: .6; }
  .v3-naer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; margin-top: 14px; }
  .v3-naer[hidden] { display: none; }
  .v3-naer button, .v3-naer select { min-height: 44px; border: 1px solid rgba(246,243,234,.5); border-radius: 12px; background: rgba(6,26,33,.6); color: var(--papir); cursor: pointer; }
  .v3-naer button { display: inline-flex; align-items: center; gap: 8px; padding: 0 16px; font-weight: 600; }
  .v3-naer select { padding: 0 30px 0 12px; -webkit-appearance: none; appearance: none; background: rgba(6,26,33,.6) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8'%3E%3Cpath d='m1 1 5 5 5-5' fill='none' stroke='%23f6f3ea' stroke-width='2'/%3E%3C/svg%3E") no-repeat right 11px center; }
  .v3-naer option { color: #16280f; background: #fff; }
  .v3-naer.v3-trengs button { background: var(--glod); color: #2a1804; border-color: var(--glod); }
  .v3-tall { margin-top: 26px; font-size: 16px; }
  .v3-tall p + p { margin-top: 6px; }
  .v3-tall a { font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }
  /* After a search the heading gives way to the hits. */
  .v3-svar { margin-top: 18px; padding: 18px 20px 8px; border-radius: 20px; background: rgba(6,26,33,.86); max-width: 560px; }
  .v3-svar[hidden] { display: none; }
  .v3-lyd { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .v3-setning { font-size: 20px; font-weight: 600; line-height: 1.25; letter-spacing: -.01em; }
  .v3-svar ol { margin-top: 10px !important; }
  .v3-svar ol[hidden], .v3 #v3-alle[hidden] { display: none; }
  .v3-svar li a { display: grid; grid-template-columns: 26px 1fr auto; gap: 0 12px; align-items: center; min-height: 52px; padding: 8px 0; border-top: 1px solid rgba(246,243,234,.2); text-decoration: none; }
  .v3-svar li i { font-style: normal; width: 26px; height: 26px; border-radius: 50%; font-size: 15px; font-weight: 700; line-height: 26px; text-align: center; }
  .v3-svar li i:not(:empty) { background: var(--glod); color: #2a1804; }
  .v3-svar li i:empty::before { content: ""; display: block; width: 8px; height: 8px; margin: 9px; border-radius: 50%; background: var(--glod); }
  .v3-svar li b { font-weight: 600; line-height: 1.25; overflow-wrap: anywhere; }
  .v3-svar li a:hover b { text-decoration: underline; text-underline-offset: 4px; }
  .v3-svar li span { font-size: 15px; text-align: right; }
  .v3-svar-valg { display: flex; flex-wrap: wrap; gap: 0 22px; border-top: 1px solid rgba(246,243,234,.2); }
  .v3-svar-valg a, .v3-svar-valg button { display: inline-flex; align-items: center; min-height: 48px; padding: 0; border: 0; background: none; color: inherit; font-weight: 600; text-decoration: underline; text-underline-offset: 4px; cursor: pointer; }
  .v3-har-svar .v3-sok h1 { font-size: 22px; letter-spacing: -.02em; }
  .v3-har-svar .v3-under, .v3-har-svar .v3-tall { display: none; }
  .v3-har-svar .v3-form { margin-top: 14px; }

  /* 2. The promise: morning mist over the land, dark words on it. */
  .v3-loftet { position: relative; min-height: 100vh; min-height: 100svh; display: flex; align-items: center; padding: 96px var(--kant); color: #0d2b33; }
  .v3-loftet::before { content: ""; position: absolute; inset: 0; z-index: -1; background: linear-gradient(rgba(233,239,226,0), rgba(233,239,226,.86) 16%, rgba(233,239,226,.86) 78%, rgba(233,239,226,0)); }
  .v3-loftet h2 { font-size: clamp(40px, min(7vw, 14vh), 108px); line-height: .95; letter-spacing: -.042em; max-width: 12em; }
  .v3-loftet p { font-size: clamp(18px, 1.6vw, 24px); line-height: 1.42; max-width: 31em; margin: 24px 0 28px; }

  /* 3. The conversation, by night. */
  .v3-samtale { position: relative; min-height: 100vh; min-height: 100svh; display: flex; flex-direction: column; justify-content: center; gap: 28px; padding: 96px var(--kant) 72px; }
  .v3-samtale::before { content: ""; position: absolute; inset: 0; z-index: -1; background: linear-gradient(96deg, rgba(6,26,33,.86), rgba(6,26,33,.7) 38%, rgba(6,26,33,0) 66%), linear-gradient(rgba(6,26,33,0), rgba(6,26,33,.5) 14%, rgba(6,26,33,.5) 80%, #061a21); }
  .v3-prat { width: min(540px, 100%); }
  .v3-samtale h2 { font-size: clamp(34px, min(4.4vw, 8vh), 66px); }
  .v3-bobler { margin-top: 24px; display: flex; flex-direction: column; align-items: flex-start; }
  .v3-boble { border-radius: 20px; max-width: 100%; }
  .v3-du { align-self: flex-end; padding: 13px 19px; background: var(--glod); color: #2a1804; font-weight: 600; border-bottom-right-radius: 5px; min-height: 52px; }
  .v3-leter { display: none; align-items: center; gap: 6px; margin: 14px 0 !important; font-size: 16px; }
  .v3-leter i { width: 8px; height: 8px; border-radius: 50%; background: var(--glod); animation: v3-hopp 1.1s infinite ease-in-out; }
  .v3-leter i:nth-child(2) { animation-delay: .14s; } .v3-leter i:nth-child(3) { animation-delay: .28s; } .v3-leter span { margin-left: 8px; }
  @keyframes v3-hopp { 0%, 60%, 100% { transform: none; } 30% { transform: translateY(-6px); } }
  .v3-hun { width: 100%; margin-top: 14px; padding: 17px 18px 18px; background: var(--papir); color: #16280f; border-bottom-left-radius: 5px; }
  .v3-hun a { display: block; margin-top: 10px; padding: 11px 15px; border-radius: 12px; background: #e6eddb; text-decoration: none; }
  .v3-hun a:hover b { text-decoration: underline; text-underline-offset: 4px; }
  .v3-hun b { display: block; font-size: 18px; line-height: 1.25; } .v3-hun span { font-size: 16px; color: #36452f; }
  .v3-merknad { margin-top: 14px !important; font-size: 15px; }
  @media (pointer: coarse) { .v3-tall a, .v3-merknad a, .fq-more a { position: relative; } .v3-tall a::after, .v3-merknad a::after, .fq-more a::after { content: ""; position: absolute; inset: -12px -6px; } } /* room for a finger, and nothing moves */
  .v3-merknad a { font-weight: 600; text-decoration: underline; text-underline-offset: 4px; white-space: nowrap; }
  .v3-veier { display: flex; flex-wrap: wrap; gap: 12px; width: min(540px, 100%); }
  .v3-veier li { flex: 1 1 230px; }
  .v3-veier a { display: block; height: 100%; padding: 14px 18px; border-radius: 16px; background: rgba(6,26,33,.78); border: 1px solid rgba(246,243,234,.42); text-decoration: none; }
  .v3-veier a:hover { border-color: var(--glod); }
  .v3-veier b { display: block; font-size: 20px; letter-spacing: -.015em; } .v3-veier span { font-size: 16px; }
  /* While it plays (forside.js adds these classes only then). */
  .v3-spiller .v3-du, .v3-spiller .v3-hun, .v3-spiller .v3-merknad { opacity: 0; transform: translateY(14px); }
  .v3-spiller .v3-boble, .v3-spiller .v3-merknad { transition: opacity .5s, transform .7s cubic-bezier(.2,.9,.2,1); }
  .v3-spiller .v3-leter { display: flex; position: absolute; opacity: 0; margin-top: 70px !important; transition: opacity .4s; }
  .v3-spiller.v3-skriver .v3-du, .v3-spiller.v3-svart .v3-hun, .v3-spiller.v3-svart .v3-merknad { opacity: 1; transform: none; }
  .v3-spiller.v3-spurt:not(.v3-svart) .v3-leter { opacity: 1; }

  /* 4. The table */
  .v3-bord { position: relative; height: 100vh; height: 100svh; min-height: 540px; max-height: 1180px; overflow: hidden; container-type: size; background: #2a1a0c; }
  .v3-bilde { position: absolute; left: 50%; top: 50%; translate: -50% -50%; width: max(100vw, 177.78vh); width: max(100cqw, 177.78cqh); aspect-ratio: 16 / 9; }
  .v3-bilde img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .v3-bilde::before { content: ""; position: absolute; inset: 0; z-index: 1; pointer-events: none; background: linear-gradient(rgba(24,13,4,.78), rgba(24,13,4,.5) 24%, rgba(24,13,4,0) 42%, rgba(24,13,4,0) 74%, rgba(24,13,4,.6)); }
  .v3-bord h2 { position: absolute; z-index: 2; left: var(--kant); right: 24px; top: clamp(76px, 10vh, 120px); max-width: 13em; font-size: clamp(34px, min(4.6vw, 9vh), 72px); letter-spacing: -.036em; }
  .v3-bilde li { --a: var(--ba); --o: var(--bo); position: absolute; z-index: 2; left: min(var(--bx) * 100%, 50% + 50vw - 38px); top: calc(var(--by) * 100%); } /* on a squarer window the picture is wider than it */
  .v3-bilde a { display: block; position: relative; translate: calc(var(--a) * -100%) calc(var(--o) * -100%); padding-block: calc((1 - var(--o)) * 14px) calc(var(--o) * 14px); text-decoration: none; }
  .v3-bilde a::after { content: ""; position: absolute; left: calc(var(--a) * 100%); top: calc(var(--o) * 100%); width: 12px; height: 12px; margin: -8px 0 0 -6px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 6px rgba(255,255,255,.28); }
  .v3-bord a span { display: flex; align-items: center; min-height: 44px; padding: 0 14px; border-radius: 12px; background: rgba(28,16,6,.82); color: #fff; font-weight: 600; white-space: nowrap; }
  .v3-bord a small { font-size: 15px; font-weight: 400; margin-left: 5px; }
  .v3-bord a:hover span, .v3-bord a:focus-visible span { background: var(--papir); color: #2a1804; }
  .v3-ved-siden { position: absolute; z-index: 2; left: var(--kant); right: 24px; bottom: 28px; display: flex; flex-wrap: wrap; gap: 8px; }
  .v3-ved-siden a { text-decoration: none; }
  /* Only the labels take a click. The heading, the row and the boxes round the labels lie over other labels. */
  .v3-bord h2, .v3-ved-siden, .v3-bilde li { pointer-events: none; }
  .v3-bord a { pointer-events: auto; }

  /* 5-7. In daylight. */
  .v3-lyst { background: var(--eng); color: #1a2b14; --glod: #2D5016; }
  .v3-lyst > * { padding-inline: var(--kant); }
  .v3-lyst h2 { color: var(--gran); font-size: clamp(30px, 3.6vw, 52px); }
  .v3-hvem { padding-block: clamp(56px, 8vw, 104px) clamp(40px, 5vw, 64px); }
  .v3-hvem > p { margin-top: 14px; max-width: 34em; color: #36452f; }
  .v3-hvem > p a { display: inline-block; padding-block: 9px; color: #2D5016; font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }
  .v3-hvem ul { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0 40px; margin-top: 26px; }
  .v3-hvem li a { display: block; padding: 15px 0; border-top: 2px solid #cbd7bd; text-decoration: none; height: 100%; }
  .v3-hvem li b { display: block; font-size: 19px; line-height: 1.25; color: var(--gran); } .v3-hvem li a:hover b { text-decoration: underline; text-underline-offset: 4px; }
  .v3-hvem li span { color: #46553e; font-size: 16px; }
  .v3-lyst .v3-selger { margin-inline: var(--kant); padding: clamp(26px, 4vw, 44px); }
  .v3-selger { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 22px 40px; border-radius: 24px; background: #1a3d0a; color: #f6f3ea; }
  .v3-selger h2 { color: #f6f3ea; font-size: clamp(28px, 3vw, 42px); }
  .v3-selger p { margin-top: 12px; max-width: 34em; }
  .v3-selger div { flex: 1 1 420px; }
  .v3-selger .v3-knapp { background: var(--papir); color: #1a3d0a !important; } .v3-selger .v3-knapp:hover { background: #fff; }
  .v3-selger :focus-visible { outline-color: #ffb45e; }
  .v3-lyst .fq-sec { background: none; scroll-margin-top: 24px; padding-block: clamp(48px, 6vw, 80px) 20px; }
  .v3-lyst .fq-sec .sh { text-align: left; margin-bottom: 20px; } .v3-lyst .fq-sec .sh-title { font-size: clamp(30px, 3.6vw, 52px); font-weight: 600; letter-spacing: -.03em; color: var(--gran); }
  .v3-lyst .fq-grid { max-width: none; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); }
  .v3-lyst .fq-qa p { font-size: 1rem; max-width: 44em; }
  .v3-bildene { padding-block: 18px 30px; font-size: 15px; color: #46553e; }

  @media (min-width: 900px) and (prefers-reduced-motion: no-preference) {
    @supports (animation-timeline: view()) {
      /* Timed by the section: the picture's own view() would be measured inside it, and stand still. The labels move with
         the picture, and all is at rest when the table fills the window. */
      .v3-bord { view-timeline: --v3-bord; }
      .v3-bilde { animation: v3-naermere linear both; animation-timeline: --v3-bord; }
      @keyframes v3-naermere { from { transform: scale(1.12); } 45%, to { transform: none; } }
      .v3-rolig .v3-bilde { animation: none; }
    }
  }
  .v3-rolig .v3-leter i { animation: none; }

  @media (max-width: 899px) {
    .v3 { font-size: 16.5px; }
    .v3-sok { align-items: flex-start; padding: 76px 20px 84px; }
    .v3-sok::before { background: linear-gradient(rgba(6,26,33,.8), rgba(6,26,33,.62) 52%, rgba(6,26,33,0) 74%); }
    .v3-sok h1 { font-size: clamp(36px, min(11.6vw, 11vh), 60px); }
    .v3-under { margin-top: 12px !important; font-size: 17px; }
    .v3-form { margin-top: 18px; } .v3-form button { padding: 0 20px; }
    .v3-naer { gap: 8px; } .v3-naer button { padding: 0 14px 0 12px; gap: 6px; }
    .v3-tall { margin-top: 16px; font-size: 15.5px; }
    .v3-loftet, .v3-samtale { padding-inline: 20px; }
    .v3-loftet { min-height: 78vh; min-height: 78svh; padding-block: 90px; }
    .v3-samtale { justify-content: flex-start; padding-block: 72px 44px; gap: 18px; }
    .v3-samtale::before { background: linear-gradient(rgba(6,26,33,0), rgba(6,26,33,.74) 9%, rgba(6,26,33,.66) 84%, #061a21); }
    .v3-bobler { margin-top: 18px; }
    .v3-veier { flex-direction: column; gap: 8px; } .v3-veier li { flex: none; }
    .v3-veier a { padding: 11px 16px; }
    .v3-bord h2 { left: 20px; right: 20px; } .v3-ved-siden { left: 20px; right: 20px; bottom: 22px; }
    .v3-hvem ul { grid-template-columns: minmax(0, 1fr); }
    .v3-hvem li a { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 14px; align-items: baseline; padding: 13px 0; border-top-width: 1px; }
    .v3-hvem li b { font-size: 17px; } .v3-hvem li span { font-size: 15px; text-align: right; }
    .v3-har-svar .v3-sok { padding-bottom: 76px; }
    .v3-har-svar .v3-sok h1 { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .v3-har-svar .v3-form { margin-top: 0; }
    .v3-har-svar .v3-svar { margin-top: 12px; padding: 15px 16px 4px; }
    .v3-setning { font-size: 18px; }
  }
  /* The hits on a phone held upright: the field on top, the map in the middle, the list under it. */
  @media (max-width: 899px) and (max-aspect-ratio: 1/1) {
    .v3-har-svar .v3-svar { margin-top: 32vh; margin-top: 32svh; }
    .v3-har-svar .v3-sok::before { background: linear-gradient(rgba(6,26,33,.7), rgba(6,26,33,0) 26%); }
  }
  /* A phone held sideways: the words to the left, the map to the right. */
  @media (max-width: 899px) and (min-aspect-ratio: 1/1) {
    .v3-sok::before { background: linear-gradient(96deg, rgba(6,26,33,.86), rgba(6,26,33,.66) 44%, rgba(6,26,33,0) 74%); }
    .v3-har-svar .v3-ord { width: min(480px, 100%); }
  }
  @media (max-width: 899px) and (max-height: 700px) and (max-aspect-ratio: 1/1) {
    .v3-sok::before { background: linear-gradient(rgba(6,26,33,.8), rgba(6,26,33,.7) 78%, rgba(6,26,33,0)); }
    .v3-bord h2 { top: 64px; font-size: 28px; }
  }
  /* The row for «near me» stays one line on the narrowest phones; the list says «innenfor» to a screen reader. */
  @media (max-width: 389px) { .v3-naer label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); } }
  /* Without the map there is nothing to leave room for. */
  .v3-har-svar .v3-scene:not(.v3-3d) ~ .v3-sok .v3-svar { margin-top: 16px; }
  @media (max-aspect-ratio: 4/5) {
    /* So high that the cheese's label is under the heading and the fruit's over the row, on short phones and on wide screens standing on end. */
    .v3-bord { min-height: max(416px + 64vw, 110px + 102vw); }
    .v3-bilde { width: max(100vw, 46.15vh); width: max(100cqw, 46.15cqh); aspect-ratio: 6 / 13; }
    .v3-bilde li { --a: var(--ha); --o: var(--ho); left: calc(var(--hx) * 100%); top: calc(var(--hy) * 100%); }
    .v3-bord a span { padding: 0 11px; font-size: 15.5px; } .v3-bord a small { font-size: 14px; margin-left: 4px; }
  }
  @media (max-width: 899px) and (min-aspect-ratio: 4/5) { .v3-under, .v3-tall p:first-child { display: none; } }
  /* The heading over the table: one line in a window wider than it is high, and smaller in a low one, clear of the labels under it. */
  @media (min-width: 900px), (min-aspect-ratio: 1/1) { .v3-bord h2 { max-width: none; } }
  @media (max-width: 899px) and (min-aspect-ratio: 1/1) { .v3-bord h2 { top: 64px; } }
  @media (min-width: 900px) and (max-height: 760px) { .v3-bord h2 { top: 64px; font-size: min(4.6vw, 8vh); } }
  @media (min-width: 900px) and (min-aspect-ratio: 21/10) { .v3-bord h2 { top: 64px; font-size: min(3.6vw, 50px); } }
`;
