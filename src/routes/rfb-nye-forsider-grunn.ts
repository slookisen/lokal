/**
 * What Rett fra Bonden's two new pages share (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter): the typeface, the
 * colours, the menu on the picture, the picture behind the top with the 3D
 * drawing over it, the field and the buttons. The buyers' page is
 * rfb-forside-v3.ts, the producers' is rfb-for-produsenter-v2.ts.
 */
import { kart3dEntryUrl } from "../services/rfb-kart-filer";

export const esc = (s: unknown): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
export const fill = (text: string, values: Record<string, string | number>): string =>
  text.replace(/\{(\w+)\}/g, (all, key: string) => (key in values ? String(values[key]) : all));
/** Goods by name; one that is in Norwegian on a page that is not says so. */
const namedGoods = (names: string[], nb: string[] = []): string => names.map((n) => (nb.includes(n) ? `<span lang="nb">${esc(n)}</span>` : esc(n))).join(", ");
/** What stands under a producer's name in the conversation: the goods, and the place. */
export const hitGoods = (h: { products: string[]; productsNb?: string[]; place: string }): string => [namedGoods(h.products, h.productsNb), esc(h.place)].filter(Boolean).join(" · ");
export const num = (n: number, lang: string = "no"): string => n.toLocaleString(lang === "en" ? "en-GB" : "nb-NO");

/** The browser needs the picture that fits: tall on a phone held upright, wide otherwise. */
export const TALL = "(max-aspect-ratio: 4/5)";

export function picture(wide: string, tall: string, attributes: string): string {
  const [b, h] = [kart3dEntryUrl(wide), kart3dEntryUrl(tall)];
  if (!b || !h) return "";
  return `<picture><source media="${TALL}" srcset="${h}"><img src="${b}" alt="" ${attributes}></picture>`;
}

/** For <head>: the typeface. The first picture stands at the top of the page, so the browser finds it at once itself. */
export function nyeForsiderPreloads(): string {
  const font = kart3dEntryUrl("familjen.woff2");
  return font ? `<link rel="preload" href="${font}" as="font" type="font/woff2" crossorigin>\n  ` : "";
}

/** Added after the shell's own styles, before the page's. */
export function nyeForsiderCss(): string {
  const font = kart3dEntryUrl("familjen.woff2");
  return (font ? `
  @font-face { font-family: Familjen; src: url(${font}) format("woff2"); font-weight: 400 700; font-display: swap; }` : "") + GRUNN_CSS;
}

