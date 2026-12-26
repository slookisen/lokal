/**
 * The new top of «For produsenter» (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S3), behind
 * RFB_FOR_PRODUSENTER_V2_ENABLED (services/rfb-nye-forsider-flags.ts), in
 * English behind RFB_ENGELSK_V2_ENABLED too: without the film, and the card
 * itself is in Norwegian, as the assistants get it.
 *
 * It takes the place of the old top and of the three steps in «Oversikt». The
 * menu, every anchor, every question with its answer and the JSON-LD are as
 * before (rfb-for-produsenter.ts builds them).
 *
 * The check is the one on /selger: the same name search, the same route and
 * the same approved texts (rfb-ai-sjekk.ts). Without script, or while the
 * check is switched off, the field is a plain form to /selger. The picture is
 * a still picture from the server; src/kart3d/produsenter.js sets the corn in
 * motion over it, and flies to the farm on the map when a card is shown.
 */
import { kart3dEntryUrl } from "../services/rfb-kart-filer";
import { loftetTopText, rfbPriceAnswer } from "../services/produsentloftet";
import type { DailyConversation } from "../services/rfb-samtale";
import { serializeJsonForScript } from "../services/safe-script-json";
import { SELGER_AI_SJEKK_TEXTS, SELGER_PROFILE_REQUEST_TEXTS } from "./rfb-ai-sjekk";
import { RFB_KART_POINTS_PATH } from "./rfb-kart";
import { filmCss, filmSection } from "./rfb-forklaringsfilm";
import { sidemaalingAddress } from "./rfb-sidemaaling";
import { esc, fill, nyeForsiderCss, picture } from "./rfb-nye-forsider-grunn";
import { adresse, PROFILFORESPORSEL_EN, SJEKK_EN, tekster, type SideLang, type Tekster } from "./rfb-engelske-tekster";

export interface ForProdusenterV2Input {
  /** The page's language; Norwegian when it is left out. */
  lang?: SideLang;
  /** RFB_AI_SJEKK_ENABLED: the check can answer on this page. */
  aiSjekk: boolean;
  /** RFB_PROFILE_REQUESTS_ENABLED: «La oss lage profilen for deg». */
  profileRequests: boolean;
  /** The day's own example, the same as on the front page. */
  conversation: DailyConversation | null;
  contactHref: string;
}

const SELGER = "/selger";
export const SELGER_LOGIN_HREF = "/selger#loginBanner";
const FIND_MATCH_PATH = "/api/marketplace/find-match";
const AI_SJEKK_PATH = "/api/marketplace/agents/{id}/ai-sjekk";

const sources = (B: Tekster["B"]): string => `<p><strong>${esc(B.B13.sporsmal)}</strong> ${esc(B.B13.svar)}</p>`;
const erase = (B: Tekster["B"], contactHref: string): string =>
  `<p><strong>${esc(B.B14.sporsmal)}</strong> <a href="${esc(contactHref)}">${esc(B.B14.lenke)}</a>${esc(B.B14.rest)}</p>`;

