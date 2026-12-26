/**
 * The card a light on the map opens, and «Utforsk kartet» (A2A dev-request
 * 2026-12-24-rfb-nye-undersider-kart-og-profiler, S1), on Rett fra Bonden's
 * front page for buyers, behind RFB_KARTKORT_ENABLED
 * (services/rfb-nye-forsider-flags.ts).
 *
 * The page works without them: every producer is reached from the search, and
 * the 3D map with its card comes from a script (src/kart3d/kartlag.js,
 * utforsk.js). This file holds what the server adds: the button, the words the
 * script is handed, and the styles. With the switch off all three are empty,
 * and the page is as it was.
 */
import { isRfbKartkortEnabled } from "../services/rfb-nye-forsider-flags";
import { groundUrl } from "../services/rfb-terreng";
import { esc } from "./rfb-nye-forsider-grunn";
import { noProductMatchText, outsideNorwayText } from "../services/rfb-search-reading";
import { adresse, tekster, type SideLang } from "./rfb-engelske-tekster";
import { RFB_KART_CARD_PATH } from "./rfb-kart";

/** The way to the whole map; the script shows it once the map is there. */
export function kartkortButton(lang: SideLang = "no"): string {
  return isRfbKartkortEnabled() ? `<button type="button" class="kl-knapp" id="v3-utforsk" hidden>${esc(tekster(lang).KART.utforsk)}</button>
      ` : "";
}

/**
 * For the page's data to its script; empty while the switch is off. `searchButton`: the text on the page's own search
 * button. `kinds`: the kinds of goods, key and name, as the page writes them.
 */
export function kartkortForScript(searchButton: string, kinds: Array<{ key: string; label: string }>, lang: SideLang = "no"): { kortet?: unknown } {
  if (!isRfbKartkortEnabled()) return {};
  const { KART, I } = tekster(lang);
  return {
    kortet: {
      adresse: adresse(RFB_KART_CARD_PATH, lang),
      bakke: groundUrl() ?? undefined, // the map goes closer to a farm where there is ground for it
      tekst: { ...KART, verifisert: I.verifisertAvEier, sok: searchButton, kategorier: Object.fromEntries(kinds.map((k) => [k.key, k.label])) },
    },
  };
}

/** Who made the ground close to the farms, after the credit for the country's; empty while the page does not show it. */
export const groundCredit = (lang: SideLang = "no"): string => (isRfbKartkortEnabled() && groundUrl() ? ` ${esc(tekster(lang).P.bakken)}.` : "");

/** The sentence over the hits of a search on the map (src/kart3d/ord.js), as on the front page. */
export function searchSentences(lang: SideLang = "no"): Record<string, string> {
  const { K, I } = tekster(lang);
  return {
    K3: K.K3, K3_uten_vare: K.K3_uten_vare, K3_uten_sted: K.K3_uten_sted, K21: K.K21, deg: K.deg,
    utenforNorge: outsideNorwayText("{sted}", lang), ingenVare: noProductMatchText(["{ord}"], lang),
    trengerPosisjon: I.trengerPosisjon, ingenResultater: I.ingenResultater,
  };
}

export const kartkortCss = (): string => (isRfbKartkortEnabled() ? LAG_CSS + KARTKORT_CSS : "");
/** For a page whose own map has names or numbers on it, with or without the card. */
export const kartlagCss = (): string => LAG_CSS + (isRfbKartkortEnabled() ? KARTKORT_CSS : "");

/** What lies on the map: the names of places and producers, and the numbers of a list. */
const LAG_CSS = `
  .kl-lag { --papir: #f6f3ea; --glod: #ffb45e; font: 400 17px/1.5 Familjen, system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--papir); }
  .kl-lag { position: fixed; inset: 0; z-index: 38; overflow: hidden; pointer-events: none; }
  .kl-lag > * { position: absolute; left: 0; top: 0; opacity: 0; transition: opacity .3s; white-space: nowrap; }
  .kl-lag > .kl-paa { opacity: 1; }
  .kl-navn { padding-bottom: 5px; color: #fff; font-size: 15px; font-weight: 600; line-height: 1.15; text-shadow: 0 0 3px rgba(4,18,24,.9), 0 1px 9px rgba(4,18,24,.95), 0 0 20px rgba(4,18,24,.7); }
  .kl-sted { font-size: 16px; letter-spacing: .01em; color: #fbeeda; }
  .kl-valgt { font-size: 16.5px; color: var(--glod); }
  @media (prefers-reduced-motion: reduce) { .kl-lag > * { transition: none; } }
`;