const GRUNN_CSS = `
  .nav, .ft, .v3 { --kant: max(24px, calc((100% - 1280px) / 2)); }
  .v3 { --natt: #061a21; --kveld: rgba(6,26,33,.78); --papir: #f6f3ea; --glod: #ffb45e; --eng: #f2f5ea; --gran: #1a3d0a; --skrift: Familjen, system-ui, -apple-system, "Segoe UI", sans-serif;
    display: block; font-family: var(--skrift); font-size: 17px; line-height: 1.5; color: var(--papir); background: var(--natt); }
  .v3 *, .v3 *::before, .v3 *::after { box-sizing: border-box; }
  .v3 h1, .v3 h2 { font-weight: 600; letter-spacing: -.03em; line-height: 1.02; text-wrap: balance; margin: 0; }
  .v3 p { margin: 0; text-wrap: pretty; }
  .v3 ul, .v3 ol { list-style: none; margin: 0; padding: 0; }
  .v3 a { color: inherit; }
  .v3 button, .v3 input, .v3 select { font: inherit; }
  .v3 :focus-visible { outline: 3px solid var(--glod); outline-offset: 3px; border-radius: 8px; }
  .v3-knapp { display: inline-flex; align-items: center; justify-content: center; min-height: 52px; padding: 0 26px; border-radius: 14px; background: #0d2b33; color: #fff !important; font-weight: 600; text-decoration: none; }
  .v3-knapp:hover { background: #154451; text-decoration: none; }

  /* The menu lies on the picture. */
  nav.nav { background: rgba(6,26,33,.8); border-bottom: 0; padding-inline: var(--kant); }
  .ft { position: relative; padding-inline: var(--kant); } /* over the picture, which on a short page is higher than what covers it */
  .ft-inner { max-width: none; } .ft .ft-col h4, .ft .ft-bottom { color: #a8a8a8; opacity: 1; }
  .nav-logo, .nav-logo:hover { color: #f6f3ea; }
  @media (pointer: coarse) { .nav-logo { min-height: 44px; } .ft-col a { margin: 0; padding-block: 11px; } } /* room for a finger */
  @media (min-width: 769px) {
    .nav-links > a:not(.nav-cta), .lang-switch > button { color: #f6f3ea; }
    .nav-links > a:not(.nav-cta):hover { color: #ffb45e; }
    .lang-switch > button { border-color: rgba(246,243,234,.4); }
    .lang-switch > button:hover { background: rgba(246,243,234,.14); }
  }
  /* Without script the phone menu stands open on the dark bar. */
  @media (max-width: 768px) and (scripting: none) { nav.nav .nav-links > a:not(.nav-cta), nav.nav .lang-switch > button { color: #f6f3ea; } }
  .nav-logo, .nav-links > a { white-space: nowrap; }
  @media (min-width: 769px) and (max-width: 1010px) {
    nav.nav { padding-inline: 16px; } .nav-logo { font-size: 1.05rem; } .nav-links { gap: 10px; } .nav-links > a { font-size: .8rem; } .nav-links > a.nav-cta { padding-inline: 12px; }
  }
  @media (min-width: 769px) and (max-width: 870px) {
    .nav-logo { font-size: 1rem; } .nav-links { gap: 8px; } .nav-links > a { font-size: .75rem; } .nav-links > a.nav-cta { padding-inline: 9px; } .nav-links .lang-switch { margin-right: 0; } .nav-links .lang-switch > button { padding-inline: 8px; }
  }
  @media (min-width: 769px) and (max-width: 800px) { .nav-logo .nav-icon { display: none; } } /* the name and the menu need the room */
  .nav a:focus-visible, .nav button:focus-visible { outline: 3px solid #ffb45e; outline-offset: 2px; }

  /* One picture behind the first parts of the page. */
  .v3-film { position: relative; margin-top: -56px; isolation: isolate; }
  .v3-scene { position: sticky; top: 0; height: 100vh; height: 100lvh; margin-bottom: -100vh; margin-bottom: -100lvh; overflow: hidden; z-index: -1; background: linear-gradient(#2b4a59, #b0705f 46%, #e3b98f 52%, #22333a 60%, #10242b); }
  .v3-scene img, .v3-scene canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  .v3-scene canvas { opacity: 0; transition: opacity 1.2s; }
  .v3-3d canvas { opacity: 1; }
  .v3-3d picture { visibility: hidden; transition: visibility 0s 1.3s; } /* once the 3D drawing covers it */
  .v3-navn { position: absolute; z-index: 2; left: 0; top: 0; }
  .v3 .v3-navn { margin: -58px 0 0 0; padding: 9px 14px; min-height: 44px; border-radius: 12px; background: rgba(6,26,33,.9); color: #fff; font-weight: 600; line-height: 1.25; text-decoration: none; translate: -50% 0; white-space: nowrap; max-width: calc(100vw - 16px); overflow: hidden; text-overflow: ellipsis; }
  .v3-navn small { display: block; font-weight: 400; font-size: 14px; }
  .v3-navn[hidden] { display: none; }
  .v3-form { display: flex; gap: 8px; margin-top: 28px; padding: 7px; border-radius: 19px; background: var(--papir); max-width: 560px; box-shadow: 0 24px 60px -22px rgba(0,12,18,.7); }
  .v3-form input { flex: 1; min-width: 0; min-height: 50px; border: 0; background: none; padding: 0 14px; font-size: 19px; color: #16280f; outline: 0; -webkit-appearance: none; appearance: none; }
  .v3 .v3-form input:focus-visible { outline: 0; } /* the whole field has the ring */
  .v3-form input::placeholder { color: #55634f; opacity: 1; }
  .v3-form input::-webkit-search-cancel-button { display: none; }
  .v3-form:focus-within { outline: 3px solid var(--glod); outline-offset: 3px; }
  .v3-form button { min-height: 50px; padding: 0 26px; border: 0; border-radius: 13px; background: #2D5016; color: #fff; font-weight: 600; cursor: pointer; }
  .v3-form button:hover { background: #1a3d0a; }
  .v3-stans { position: absolute; right: var(--kant); bottom: 24px; display: inline-flex; align-items: center; gap: 9px; min-height: 44px; padding: 0 15px; border: 0; border-radius: 12px; background: rgba(6,26,33,.78); color: var(--papir); font-size: 15px !important; cursor: pointer; }
  .v3-stans[hidden] { display: none; }
  .v3-stans i { width: 11px; height: 13px; border: solid currentColor; border-width: 0 4px; }
  .v3-stanset i { width: 0; height: 0; border-width: 7px 0 7px 12px; border-color: transparent transparent transparent currentColor; }
  @media (max-width: 899px) { nav.nav { padding-inline: 20px; } .v3-stans { right: 16px; bottom: 16px; } }
  @media (prefers-reduced-motion: reduce) { .v3 *, .v3 *::before, .v3 *::after { animation: none !important; transition: none !important; } }
`;