/** The top of the page: the check on the picture, the three cards, the film (behind its own switch), the price. */
export function renderForProdusenterV2Top(i: ForProdusenterV2Input): string {
  const lang = i.lang ?? "no";
  const { B, I, K } = tekster(lang);
  const SJEKK = lang === "en" ? SJEKK_EN : SELGER_AI_SJEKK_TEXTS;
  const LAG = lang === "en" ? PROFILFORESPORSEL_EN : SELGER_PROFILE_REQUEST_TEXTS;
  const top = loftetTopText("rfb", lang);
  const [seen, right] = top.steps;
  const script = kart3dEntryUrl("produsenter");
  const forScript = {
    tekst: {
      loading: SJEKK.loading, cardLead: SJEKK.cardLead, cardFailed: SJEKK.cardFailed, noCard: SJEKK.noCard, views: SJEKK.views, aiSearch: SJEKK.aiSearch,
      missingLead: SJEKK.missingLead, missing: SJEKK.missing, notFound: SJEKK.notFound,
      B16: B.B16, K23: K.K23, K24: K.K24,
    },
    adresser: { finn: FIND_MATCH_PATH, sjekk: i.aiSjekk ? adresse(AI_SJEKK_PATH, lang) : null, punkter: adresse(RFB_KART_POINTS_PATH, lang), tredje: script !== null, maaling: sidemaalingAddress() },
  };
  const c = i.conversation;
  const check = `<section class="p2-topp" id="gard" data-p2="sjekk">
      <div class="p2-ord">
        <h1>${esc(B.B1)}</h1>
        <p class="p2-under">${esc(top.body)}</p>
        <form class="v3-form" id="p2-form" action="${SELGER}" method="GET" role="search">
          <label for="p2-q">${esc(SJEKK.lede)}</label>
          <input id="p2-q" type="search" name="agent" autocomplete="off" enterkeyhint="search" maxlength="200" required>
          <button type="submit">${esc(SJEKK.button)}</button>
        </form>
        <p class="p2-melding" id="p2-melding" role="status"></p>
        <p class="p2-ingen" id="p2-ingen" hidden><a class="v3-knapp" href="${SELGER}">${esc(SJEKK.selfRegister)}</a>${i.profileRequests ? `<a href="/lag-profilen" data-lag>${esc(LAG.makeProfile)}</a>` : ""}</p>
        <div class="p2-valg" id="p2-valg" hidden>
          <h2 tabindex="-1">${esc(B.B11)}</h2>
          <ol></ol>
          <p><a href="${SELGER}">${esc(SJEKK.selfRegister)}</a></p>
        </div>
        <div class="p2-trygt">
          <p>${esc(top.price)}</p>
          <p><strong>${esc(B.B12.sporsmal)}</strong> ${esc(B.B12.svar)}</p>
          ${sources(B)}
          ${erase(B, i.contactHref)}
        </div>
      </div>
      <article class="p2-kort" id="p2-kort" aria-labelledby="p2-leder" hidden>
        <h2 id="p2-leder" tabindex="-1"></h2>
        <div class="p2-svar" id="p2-svar"${lang === "en" ? ' lang="nb"' : ""} role="region" aria-labelledby="p2-leder" tabindex="0"></div>
        <p class="p2-tall" id="p2-tall"></p>
        <p id="p2-mangler"></p>
        <p class="p2-eid" data-eid="1">${esc(I.verifisertAvEier)}</p>
        <p class="p2-valgene">
          <a class="v3-knapp" id="p2-ta-over" data-eid="0" href="${SELGER}">${esc(SJEKK.takeOver)}</a>
          <a class="v3-knapp" data-eid="1" href="${SELGER_LOGIN_HREF}">${esc(top.loginButton)}</a>
          <button type="button" id="p2-igjen">${esc(B.B17)}</button>
          <a id="p2-annen" href="${SELGER}" hidden>${esc(SJEKK.selfRegister)}</a>
        </p>
        <p class="p2-gratis" data-eid="0">${esc(SJEKK.free)}</p>
        <div class="p2-smatt" data-eid="0">
          ${sources(B)}
          ${erase(B, i.contactHref)}
        </div>
      </article>
      <button type="button" class="v3-stans" id="p2-stans" hidden><i aria-hidden="true"></i><span>${esc(K.K23)}</span></button>
    </section>`;

  const example = c ? `
          <p class="p2-sporsmal">${esc(fill(B.B2, { vare: c.goods, sted: c.place }))}</p>
          <div class="p2-treff">
            <p>${esc(K.K9)}</p>
            ${c.hits.map((h) => `<a href="${esc(h.path)}"><b translate="no">${esc(h.name)}</b><span>${esc([h.products.join(", "), h.place].filter(Boolean).join(" · "))}</span></a>`).join("\n            ")}
          </div>
          <p class="p2-merknad">${esc(fill(K.K10, { dato: c.date }))}</p>` : "";
  const { B3, B4 } = B;
  const cards = `<section class="p2-tre" id="p2-tre" data-p2="synlig-riktig-solgt">
      <ul>
        <li>
          <h2>${esc(seen.title)}</h2>
          <p>${esc(seen.text)}</p>${example}
        </li>
        <li>
          <h2>${esc(right.title)}</h2>
          <p>${esc(right.text)}</p>
          <div class="p2-eksempel">
            <p>${esc(B3.eksempel)}</p>
            <p><b>${esc(B3.hva)}</b></p>
            <p><s>${esc(B3.fra)}</s> <span class="p2-usynlig">${esc(B3.rettet)}</span></p>
            <p class="p2-ny">${esc(B3.til)}</p>
            <p class="p2-eid">${esc(I.verifisertAvEier)}</p>
          </div>
        </li>
        <li>
          <h2>${esc(top.steps[2].title)}</h2>
          <p>${esc(B.B15)}</p>
          <div class="p2-eksempel">
            <p>${esc(B4.eksempel)}</p>
            <p><b>${esc(B4.hva)}</b></p>
            <ul>${B4.varer.map(([what, howMany]) => `<li><span>${esc(what)}</span> <span>${esc(howMany)}</span></li>`).join("")}</ul>
            <p>${esc(B4.hentes)}</p>
            <p class="p2-bekreft">${esc(B4.knapp)}</p>
          </div>
        </li>
      </ul>
    </section>`;

  return `
  ${script ? `<script type="module" src="${script}"></script>` : ""}
  <div class="v3 p2" id="p2">
    <div class="v3-film" id="p2-film">
      <div class="v3-scene" id="p2-scene" aria-hidden="true">
        ${picture("aker-bred.webp", "aker-hoy.webp", 'fetchpriority="high"')}
        <canvas hidden></canvas>
        <canvas class="p2-kart" hidden></canvas>
        <div class="v3-navn" id="p2-navn" hidden></div>
      </div>
      ${check}
      ${cards}
    </div>
    ${lang === "no" ? filmSection("produsenter") : ""}
    <section class="p2-pris" data-p2="pris">
      <div>
        <h2>${esc(I.nullKroner)}</h2>
        <p>${esc(rfbPriceAnswer(lang))}</p>
      </div>
    </section>
    <script type="application/json" id="p2-tekst">${serializeJsonForScript(forScript)}</script>
  </div>`;
}