/** The card, the names and the whole-window map lie in <body>, outside the page's <main>, so they bring their own colours. */
const KARTKORT_CSS = `
  .kl-lag, .kl-kort, .kl-utforsk { --papir: #f6f3ea; --glod: #ffb45e; --gran: #1a3d0a; --blad: #2D5016; --blekk: #16280f; --dus: #46553e; font: 400 17px/1.5 Familjen, system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--papir); }
  .kl-kort *, .kl-utforsk *, .kl-kort, .kl-utforsk { box-sizing: border-box; }
  .kl-kort h2, .kl-kort p, .kl-utforsk p { margin: 0; }
  .kl-kort button, .kl-utforsk button, .kl-utforsk input { font: inherit; }
  .kl-kort :focus-visible { outline: 3px solid var(--blad); outline-offset: 2px; border-radius: 8px; }
  .kl-utforsk :focus-visible { outline: 3px solid var(--glod); outline-offset: 3px; border-radius: 8px; }

  .kl-knapp { position: absolute; right: calc(var(--kant) + 188px); bottom: 24px; min-height: 44px; padding: 0 17px; border: 0; border-radius: 12px; background: rgba(6,26,33,.78); color: var(--papir); font-weight: 600 !important; cursor: pointer; }
  .kl-knapp:hover { background: var(--glod); color: #2a1804; }
  .kl-knapp[hidden] { display: none; }
  .kl-over-lys, .kl-over-lys * { cursor: pointer !important; }
  /* Two quick taps on the map are two taps: Safari would move the page to what was tapped. Two fingers still make it larger. */
  #finn, [data-kart] { touch-action: manipulation; -webkit-tap-highlight-color: transparent; }

  /* With a card open it is the land that counts: the page's words step back. */
  .v3-sok::before { transition: opacity .4s; } #finn > * { transition: opacity .35s; }
  .kl-med-kort .v3-sok::before { opacity: 0; } .kl-med-kort #finn > * { opacity: 0; visibility: hidden; transition: opacity .35s, visibility 0s .35s; }
  body:has(.kl-kort) #pwa-install-btn { visibility: hidden !important; } /* alone: a browser that does not know :has drops the whole rule */
  .kl-hjorne #pwa-install-btn, .kl-med-kort #pwa-install-btn, .kl-i-kartet #pwa-install-btn { visibility: hidden !important; }

  .kl-lysnavn { padding: 8px 13px; border-radius: 12px; background: rgba(6,26,33,.92); color: #fff; font-weight: 600; line-height: 1.2; max-width: calc(100vw - 16px); overflow: hidden; text-overflow: ellipsis; }
  .kl-lysnavn small { display: block; font-weight: 400; font-size: 14px; }

  .kl-kort { position: fixed; z-index: 45; left: var(--kx, 50%); bottom: var(--ky, 20%); /* it grows upwards: the buttons stay under the mouse */ width: 348px; --mest: calc(100vh - 90px - var(--ky, 20vh)); max-height: var(--mest); min-height: min(var(--kh, 0px), var(--mest)); overflow: auto; overscroll-behavior: contain; display: flex; flex-direction: column; padding: 22px; border-radius: 24px; background: var(--papir); color: var(--blekk); box-shadow: 0 34px 80px -26px rgba(0,10,15,.85); animation: kl-inn .42s cubic-bezier(.2,.9,.25,1); }
  @keyframes kl-inn { from { opacity: 0; transform: translateY(18px) scale(.97); } }
  .kl-uten-kart { left: auto; right: 24px; top: 88px; bottom: auto; } .kl-uten-kart .kl-bla { display: none; }
  .kl-kort h2 { padding-right: 38px; font-size: 27px; font-weight: 600; line-height: 1.06; letter-spacing: -.03em; color: var(--gran); overflow-wrap: anywhere; text-wrap: balance; }
  .kl-kort h2:focus { outline: 0; }
  .kl-hvor { margin-top: 5px !important; color: var(--dus); font-size: 16px; }
  .kl-hvor em { color: #7a4a05; font-style: normal; font-weight: 600; }
  .kl-varer { flex: none; min-height: calc(2.84em + 14px); margin-top: 13px !important; padding-top: 13px; border-top: 1px solid #d9d8c6; font-size: 16px; line-height: 1.42; overflow-wrap: anywhere; }
  .kl-varer[hidden] { display: none; }
  .kl-profil { display: flex; align-items: center; justify-content: center; flex: none; min-height: 50px; margin-top: auto; border-radius: 14px; background: var(--blad); color: #fff; font-weight: 600; text-decoration: none; }
  .kl-profil:hover { background: var(--gran); color: #fff; text-decoration: none; }
  .kl-hvor:has(+ [hidden]), .kl-varer { margin-bottom: 16px !important; }
  .kl-bla { display: flex; flex: none; gap: 8px; margin-top: 8px; }
  .kl-bla button { flex: 1; display: flex; align-items: center; justify-content: center; gap: 11px; min-height: 50px; padding: 0 10px; border: 0; border-radius: 14px; background: #e4ead5; color: var(--gran); font-weight: 600; cursor: pointer; touch-action: manipulation; }
  .kl-bla button:hover { background: #d5dfc1; }
  .kl-bla button:first-child::before, .kl-bla button:last-child::after { content: ""; width: 9px; height: 9px; border: solid; border-width: 2.4px 2.4px 0 0; rotate: 45deg; } .kl-bla button:first-child::before { rotate: -135deg; }
  .kl-lukk { position: absolute; right: 10px; top: 10px; width: 44px; height: 44px; border: 0; border-radius: 12px; background: none; cursor: pointer; }
  .kl-lukk:hover { background: #e8edda; }
  .kl-lukk::before, .kl-lukk::after { content: ""; position: absolute; left: 13px; top: 21px; width: 18px; height: 2.4px; border-radius: 2px; background: var(--gran); rotate: 45deg; }
  .kl-lukk::after { rotate: -45deg; }

  /* The map alone, over the whole window. */
  .kl-i-kartet { overflow: hidden; }
  .kl-i-kartet nav.nav, .kl-i-kartet .ft, .kl-i-kartet .v3 > :not(.v3-film), .kl-i-kartet .v3-film > section { visibility: hidden; }
  .kl-utforsk { position: fixed; inset: 0; z-index: 40; touch-action: pinch-zoom; -webkit-tap-highlight-color: transparent; cursor: grab; user-select: none; -webkit-user-select: none; animation: kl-tone .4s; }
  @keyframes kl-tone { from { opacity: 0; } }
  .kl-drar { cursor: grabbing; }
  .kl-utforsk::before { content: ""; position: absolute; inset: 0; pointer-events: none; background: linear-gradient(rgba(4,18,24,.66), rgba(4,18,24,0) 24%); }
  .kl-utforsk > * { position: absolute; touch-action: pinch-zoom; } /* a finger on a button does not move the page behind; two make the text larger */
  .kl-utforsk > .kl-flate { inset: 0; touch-action: none; }
  /* Made larger with two fingers, to read: now the fingers move the window, as on any page. */
  .kl-storre, .kl-storre > *, .kl-uten-kart { touch-action: auto !important; overscroll-behavior: auto !important; }
  .kl-utforsk:focus { outline: 0; }
  .kl-utforsk .kl-kort { position: fixed; cursor: auto; user-select: text; -webkit-user-select: text; } .kl-utforsk .kl-kort :focus-visible { outline-color: var(--blad); }
  .kl-treff { left: 20px; top: 150px; width: min(340px, calc(100vw - 40px)); max-height: calc(100vh - 260px); overflow: auto; overscroll-behavior: contain; touch-action: pan-y pinch-zoom; margin: 0; padding: 8px; border-radius: 18px; background: rgba(6,26,33,.94); list-style: none; opacity: 0; pointer-events: none; }
  .kl-treff:focus-within { opacity: 1; pointer-events: auto; }
  .kl-treff[hidden] { display: none; }
  .kl-treff button { display: flex; justify-content: space-between; align-items: center; gap: 12px; width: 100%; min-height: 44px; padding: 6px 10px; border: 0; border-radius: 10px; background: none; color: var(--papir); font-weight: 600; text-align: left; } .kl-treff small { font-size: 14px; font-weight: 400; }
  .kl-linje { left: 20px; right: 20px; top: 16px; display: flex; align-items: center; gap: 12px; }
  .kl-sok { flex: 1; min-width: 0; display: flex; gap: 8px; max-width: 460px; padding: 6px; border-radius: 18px; background: var(--papir); box-shadow: 0 22px 54px -22px rgba(0,12,18,.7); }
  .kl-sok:focus-within { outline: 3px solid var(--glod); outline-offset: 3px; }
  .kl-sok input { flex: 1; min-width: 0; min-height: 48px; padding: 0 14px; border: 0; background: none; color: var(--blekk); font-size: 18px; outline: 0 !important; -webkit-appearance: none; appearance: none; text-overflow: ellipsis; }
  .kl-sok input::placeholder { color: #55634f; opacity: 1; }
  .kl-sok input::-webkit-search-cancel-button { display: none; }
  .kl-sok button { min-height: 48px; padding: 0 24px; border: 0; border-radius: 13px; background: var(--blad); color: #fff; font-weight: 600; cursor: pointer; }
  .kl-sok button:hover { background: var(--gran); }
  .kl-ut { margin-left: auto; min-height: 60px; padding: 0 20px; border: 0; border-radius: 18px; background: var(--papir); color: var(--gran); font-weight: 600; cursor: pointer; }
  .kl-ut:hover { background: #fff; }
  .kl-slag { left: 0; right: 0; top: 88px; display: flex; gap: 8px; overflow-x: auto; overscroll-behavior: contain; touch-action: pan-x pinch-zoom; padding: 5px 20px; scrollbar-width: none; }
  .kl-slag::-webkit-scrollbar { display: none; }
  .kl-slag button { display: inline-flex; align-items: center; gap: 7px; min-height: 44px; padding: 0 15px; border: 1px solid rgba(246,243,234,.4); border-radius: 22px; background: rgba(6,26,33,.74); color: var(--papir); font-weight: 600; white-space: nowrap; cursor: pointer; }
  .kl-slag small { font-size: 14px; font-weight: 400; color: rgba(246,243,234,.85); }
  .kl-slag button:hover { border-color: var(--papir); }
  .kl-slag [aria-pressed=true] { background: var(--glod); border-color: var(--glod); color: #2a1804; } .kl-slag [aria-pressed=true] small { color: #4a2d08; }
  .kl-zoom { right: 20px; bottom: calc(24px + env(safe-area-inset-bottom)); display: grid; gap: 6px; }
  .kl-zoom button { width: 50px; height: 50px; padding: 0; border: 0; border-radius: 14px; background: rgba(6,26,33,.8); color: var(--papir); font-size: 26px; line-height: 1; cursor: pointer; }
  .kl-zoom button:hover { background: var(--glod); color: #2a1804; }
  .kl-hint { left: 20px; bottom: calc(28px + env(safe-area-inset-bottom)); max-width: 20em; font-size: 16px; line-height: 1.35; text-shadow: 0 1px 8px rgba(4,18,24,.95); pointer-events: none; transition: opacity .6s; }
  .kl-borte { opacity: 0; }

  @media (max-width: 899px) {
    .kl-knapp { left: 16px; right: auto; bottom: 16px; }
    .kl-kort { left: 8px; right: 8px; top: auto; bottom: calc(8px + env(safe-area-inset-bottom)); width: auto; --mest: 62vh; padding: 18px 20px; } .kl-kort h2 { font-size: 25px; } .kl-lukk { top: 7px; right: 7px; }
    .kl-linje { left: 12px; right: 12px; top: 12px; gap: 8px; } .kl-sok button { padding: 0 16px; } .kl-ut { padding: 0 15px; }
    .kl-varer { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin-bottom: 13px !important; } .kl-varer[hidden] { display: none; }
    .kl-slag { top: 80px; padding-inline: 12px; }
    .kl-zoom { right: 12px; } .kl-hint { left: 14px; max-width: 15em; }
    .kl-med-kort .kl-hint, .kl-med-kort .kl-zoom { visibility: hidden; }
  }
  /* A phone held sideways, or a low window: the card to the right, the map to the left. */
  @media (max-width: 899px) and (min-aspect-ratio: 1/1), (min-width: 900px) and (max-height: 520px) {
    .kl-kort { left: auto; right: 12px; top: auto; bottom: calc(8px + env(safe-area-inset-bottom)); width: 340px; --mest: calc(100vh - 24px); padding: 15px 18px 10px; border-radius: 20px; } .kl-kort h2 { font-size: 23px; } .kl-kort .kl-hvor { margin-top: 2px !important; } .kl-kort .kl-varer { min-height: 0; margin-block: 9px 11px !important; padding-top: 9px; } .kl-kort .kl-profil { min-height: 46px; } .kl-kort .kl-bla { margin-top: 6px; } .kl-bla button { min-height: 46px; } .kl-lukk { top: 4px; right: 6px; }
    .kl-med-kort .kl-hint, .kl-med-kort .kl-zoom { visibility: hidden; }
  }
  @media (max-width: 359px) { .kl-knapp { left: 10px; padding: 0 11px; font-size: 16px !important; } .v3-stans { right: 10px; padding-inline: 10px; } }
  @media (max-width: 389px) { .kl-sok { gap: 2px; } .kl-sok input { padding: 0 8px; font-size: 16px; } .kl-sok button { padding: 0 13px; } }
  @media (prefers-reduced-motion: reduce) { .kl-kort, .kl-utforsk, .kl-hint, .v3-sok::before, #finn > * { animation: none; transition: none; } }
`;