/** «Slik tar du over profilen»: stands in «Oversikt» instead of the old three steps and their buttons. */
export function forProdusenterV2Steps(lang: SideLang = "no"): string {
  const { B } = tekster(lang);
  return `
      <h3>${esc(B.B7)}</h3>
      <ol class="p2-steg">${B.steg.map((s) => `
        <li><strong>${esc(s.tittel)}</strong> ${esc(s.tekst)}</li>`).join("")}
      </ol>`;
}

/** The last line of the page: what the pictures are, and whose heights they are drawn from. */
export const forProdusenterV2Credit = (lang: SideLang = "no"): string => `
    <p class="p2-bildene">${esc(tekster(lang).K.K19)} ${esc(tekster(lang).K.K25)}.</p>`;

/** Added after the page's own styles, while the new top is on. */
export const forProdusenterV2Css = (): string => nyeForsiderCss() + P2_CSS + filmCss();

const P2_CSS = `
  .p2 { --glod: #ffd08a; --korn: #fbf4e2; --brun: #2b2110; }
  .p2 .v3-scene { background: linear-gradient(#2d5a78, #c79a8c 44%, #e8b06c 50%, #a8762c 58%, #4a2f12); }
  .p2 .v3-film { overflow: clip; } @supports not (overflow: clip) { .p2 .v3-film { clip-path: inset(0); } } /* the picture ends with the cards */
  .p2 .v3-scene .p2-kart, .p2 .v3-scene:not(.p2-paa-kartet) .v3-navn { opacity: 0; }
  .p2 .p2-paa-kartet .p2-kart { opacity: 1; }
  .p2-usynlig { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .p2 [hidden] { display: none !important; }

  /* 1. The check, on the corn. */
  .p2-topp { position: relative; min-height: 100vh; min-height: 100svh; display: flex; flex-direction: column; justify-content: center; padding: 88px var(--kant) 72px; }
  .p2-topp::before { content: ""; position: absolute; inset: 0; z-index: -1; pointer-events: none; background: linear-gradient(98deg, rgba(14,28,42,.84), rgba(14,28,42,.62) 38%, rgba(14,28,42,0) 68%); }
  .p2-ord { width: min(620px, 100%); }
  .p2-topp h1 { font-size: clamp(38px, min(6vw, 11vh), 88px); letter-spacing: -.042em; line-height: .96; }
  .p2-under { font-size: clamp(17px, 1.4vw, 21px); margin-top: 18px !important; max-width: 540px; }
  .p2 .v3-form { flex-wrap: wrap; position: relative; margin-top: 58px; background: var(--korn); }
  .p2 .v3-form label { position: absolute; left: 0; bottom: calc(100% + 10px); font-weight: 600; font-size: 17px; line-height: 1.25; }
  .p2 .v3-form input { flex: 1 1 0; color: var(--brun); }
  .p2 [aria-busy=true] button { opacity: .6; }
  .p2-melding { font-weight: 600; font-size: 18px; line-height: 1.35; }
  .p2-melding:not(:empty) { margin-top: 14px; padding: 13px 17px; border-radius: 14px; background: rgba(14,28,42,.86); max-width: 560px; }
  .p2-ingen { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 20px; margin-top: 12px !important; }
  .p2-ingen a:not(.v3-knapp), .p2-valg p a, #p2-annen { display: inline-flex; align-items: center; min-height: 44px; font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }
  .p2 .v3-knapp { background: var(--korn); color: var(--gran) !important; } .p2 .v3-knapp:hover { background: #fff; }
  .p2-valg { margin-top: 14px; padding: 18px 20px 8px; border-radius: 20px; background: var(--korn); color: var(--brun); max-width: 560px; --glod: #2D5016; }
  .p2-valg h2 { font-size: 22px; line-height: 1.2; letter-spacing: -.02em; color: var(--gran); }
  .p2-valg h2:focus-visible, .p2-kort h2:focus-visible { outline: 0; }
  .p2-valg ol { margin-top: 10px !important; }
  .p2-valg button { display: flex; justify-content: space-between; align-items: center; gap: 4px 16px; width: 100%; min-height: 50px; padding: 8px 0; border: 0; border-top: 1px solid #dfd3b8; background: none; color: inherit; text-align: left; cursor: pointer; }
  .p2-valg button b { font-weight: 600; line-height: 1.25; overflow-wrap: anywhere; } .p2-valg button:hover b { text-decoration: underline; text-underline-offset: 4px; }
  .p2-valg button span { color: #5b4f39; font-size: 16px; text-align: right; }
  .p2-valg p { border-top: 1px solid #dfd3b8; }
  .p2-trygt { margin-top: 16px; padding: 14px 17px; border-radius: 16px; background: rgba(14,28,42,.74); font-size: 15.5px; line-height: 1.42; max-width: 560px; }
  .p2-trygt p + p { margin-top: 5px; }
  .p2-trygt p:first-child { font-weight: 600; font-size: 17px; }
  .p2-trygt a, .p2-smatt a { font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }

  /* The card: what an assistant is given. */
  .p2-kort { width: min(500px, 100%); padding: clamp(20px, 2.2vw, 30px); border-radius: 24px; background: var(--korn); color: var(--brun); box-shadow: 0 40px 100px -36px rgba(0,8,14,.85); --glod: #2D5016; animation: p2-opp .7s cubic-bezier(.2,.8,.2,1); }
  @keyframes p2-opp { from { opacity: 0; transform: translateY(32px); } }
  .p2-kort h2 { font-size: 18px; line-height: 1.3; letter-spacing: -.01em; color: #7a4b12; }
  .p2-svar { margin-top: 12px; padding: 14px 18px 16px; border-radius: 14px; background: #fff; border: 1px solid #dfd3b8; max-height: min(44vh, 400px); overflow: auto; font-size: 16px; overflow-wrap: anywhere; }
  .p2-svar h3 { font-size: 26px; font-weight: 600; letter-spacing: -.025em; line-height: 1.1; color: var(--gran); margin: 0 0 6px; }
  .p2-svar h4 { font-size: 16px; font-weight: 600; margin: 14px 0 3px; color: var(--gran); }
  .p2-svar li { padding-left: 15px; position: relative; } .p2-svar li::before { content: ""; position: absolute; left: 0; top: .62em; width: 6px; height: 6px; border-radius: 50%; background: #d9a03f; }
  .p2-svar a { text-decoration: underline; text-underline-offset: 3px; }
  .p2-svar .p2-fot { margin-top: 14px; font-size: 14.5px; color: #5b4f39; }
  .p2-kort > p { margin-top: 12px; }
  .p2 .p2-tall { font-size: 15px; color: #5b4f39; }
  .p2-eid { display: flex; align-items: center; gap: 9px; font-weight: 600; }
  .p2-eid::before { content: ""; width: 22px; height: 22px; border-radius: 50%; background: #2D5016 url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='m6.500 12.400 3.700 3.700 7.300-7.800' fill='none' stroke='%23fff' stroke-width='2.600' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"); }
  .p2-valgene { display: flex; flex-wrap: wrap; gap: 10px; }
  .p2-kort .v3-knapp { background: #2D5016; color: #fff !important; } .p2-kort .v3-knapp:hover { background: #1a3d0a; }
  .p2-valgene button { min-height: 52px; padding: 0 22px; border: 0; border-radius: 14px; background: #efe0bd; color: var(--brun); font-weight: 600; cursor: pointer; } .p2-valgene button:hover { background: #e6d3a6; }
  .p2-kort .p2-gratis { margin-top: 8px; font-size: 15.5px; }
  .p2-smatt { margin-top: 14px; padding-top: 12px; border-top: 1px solid #dfd3b8; font-size: 15px; line-height: 1.42; color: #4d4230; }
  .p2-smatt p + p { margin-top: 4px; }
  .p2-har-kort .p2-ord { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .p2-har-kort .p2-ord > :not(h1) { display: none; }
  .p2-har-kort::before { opacity: 0; }
  /* The card can be higher than the screen: the stop button stays at the foot of the first screen, or above the card. */
  .p2-har-kort .v3-stans { top: calc(100vh - 68px); top: calc(100svh - 68px); bottom: auto; }

  /* 2. Synlig, riktig, solgt: at dusk, further into the field. */
  .p2-tre { position: relative; padding: clamp(56px, 9vh, 110px) var(--kant) clamp(72px, 12vh, 150px); }
  .p2-tre > ul { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: clamp(14px, 1.6vw, 24px); }
  .p2-tre > ul > li { padding: clamp(22px, 2.2vw, 32px); border-radius: 24px; background: var(--korn); color: var(--brun); --glod: #2D5016; }
  .p2-tre h2 { font-size: clamp(38px, 4.4vw, 64px); letter-spacing: -.045em; line-height: .95; color: var(--gran); }
  .p2-tre h2 + p { margin-top: 12px; }
  .p2-sporsmal { width: fit-content; margin: 22px 0 0 auto !important; padding: 11px 16px; border-radius: 17px 17px 5px 17px; background: #ffb45e; font-weight: 600; }
  .p2-treff { margin-top: 10px; padding: 14px 15px 15px; border-radius: 17px 17px 17px 5px; background: #e6eddb; font-size: 16px; }
  .p2-treff a { display: block; margin-top: 8px; padding: 9px 13px; border-radius: 11px; background: var(--korn); text-decoration: none; } .p2-treff a:hover b { text-decoration: underline; text-underline-offset: 4px; }
  .p2-treff b { display: block; line-height: 1.25; } .p2-treff span { font-size: 15px; color: #46553e; }
  .p2-merknad { margin-top: 9px !important; font-size: 14.5px; color: #5b4f39; }
  .p2-eksempel { margin-top: 22px; padding: 16px 18px 18px; border-radius: 17px; background: #fff; border: 1px solid #dfd3b8; font-size: 16.5px; }
  .p2-eksempel p:first-child { font-size: 15px; font-weight: 600; color: #7a4b12; }
  .p2-eksempel b { font-size: 21px; font-weight: 600; letter-spacing: -.02em; }
  .p2-eksempel s { color: #6c5f45; font-size: 18px; } .p2-eksempel p:has(s) { margin-top: 10px; }
  .p2-ny { font-size: 28px; font-weight: 600; letter-spacing: -.03em; line-height: 1.15; }
  .p2-eksempel .p2-eid { margin-top: 14px; padding-top: 14px; border-top: 1px solid #dfd3b8; }
  .p2-eksempel ul { margin: 10px 0 12px; } .p2-eksempel li { display: flex; justify-content: space-between; gap: 12px; padding: 8px 0; border-top: 1px solid #dfd3b8; }
  .p2-bekreft { margin-top: 14px !important; padding: 12px; border-radius: 12px; background: #2D5016; color: #fff; text-align: center; font-weight: 600; }

  /* 3. The price */
  .p2-pris { position: relative; padding: clamp(48px, 7vw, 96px) var(--kant); background: #1a3d0a; }
  .p2-pris div { display: flex; flex-wrap: wrap; align-items: center; gap: 18px clamp(32px, 6vw, 96px); }
  .p2-pris h2 { font-size: clamp(96px, 17vw, 250px); line-height: .8; letter-spacing: -.07em; color: #ffcf7e; white-space: nowrap; }
  .p2-pris p { flex: 1 1 380px; max-width: 36em; font-size: clamp(17px, 1.4vw, 20px); }

  /* The rest of the page is today's, in the same typeface. */
  @media (pointer: coarse) { .p2-side .fp-menu ul { padding-block: 3px; } .p2-side .fp-menu a { padding-block: 11px; } } /* room for a finger, in a bar as low as before */
  .p2-side .fp-menu, .p2-side .fp-main { font-family: Familjen, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .p2-side .fp-main { padding-bottom: 24px; } .p2-side .fp-sec h2, .p2-side .fp-closing h2 { font-weight: 600; font-size: clamp(1.6rem, 3vw, 2.2rem); letter-spacing: -.03em; color: #1a3d0a; }
  .p2-side .fp-sec p, .p2-side .fp-sec li, .p2-side .fp-qa summary { font-size: 1.05rem; } .p2-side .fp-qa summary, .p2-side .fp-sec h3 { font-weight: 600; }
  .p2-side .fp-sec .p2-steg { list-style: none; counter-reset: steg; margin: 14px 0 22px; }
  .p2-side .p2-steg li { counter-increment: steg; position: relative; padding: 14px 0 14px 52px; border-top: 2px solid #d9a03f; }
  .p2-side .p2-steg li::before { content: counter(steg); position: absolute; left: 2px; top: 10px; font-size: 1.7rem; font-weight: 600; color: #1a3d0a; }
  .p2-side .p2-steg strong { display: block; font-weight: 600; font-size: 1.2rem; color: #1a3d0a; }
  .p2-side .fp-main :is(p, li) > a:not([class]) { text-decoration: underline; text-underline-offset: 3px; } .p2-side .fp-pilot-note { color: #4a5548; }
  .p2-bildene { max-width: calc(68ch + 32px); margin: 0 auto; padding: 10px 16px 36px; font-size: .95rem; line-height: 1.5; color: #46553e; }

  .nav-links { margin-left: auto; } .nav-login { margin-left: 22px; color: #f6f3ea; font-weight: 600; white-space: nowrap; display: inline-flex; align-items: center; min-height: 44px; font-size: .9rem; } .nav-login:hover { color: #ffd08a; }

  @media (max-width: 899px) {
    .p2 { font-size: 16.5px; }
    .p2-topp { justify-content: flex-start; padding: 76px 20px 76px; }
    .p2-topp::before { background: linear-gradient(rgba(14,28,42,.8), rgba(14,28,42,.6) 60%, rgba(14,28,42,.1) 92%); }
    .p2-topp h1 { font-size: clamp(36px, min(11.6vw, 11vh), 60px); }
    .p2-under { margin-top: 12px !important; font-size: 17px; }
    .p2 .v3-form { margin-top: 60px; } .p2 .v3-form label { font-size: 16.5px; } .p2 .v3-form button { padding: 0 20px; }
    .p2-trygt { margin-top: 14px; font-size: 15px; }
    .p2-tre { padding: 32px 16px 72px; } .p2-tre > ul { grid-template-columns: minmax(0, 1fr); }
    .p2-pris { padding-inline: 20px; }
  }
  @media (min-width: 769px) and (max-width: 1040px) { .nav-links > a.nav-cta { display: none; } } /* it leads here, and «Logg inn» needs the room */
  @media (max-width: 768px) { .nav-menu-btn { margin-left: auto; } .nav-login { margin-left: 14px; } }
  @media (max-width: 389px) { nav.nav { padding-inline: 16px; } .nav-logo { font-size: 1.02rem; } .nav-menu-btn { padding-inline: 10px; } .nav-login { margin-left: 11px; } }
  @media (max-width: 339px) { nav.nav { padding-inline: 11px; } .nav-login { margin-left: 8px; } }
  @media (max-width: 359px) { .p2 .v3-form label { font-size: 15.5px; } }
  /* The card on a phone held upright: the farm on the map above it. */
  @media (max-width: 899px) and (max-aspect-ratio: 1/1) {
    .p2-har-kort { padding-top: 34vh; padding-top: 34svh; }
    .p2-har-kort .v3-stans { top: calc(34vh - 52px); top: calc(34svh - 52px); }
    .p2-svar { max-height: 34vh; max-height: 34svh; }
    .p2-har-kort .p2-kort { margin-inline: -4px; width: auto; }
  }
`;
