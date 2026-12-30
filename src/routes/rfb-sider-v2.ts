/**
 * The rest of Rett fra Bonden's pages in the look of the new ones (A2A
 * dev-request 2026-12-24-rfb-nye-undersider-kart-og-profiler, S5), behind
 * RFB_SIDER_V2_ENABLED (services/rfb-nye-forsider-flags.ts), in English behind
 * RFB_ENGELSK_V2_ENABLED too.
 *
 * Here: the pages one reads, the two forms, and the pages for what is not
 * there. routes/seo.ts writes them as before. shell() sends the finished text
 * through rfbSideV2(), which only moves it: the heading and the first lines on
 * the land, the rest on paper with a list of its parts beside it. Not a word is
 * taken away, so a page that gets a new part gets it in both looks.
 */
import { kart3dEntryUrl } from "../services/rfb-kart-filer";
import { serializeJsonForScript } from "../services/safe-script-json";
import { groundUrl } from "../services/rfb-terreng";
import { RFB_KART_POINTS_PATH, RFB_KART_SEARCH_PATH } from "./rfb-kart";
import { kartkortButton, kartkortForScript, kartlagCss, searchSentences } from "./rfb-kartkort";
import { listSearchForm, renderRfbListeV2, rfbListerV2Css, type ListRow } from "./rfb-lister-v2";
import { esc, nyeForsiderCss, picture } from "./rfb-nye-forsider-grunn";
import { adresse, tekster, type SideLang } from "./rfb-engelske-tekster";

/** What each page looks out over: a view in src/kart3d/side-verden.js. */
const VIEWS: Record<string, string> = {
  "/om": "gry", "/teknologi": "natt", "/hvordan-det-fungerer": "sor", "/slik-rangerer-vi": "vest", "/slik-teller-vi": "midt",
  "/proveniens": "fjell", "/personvern": "natt", "/kjopsvilkar": "sor", "/produsentvilkar": "fjell", "/betaling": "sor",
  "/guide-mat-ai": "nord", "/guide-bli-funnet-av-ai": "nord", "/guide-reko-uten-nettside": "midt", "/guide-sju-opplysninger": "vest",
  "/kontakt": "vest", "/tips-oss": "midt", "/lag-profilen": "sor", "/vilkar": "natt",
};
/** The pages that are a form beside the words. */
const FORMS = new Set(["/kontakt", "/tips-oss", "/lag-profilen"]);

export interface SideV2Words {
  /** The page's language; Norwegian when it is left out. */
  lang?: SideLang;
  home: string;
  searchButton: string;
  searchAria: string;
  allKinds: Array<{ key: string; label: string }>;
}

/** A picture written as a code (&#128172;) as the letter it is; every other code stays as it is written. */
const lettered = (html: string): string => html.replace(/&#(x[\da-f]{1,5}|\d{1,6});/gi, (code, n: string) => {
  const letter = String.fromCodePoint(/^x/i.test(n) ? parseInt(n.slice(1), 16) : Number(n));
  return /[\p{Extended_Pictographic}\uFE0F]/u.test(letter) ? letter : code;
});
/** One small picture, with those joined to it. ©, ® and ™ are not pictures, nor are arrows and ✓: they are part of what is said. */
const ONE = "(?![©®™\\u2194-\\u21AA\\u25B6\\u25C0\\u27A1\\u2934\\u2935\\u2B05-\\u2B07])\\p{Extended_Pictographic}[\\u{1F3FB}-\\u{1F3FF}\\uFE0F]*";
const PICTURE = `${ONE}(?:\\u200D${ONE})*`;
/** The space after it goes too, or the one before it when a comma or the like comes next. */
const PICTURES = new RegExp(`(?: (?:${PICTURE})+(?=[,.;:!?)]))|${PICTURE} ?`, "gu");
const LEADING_PICTURES = new RegExp(`(>|^)(\\s*)(?:${PICTURE}\\s*)+`, "gu");
/** The small pictures before a word: the new look does without them. */
export const plain = (html: string): string => lettered(html).replace(LEADING_PICTURES, "$1$2");
/** A text, or finished HTML, without any small picture in it. */
export const withoutPictures = (html: string): string => lettered(html).replace(PICTURES, "");
/** Styles written on the elements themselves, apart from what hides a field nobody is to fill in. */
const unstyled = (html: string): string => html.replace(/ style="([^"]*)"/g, (all, css: string) => (/display:\s*none|position:\s*absolute|text-align:\s*right/.test(css) ? all : ""));
const text = (html: string): string => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

interface Parts { heading: string; lede: string; rest: string }

/** The heading, the lines right after it, and everything else, of a page as routes/seo.ts writes it. */
export function parts(content: string): Parts | null {
  const hero = /^\s*<section class="[a-z]+-hero">([\s\S]*?)<\/section>/.exec(content);
  const box = hero ? null : /^\s*<(article|div) class="(?:v2-page|pr-wrap|sec|sk-empty)[^>]*>/.exec(content);
  if (!hero && !box) return null;
  const from = hero ? hero[1] : content.slice(box![0].length);
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(from);
  if (!h1) return null;
  const after = from.slice(h1.index + h1[0].length);
  if (hero) return { heading: h1[1], lede: from.slice(0, h1.index) + after, rest: content.slice(hero[0].length) };
  const first = /^\s*<p(?: class="(?:v2|pr)-lede")?>(?!\s*<a\b)[\s\S]*?<\/p>/.exec(after);
  return { heading: h1[1], lede: from.slice(0, h1.index) + (first?.[0] ?? ""), rest: box![0] + after.slice(first?.[0].length ?? 0) };
}

/** The parts of a page to choose from: its h2 headings outside lists. Those without an address of their own get one. */
export function contents(html: string): { html: string; list: Array<{ id: string; text: string }> } {
  const list: Array<{ id: string; text: string }> = [];
  let depth = 0;
  let n = 0;
  const out = html.replace(/<(\/?)li\b|<h2\b([^>]*)>([\s\S]*?)<\/h2>/g, (all, close: string | undefined, attributes: string | undefined, inner: string | undefined) => {
    if (attributes === undefined) { depth += close ? -1 : 1; return all; }
    if (depth > 0) return all;
    const own = /\bid="([^"]+)"/.exec(attributes)?.[1];
    const id = own ?? `del-${++n}`;
    list.push({ id, text: text(inner!) });
    return own ? all : `<h2 id="${id}"${attributes}>${inner}</h2>`;
  });
  return { html: out, list };
}

/** The words and addresses for src/kart3d/side.js. `about`: what this page shows on the map. `w`: for the cards of the producers; without them the map is only looked at. */
export const sideScriptData = (about: Record<string, unknown>, script: string | null, w?: SideV2Words): Record<string, unknown> => ({
  ...about,
  tekst: { stans: tekster(w?.lang).K.K23, start: tekster(w?.lang).K.K24, ...(w ? { svar: searchSentences(w.lang) } : {}) },
  adresser: { punkter: adresse(RFB_KART_POINTS_PATH, w?.lang), sok: adresse(RFB_KART_SEARCH_PATH, w?.lang), bakke: groundUrl(), kart: script !== null },
  ...(w ? kartkortForScript(w.searchButton, w.allKinds, w.lang) : {}),
});

/** The frame every one of these pages shares: the land behind, the words on it, and what comes after. */
function frame(f: { kind: string; view: string; topHtml: string; afterHtml: string; words: SideV2Words }): string {
  const script = kart3dEntryUrl("side");
  return `
  ${script ? `<script type="module" src="${script}"></script>` : ""}
  <main class="v3 sd2 sd2-${f.kind}" id="v3">
    <div class="v3-film">
      <div class="v3-scene" id="v3-scene" aria-hidden="true">
        ${picture("norge-bred.webp", "norge-hoy.webp", 'fetchpriority="high"')}
        <canvas hidden></canvas>
      </div>
      <section class="sd2-topp" id="sd2-topp" data-kart>
        ${f.topHtml}
        <div class="sd2-knapper">${kartkortButton(f.words.lang)}<button type="button" class="v3-stans" id="v3-stans" hidden><i aria-hidden="true"></i><span>${esc(tekster(f.words.lang).K.K23)}</span></button></div>
      </section>
      ${f.afterHtml}
    </div>
    <script type="application/json" id="sd2-data">${serializeJsonForScript(sideScriptData({ sted: f.view }, script, f.words))}</script>
  </main>`;
}

const path = (w: SideV2Words, here: string): string => `<div class="sd2-sti"><a href="${adresse("/", w.lang)}">${esc(w.home)}</a><i aria-hidden="true">/</i><span>${here}</span></div>`;
/** Who made the land in the picture. */
export const sideSource = (lang?: SideLang): string => `<p class="sd2-kilde">${esc(tekster(lang).K.K25)}.${groundUrl() ? ` ${esc(tekster(lang).P.bakken)}.` : ""}</p>`;

/** What a page is, when its address does not say it: one with a form, or one for what is not there. */
export type SideV2 =
  | { kind: "skjema" }
  /** `own`: the page's own heading stays the heading (a producer on pause). `perhaps`: who it may have been. */
  | { kind: "tomt"; own?: boolean; perhaps?: Array<{ id: string; href: string; name: string; place: string }> };

/** A finished page in the new look, or null for one that keeps the look it has. */
export function rfbSideV2(at: string | undefined, written: string, w: SideV2Words, side?: SideV2): string | null {
  const view = side ? (side.kind === "tomt" ? "tomt" : "vest") : VIEWS[at ?? ""];
  if (!view) return null;
  const content = unstyled(plain(written));
  const p = parts(content);
  if (!p) return null;
  if (side?.kind === "tomt") return missing(p, w, side);
  const heading = `<h1${text(p.heading).length > 40 ? ' class="sd2-langt"' : ""}>${p.heading}</h1>`;
  const lede = p.lede.trim() ? `<div class="sd2-ingress">${p.lede}</div>` : "";
  if (side || FORMS.has(at!)) {
    return frame({
      kind: "skjema", view, words: w,
      topHtml: `<div class="sd2-ord">${path(w, text(p.heading))}${heading}${lede}</div>
        <div class="sd2-kort">${p.rest}</div>`,
      afterHtml: `<div class="sd2-fot">${sideSource(w.lang)}</div>`,
    });
  }
  const { html, list } = contents(p.rest);
  const beside = list.length > 2 ? `<nav class="sd2-innhold" aria-labelledby="sd2-innhold"><p id="sd2-innhold">${esc(tekster(w.lang).S.innhold)}</p><ol>${list.map((h) => `<li><a href="#${h.id}">${h.text}</a></li>`).join("")}</ol></nav>` : "";
  return frame({
    kind: "lese", view, words: w,
    topHtml: `${path(w, text(p.heading))}<div class="sd2-ord">${heading}${lede}</div>`,
    afterHtml: `<div class="sd2-papir"><div class="sd2-spalter${beside ? "" : " sd2-uten"}">${beside}<div class="sd2-brod">${html}${sideSource(w.lang)}</div></div></div>`,
  });
}

/** What is not there: the page's own words about it, the search, and the producers it may have been. */
function missing(p: Parts, w: SideV2Words, side: Extract<SideV2, { kind: "tomt" }>): string {
  const [ways, others = ""] = p.rest.replace(/^\s*<div [^>]*>/, "").replace(/<form[\s\S]*?<\/form>/, "").split(/<\/div>\s*<div class="sec">/);
  const more = [...ways.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map((m) => m[1]).filter((said) => !/<a\b/.test(said));
  const perhaps = side.perhaps ?? [];
  return frame({
    kind: "tomt", view: "tomt", words: w,
    topHtml: `<div class="sd2-ord"><h1>${side.own ? p.heading : esc(tekster(w.lang).S.tomt)}</h1>
          <div class="sd2-ingress">${side.own ? "" : `<p><b>${p.heading}.</b></p>`}${p.lede}${more.map((said) => `<p>${said}</p>`).join("")}</div>
          ${listSearchForm({ action: adresse("/sok", w.lang), q: "", aria: w.searchAria, placeholder: tekster(w.lang).KART.sokIKart, button: w.searchButton, near: null })}
          <div class="sd2-videre">${(ways.match(/<a\b[\s\S]*?<\/a>/g) ?? []).join(" ")}</div>${perhaps.length ? `
          ${(/<h2[\s\S]*?<\/p>/.exec(others) ?? [""])[0]}
          <ul class="sd2-lys" id="sd2-lys">${perhaps.map((s) => `<li data-id="${esc(s.id)}"><a href="${esc(s.href)}"><b translate="no">${esc(s.name)}</b> <span translate="no">${esc(s.place)}</span></a></li>`).join("")}</ul>` : ""}</div>`,
    afterHtml: `<div class="sd2-fot">${sideSource(w.lang)}</div>`,
  });
}

export const rfbSiderV2Css = (): string => nyeForsiderCss() + kartlagCss() + SIDE_CSS;

const SIDE_CSS = `
  .sd2 { overflow-wrap: anywhere; --blad: #2D5016; --blekk: #16280f; --dus: #46553e; --strek: #d9d8c6; }
  .sd2-topp { position: relative; display: flex; flex-direction: column; justify-content: space-between; min-height: 60vh; min-height: 60svh; padding: 78px var(--kant) 72px; }
  .sd2-topp::before { content: ""; position: absolute; inset: 0; z-index: -1; pointer-events: none; background: linear-gradient(20deg, rgba(4,18,24,.88), rgba(4,18,24,.54) 42%, rgba(4,18,24,.05) 78%); }
  .sd2-ord { transition: opacity .35s; }
  .sd2-sti { display: flex; flex-wrap: wrap; align-items: center; gap: 0 3px; margin: 0 0 6px -7px; font-size: 15px; text-shadow: 0 1px 8px rgba(4,18,24,.8); } .sd2-sti a, .sd2-sti span { padding-inline: 7px; overflow-wrap: anywhere; } .sd2-sti a { display: inline-flex; align-items: center; justify-content: center; min-width: 44px; min-height: 44px; text-decoration: none; } .sd2-sti a:hover { text-decoration: underline; text-underline-offset: 4px; } .sd2-sti i { font-style: normal; opacity: .6; }
  .sd2 h1 { max-width: 13em; font-size: clamp(38px, 5.4vw, 80px); letter-spacing: -.045em; overflow-wrap: break-word; } .sd2 h1.sd2-langt { max-width: 19em; font-size: clamp(32px, 3.7vw, 56px); } .sd2 h1 em { font-style: normal; color: var(--glod); }
  .sd2-ingress { max-width: 36em; margin-top: 18px; font-size: clamp(18px, 1.5vw, 21px); line-height: 1.45; } .sd2-ingress p + p { margin-top: .7em; } .sd2-ingress code { padding: 2px 7px; border-radius: 6px; background: rgba(6,26,33,.6); font-size: .9em; overflow-wrap: anywhere; }
  .sd2-knapper .v3-stans, .sd2-knapper .kl-knapp { bottom: 54px; } .sd2-knapper .kl-knapp { right: calc(var(--kant) + 188px); }

  /* Paper. */
  .sd2-papir { position: relative; padding: 64px var(--kant) 96px; margin-top: -30px; border-radius: 30px 30px 0 0; background: var(--papir); color: var(--blekk); }
  .sd2-papir :focus-visible, .sd2-kort :focus-visible { outline-color: var(--blad); }
  .sd2-spalter { display: grid; grid-template-columns: 250px minmax(0, 720px); gap: clamp(36px, 6vw, 96px); } .sd2-uten { grid-template-columns: minmax(0, 760px); }
  .sd2-innhold { position: sticky; top: 84px; align-self: start; max-height: calc(100vh - 112px); overflow: auto; font-size: 16px; } .sd2-innhold p { font-weight: 600; color: var(--gran); } .sd2-innhold ol { margin-top: 10px; border-left: 2px solid var(--strek); }
  .sd2-innhold a { display: flex; align-items: center; min-height: 44px; padding: 6px 0 6px 16px; margin-left: -2px; border-left: 2px solid transparent; line-height: 1.3; color: var(--dus); text-decoration: none; } .sd2-innhold a:hover { color: var(--gran); text-decoration: underline; text-underline-offset: 4px; } .sd2-innhold [aria-current] { border-color: var(--blad); color: var(--gran); font-weight: 600; }
  .sd2-kilde { font-size: 14.5px; line-height: 1.45; color: var(--dus); } .sd2-brod > .sd2-kilde { margin-top: 56px; padding-top: 18px; border-top: 1px solid var(--strek); }

  .sd2-brod { min-width: 0; font-size: 18px; line-height: 1.62; color: #22331b; overflow-wrap: break-word; }
  .sd2-brod section { max-width: none; margin: 0; padding: 0; background: none; } .sd2-brod section + section { margin-top: 3em; }
  .sd2-brod p, .sd2-brod ul, .sd2-brod ol, .sd2-brod table { margin-top: 1.05em; } .sd2-brod section > :first-child, .sd2-brod article > :first-child, .sd2-brod li > :first-child, .sd2-brod div > :first-child { margin-top: 0; }
  .sd2-brod h2 { margin-top: 1.7em; font-size: clamp(26px, 2.5vw, 36px); line-height: 1.08; color: var(--gran); scroll-margin-top: 84px; }
  .sd2-brod h3 { margin: 1.5em 0 0; font-size: 21px; font-weight: 600; line-height: 1.25; letter-spacing: -.015em; color: var(--gran); } .sd2-brod h3 + * { margin-top: .5em; }
  .sd2-brod ul, .sd2-brod ol { display: grid; gap: .5em; padding-left: 1.25em; } .sd2-brod ul { list-style: disc; } .sd2-brod ol { list-style: decimal; } .sd2-brod li::marker { color: #a2651d; font-weight: 600; }
  .sd2-brod a { color: var(--blad); font-weight: 600; text-decoration: underline; text-underline-offset: 4px; } .sd2-brod a:hover { color: var(--gran); text-decoration-thickness: 2px; }
  .sd2-brod a:not([class]) { padding-block: 11px; } /* as tall as a finger, without moving the lines apart */
  .sd2-brod code { padding: 2px 6px; border-radius: 6px; background: #e8edda; font-size: .88em; overflow-wrap: anywhere; }
  .sd2-brod .om-quote { margin: 1.6em 0; padding: 4px 0 4px 26px; border-left: 4px solid var(--glod); font-size: 26px; line-height: 1.25; letter-spacing: -.02em; font-weight: 600; color: var(--gran); } .sd2-brod .om-quote p { font-size: inherit; }
  .sd2-brod .om-values, .sd2-brod .prov-grid, .sd2-brod .tech-compare, .sd2-brod .tech-proto, .sd2-brod .gma-tools { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap: 12px; margin-top: 1.4em; }
  .sd2-brod .om-val, .sd2-brod .prov-card, .sd2-brod .prov-note, .sd2-brod .tech-card, .sd2-brod .proto-card, .sd2-brod .gma-tool, .sd2-brod .pv-form, .sd2-brod .gma-examples, .sd2-brod .pl-hilsen { padding: 20px 22px; border: 0; border-radius: 20px; background: #fffdf6; box-shadow: 0 0 0 1px #e6e3d2; font-size: 16.5px; line-height: 1.48; text-align: left; }
  .sd2-brod .prov-note, .sd2-brod .pv-form, .sd2-brod .gma-examples, .sd2-brod .pl-hilsen { margin-top: 1.6em; } .sd2-brod .pl-hilsen h2 { font-size: 25px; } .sd2-brod .proto-icon, .sd2-brod .prov-icon, .sd2-brod .om-icon { display: none; }
  .sd2-brod .om-val > * + *, .sd2-brod .prov-card > * + *, .sd2-brod .proto-card > * + *, .sd2-brod .gma-tool > * + *, .sd2-brod .tech-card > * + * { display: block; margin-top: 8px; } .sd2-brod .tech-card ul { display: grid; } .sd2-brod .tech-card ul { list-style: none; padding: 0; } .sd2-brod .tech-card li { position: relative; padding-left: 24px; } .sd2-brod .tech-card li::before { position: absolute; left: 0; font-weight: 700; } .sd2-brod .old li::before { content: "–"; color: #8a5a3a; } .sd2-brod .new li::before { content: "✓"; color: var(--blad); }
  .sd2-brod .gma-tool-name, .sd2-brod .gma-tool code:first-child { font-weight: 600; }
  .sd2-brod .gma-faq-item { padding: 16px 0 18px; border-top: 1px solid var(--strek); } .sd2-brod .gma-faq { margin-top: 1.2em; }
  .sd2-brod .setup-guide { margin-top: 34px; padding-top: 24px; border-top: 2px solid var(--gran); } .sd2-brod .setup-guide p { margin: 10px 0; } .sd2-brod .setup-steps { margin: 14px 0 20px; border-top: 1px solid var(--strek); }
  .sd2-brod .setup-step { display: grid; grid-template-columns: 28px minmax(0, 1fr); gap: 14px; align-items: start; padding: 13px 0; border-bottom: 1px solid var(--strek); } .sd2-brod .step-n { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 50%; background: #e8edda; color: var(--gran); font-size: 14px; font-weight: 700; } .sd2-brod .setup-step > div { min-width: 0; padding-top: 2px; }
  .sd2-brod .tech-code { margin: 16px 0 22px; padding: 18px 20px; border-radius: 14px; background: #0d2a16; color: #eef3e6; font: 14px/1.65 ui-monospace, "Cascadia Mono", Consolas, monospace; overflow-x: auto; overflow-wrap: anywhere; } .sd2-brod .tech-code .comment { color: #a9bf9f; } .sd2-brod .tech-code .key { color: #ffc27d; } .sd2-brod .tech-code .val { color: #cfe6b4; }
  .sd2-brod .v2-steps { list-style: none; padding: 0; gap: 0; counter-reset: steg; } .sd2-brod .v2-steps li { counter-increment: steg; position: relative; padding: 24px 0 24px 78px; border-top: 1px solid var(--strek); } .sd2-brod .v2-steps li::before { content: counter(steg) / ""; position: absolute; left: 0; top: 20px; font-size: 56px; font-weight: 600; line-height: 1; letter-spacing: -.05em; color: #b06f22; } .sd2-brod .v2-steps h2 { margin: 0 0 6px; font-size: 27px; } .sd2-brod .v2-steps h2 + p { margin-top: 0; }
  .sd2-brod .v2-page { max-width: none; margin: 0; padding: 0; } .sd2-brod .v2-actions { margin-top: 1.8em; }
  .sd2-brod .btn-s, .sd2-brod .btn-p, .sd2-brod .pg-btn, .sd2-brod .setup-cta { display: inline-flex; align-items: center; justify-content: center; min-height: 52px; margin: 0; padding: 0 26px; border: 0; border-radius: 14px; background: var(--blad); color: #fff; font-size: 17px; font-weight: 600; text-decoration: none; } .sd2-brod .btn-s:hover, .sd2-brod .btn-p:hover, .sd2-brod .pg-btn:hover, .sd2-brod .setup-cta:hover { background: var(--gran); color: #fff; }
  .sd2-brod table { width: 100%; border-collapse: collapse; font-size: 17px; } .sd2-brod th, .sd2-brod td { padding: 13px 14px 13px 0; border: 0; border-top: 1px solid var(--strek); background: none; text-align: left; vertical-align: top; font-weight: 400; } .sd2-brod th { font-weight: 600; color: var(--gran); }
  /* On a phone three columns are wider than the screen or a few letters each: the cells stand under each other, the first as a heading. */
  @media (max-width: 560px) {
    .sd2-brod .pv-table, .pv-table thead, .pv-table tbody, .sd2-brod .pv-table td { display: block; } .pv-table thead tr { display: flex; flex-wrap: wrap; gap: 0 18px; }
    .pv-table tbody tr { display: block; padding-block: 15px; border-top: 1px solid var(--strek); } .sd2-brod .pv-table th, .sd2-brod .pv-table td { padding: 0; border: 0; } .sd2-brod .pv-table th { padding-bottom: 10px; font-size: 15px; }
    .pv-table td + td { margin-top: 4px; } .sd2-brod .pv-table td:first-child { font-weight: 600; color: var(--gran); }
  }
  .sd2-brod .v2-count .n { font-size: 30px; line-height: 1; font-weight: 600; letter-spacing: -.03em; color: var(--gran); font-variant-numeric: tabular-nums; white-space: nowrap; } .sd2-brod .v2-count .p { color: var(--dus); }

  /* The words and a form side by side. */
  .sd2-skjema .sd2-topp { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 520px); gap: clamp(32px, 6vw, 96px); align-items: start; min-height: 100vh; min-height: 100svh; padding: 92px var(--kant) 96px; }
  .sd2-skjema .sd2-topp::before { background: linear-gradient(94deg, rgba(4,18,24,.84), rgba(4,18,24,.4) 60%, rgba(4,18,24,.2)); }
  .sd2-skjema .sd2-ord { position: sticky; top: 92px; } .sd2-skjema .sd2-sti { margin-bottom: 20px; }
  /* The form can be taller than the window: the buttons follow the lower edge of what is seen. */
  @media (min-width: 900px) { .sd2-skjema .sd2-knapper { position: absolute; inset: 0 auto 30px var(--kant); display: flex; align-items: flex-end; gap: 12px; pointer-events: none; } .sd2-skjema .sd2-knapper > button { position: sticky; inset: auto auto 30px; pointer-events: auto; } }
  .sd2-kort { padding: clamp(22px, 2.6vw, 38px); border-radius: 26px; background: var(--papir); color: var(--blekk); box-shadow: 0 40px 90px -40px rgba(0,10,15,.9); }
  .sd2-kort section, .sd2-kort .pr-wrap { max-width: none; margin: 0; padding: 0; } .sd2-kort section + section { margin-top: 34px; padding-top: 28px; border-top: 1px solid var(--strek); }
  .sd2-kort label { display: block; margin: 0 0 6px; font-weight: 600; } .sd2-kort form > div { margin-bottom: 18px; } .sd2-kort .pr-hp { position: absolute; left: -9999px; }
  .sd2-kort input:not([type=hidden]), .sd2-kort textarea { width: 100%; min-height: 52px; padding: 12px 14px; border: 1px solid #7f8a6c; border-radius: 13px; background: #fffef9; color: var(--blekk); font: inherit; font-size: 18px; } .sd2-kort textarea { display: block; min-height: 150px; resize: vertical; }
  .sd2-kort [aria-invalid=true] { border: 2px solid #a32d1d; } .sd2-kort .pr-err { margin-top: 5px; font-size: 16px; font-weight: 600; color: #8f2214; } .sd2-kort .pr-alert { margin-bottom: 18px; padding: 14px 16px; border-left: 4px solid #a32d1d; border-radius: 0 12px 12px 0; background: #fffdf6; }
  .sd2-kort p { font-size: 16px; color: var(--dus); margin-bottom: 16px; } .sd2-kort button { display: flex; align-items: center; justify-content: center; width: 100%; min-height: 54px; border: 0; border-radius: 14px; background: var(--blad); color: #fff; font-weight: 600; font-size: 18px; cursor: pointer; } .sd2-kort button:hover { background: var(--gran); } .sd2-kort button:disabled { opacity: .6; }
  .sd2-kort a { display: inline-block; padding-block: 11px; margin-block: -11px; color: var(--blad); font-weight: 600; text-underline-offset: 4px; }
  .sd2-kort h2 { font-size: 25px; color: var(--gran); } .sd2-kort dl { display: grid; gap: 2px; margin: 14px 0 0; font-size: 16px; } .sd2-kort dt { font-size: 15px; color: var(--dus); } .sd2-kort dd { margin: 0 0 9px; overflow-wrap: anywhere; }
  .sd2-fot { position: relative; padding: 20px var(--kant); background: #061a21; } .sd2-fot .sd2-kilde { color: rgba(246,243,234,.8); }

  /* What is not there. */
  .sd2 .v3-form input::placeholder { text-overflow: ellipsis; }
  .sd2-tomt .sd2-topp { min-height: 100vh; min-height: 100svh; justify-content: flex-end; } .sd2-tomt .sd2-topp::before { background: linear-gradient(30deg, rgba(4,18,24,.88), rgba(4,18,24,.36) 50%, transparent 74%); }
  .sd2-tomt .sd2-ord { width: min(640px, 100%); } .sd2-tomt h2 { margin-top: 34px; font-size: 24px; } .sd2-tomt h2 + p { margin-top: 6px; } .sd2-tomt .sd2-knapper .v3-stans, .sd2-tomt .sd2-knapper .kl-knapp { bottom: 72px; }
  .sd2-videre { display: flex; flex-wrap: wrap; gap: 6px 10px; margin-top: 18px; } .sd2-videre > * { display: contents; } .sd2-videre a { display: inline-flex; align-items: center; min-height: 44px; padding: 0 16px; border: 1px solid rgba(246,243,234,.5); border-radius: 22px; background: rgba(6,26,33,.6); font-weight: 600; text-decoration: none; } .sd2-videre a:hover { border-color: var(--glod); color: var(--glod); }
  .sd2 .sd2-lys { margin-top: 12px; } .sd2-lys a { display: grid; grid-template-columns: 14px minmax(0, 1fr) auto; gap: 0 12px; align-items: center; min-height: 50px; padding: 8px 0; border-top: 1px solid rgba(246,243,234,.2); text-decoration: none; } .sd2-lys a::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--glod); } .sd2-lys b { font-weight: 600; line-height: 1.25; overflow-wrap: anywhere; } .sd2-lys a:hover b { text-decoration: underline; text-underline-offset: 4px; } .sd2-lys span { font-size: 15px; text-align: right; }

  .ft { position: relative; }
  .kl-med-kort .sd2-topp::before, .kl-med-kort .sd2-ord, .kl-med-kort .sd2-sti, .kl-med-kort .sd2-kort { opacity: 0; visibility: hidden; } .kl-i-kartet .sd2-topp > *, .kl-i-kartet .sd2-papir { visibility: hidden; }

  @media (max-width: 899px) {
    .sd2 { --kant: 20px; }
    .sd2-topp { min-height: 66svh; padding: 62px 20px 62px; } .sd2-topp::before { background: linear-gradient(rgba(4,18,24,.5), rgba(4,18,24,.12) 30%, rgba(4,18,24,.86)); }
    .sd2-knapper .v3-stans, .sd2-knapper .kl-knapp, .sd2-tomt .sd2-knapper .v3-stans, .sd2-tomt .sd2-knapper .kl-knapp, .sd2-skjema .sd2-knapper .v3-stans, .sd2-skjema .sd2-knapper .kl-knapp { top: 62px; bottom: auto; left: auto; } .sd2-knapper .kl-knapp, .sd2-skjema .sd2-knapper .kl-knapp { right: 66px; } .sd2-knapper .v3-stans, .sd2-skjema .sd2-knapper .v3-stans { right: 14px; justify-content: center; width: 44px; padding: 0; } .sd2-knapper .v3-stans span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .sd2-sti > span, .sd2-sti > i { display: none; }
    .sd2-ord { margin-top: 26px; }
    .sd2-papir { padding: 34px 20px 64px; border-radius: 26px 26px 0 0; } .sd2-spalter, .sd2-uten { grid-template-columns: minmax(0, 1fr); gap: 30px; }
    .sd2-innhold { position: static; max-height: none; padding: 18px 18px 10px; border-radius: 18px; background: #e8edda; } .sd2-innhold ol { margin-top: 4px; border: 0; } .sd2-innhold a { padding: 6px 0; margin: 0; border: 0; } .sd2-innhold [aria-current] { font-weight: 400; color: var(--dus); }
    .sd2-brod { font-size: 17.5px; line-height: 1.58; } .sd2-brod .v2-steps li { padding-left: 58px; } .sd2-brod .v2-steps li::before { font-size: 44px; }
    .sd2-brod .v2-count tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; padding: 14px 0; border-top: 1px solid var(--strek); } .sd2-brod .v2-count th, .sd2-brod .v2-count td { border: 0; padding: 0; } .sd2-brod .v2-count .n { grid-area: 1 / 2 / 3 / 3; align-self: center; } .sd2-brod .v2-count .p { grid-area: 2 / 1; font-size: 15px; }
    .sd2-skjema .sd2-topp { grid-template-columns: minmax(0, 1fr); gap: 26px; padding: 62px 12px 40px; } .sd2-skjema .sd2-ord { position: static; margin-top: 0; padding: 0 8px; } .sd2-skjema .sd2-sti { margin-bottom: 12px; } .sd2-skjema .sd2-topp::before { background: linear-gradient(rgba(4,18,24,.74), rgba(4,18,24,.42) 40%, rgba(4,18,24,.5)); }
    .sd2-tomt .sd2-topp { padding-bottom: 40px; } .sd2-tomt .sd2-ord { margin-top: 58px; } .sd2-tomt .sd2-topp::before { background: linear-gradient(rgba(4,18,24,.5), rgba(4,18,24,.05) 24%, rgba(4,18,24,.9) 74%); }
  }
`;

// ─── «Langs ruten» and the market networks: the lists' frame, with the map beside ───

const WORDS_OF_THE_WAY = {
  no: { from: "Fra", to: "Til", fromHint: "f.eks. Oslo", toHint: "f.eks. Trondheim", detour: "Maks omvei:", drink: "Bare drikke", go: "Finn stopp" },
  en: { from: "From", to: "To", fromHint: "e.g. Oslo", toHint: "e.g. Trondheim", detour: "Max detour:", drink: "Drink only", go: "Find stops" },
} as const;

/** The places that are only known by name, each opened when it is asked for. They can be a hundred. */
const folded = (html: string): string => html.replace(/<div class="reise-approx-place">\s*<h3>([\s\S]*?)<\/h3>([\s\S]*?)<\/div>/g, (_, place: string, list: string) =>
  `<details><summary><h3>${place}</h3><small>${(list.match(/<li>/g) ?? []).length}</small></summary>${list}</details>`);

export interface ReiseV2Input {
  words: SideV2Words;
  heading: string;
  lede?: string;
  form: { from: string; to: string; detourKm: number; drinkOnly: boolean };
  way?: [[number, number], [number, number]];
  stops: ListRow[];
  /** Finished: what the search has to say about the way, over the stops. */
  beforeHtml?: string;
  emptyHtml?: string;
  /** Finished: the places that are only known by name, after the stops. */
  afterHtml?: string;
}

/** The way from one place to another: the form on the picture, the stops on paper in the order one passes them, and a line of light through them. */
export function renderReiseV2(i: ReiseV2Input): string {
  const { form: f } = i;
  const T = WORDS_OF_THE_WAY[i.words.lang ?? "no"];
  return renderRfbListeV2({
    lang: i.words.lang, crumbs: [{ name: i.words.home, href: adresse("/", i.words.lang) }], here: i.heading, headingHtml: esc(i.heading), lines: i.lede ? [esc(i.lede)] : [],
    searchHtml: `<form class="rv2" id="rv2" method="GET" action="${adresse("/reise", i.words.lang)}">
                <label>${T.from}<input type="text" name="from" value="${esc(f.from)}" placeholder="${T.fromHint}" autocomplete="off" enterkeyhint="next" required></label>
                <label>${T.to}<input type="text" name="to" value="${esc(f.to)}" placeholder="${T.toHint}" autocomplete="off" enterkeyhint="search" required></label>
                <label class="rv2-hele"><span>${T.detour} <output id="rv2-omvei">${f.detourKm}</output> km</span><input type="range" name="detour" min="5" max="60" step="5" value="${f.detourKm}"></label>
                <label class="rv2-hake"><input type="checkbox" name="drink" value="true"${f.drinkOnly ? " checked" : ""}>${T.drink}</label>
                <button type="submit">${T.go}</button>
              </form>
              <script>
              (function () {
                var form = document.getElementById("rv2"), out = document.getElementById("rv2-omvei");
                form.elements.detour.addEventListener("input", function () { out.textContent = this.value; });
              })();
              </script>`,
    rows: i.stops, way: i.way, beforeHtml: i.beforeHtml && unstyled(i.beforeHtml), emptyHtml: i.emptyHtml, afterHtml: i.afterHtml && folded(i.afterHtml),
    allKinds: i.words.allKinds, searchButton: i.words.searchButton,
  });
}

export const reiseV2Css = (): string => rfbListerV2Css() + `
  .rv2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 20px; padding: 16px; border-radius: 22px; background: rgba(6,26,33,.8); }
  .rv2 label { display: grid; gap: 5px; min-width: 0; font-size: 15px; font-weight: 600; } .rv2 .rv2-hele { grid-column: 1 / -1; }
  .rv2 input[type=text] { width: 100%; min-height: 50px; padding: 0 14px; border: 0; border-radius: 12px; background: var(--papir); color: var(--blekk); font-size: 18px; } .rv2 input::placeholder { color: #55634f; opacity: 1; }
  .rv2 input[type=range] { width: 100%; min-height: 44px; margin: 0; accent-color: var(--glod); }
  .rv2 .rv2-hake { grid-auto-flow: column; justify-content: start; align-items: center; gap: 10px; min-height: 48px; } .rv2-hake input { width: 22px; height: 22px; margin: 0; accent-color: var(--glod); }
  .rv2 button { min-height: 48px; border: 0; border-radius: 13px; background: var(--glod); color: #2a1804; font-weight: 600; cursor: pointer; } .rv2 button:hover { background: #ffc583; }
  .li2-papir .reise-note { padding: 14px 18px; border-radius: 16px; background: #f3e7c9; color: #4a3305; font-size: 16.5px; line-height: 1.45; } .li2-papir .reise-meta { font-size: 17px; font-weight: 600; color: var(--gran); } .li2-papir .reise-empty { font-size: 18px; } .li2-papir .reise-empty p + p { margin-top: 12px; }
  .li2-vei .li2-rader { position: relative; } .li2-vei .li2-rad { border: 0; } .li2-vei .li2-rad a { position: relative; } .li2-vei .li2-rad a::before { content: ""; position: absolute; left: 13.5px; top: 50px; bottom: -18px; width: 3px; border-radius: 2px; background: #ecc489; } .li2-vei .li2-rad:last-child a::before { display: none; } .li2-vei .li2-nr { position: relative; background: var(--glod); color: #2a1804; }
  .reise-approx h2 { margin-bottom: 10px !important; } .li2-papir .reise-approx .reise-meta { font-size: 16.5px; font-weight: 400; color: var(--dus); } .reise-approx details { border-top: 1px solid var(--strek); } .reise-approx .reise-meta { margin-bottom: 14px; } .reise-approx summary { display: flex; align-items: center; gap: 10px; min-height: 54px; cursor: pointer; list-style: none; } .reise-approx summary::-webkit-details-marker { display: none; } .reise-approx summary::after { content: ""; width: 9px; height: 9px; margin: -4px 6px 0 auto; border: solid var(--blad); border-width: 0 2px 2px 0; rotate: 45deg; } .reise-approx [open] > summary::after { margin-top: 5px; rotate: 225deg; }
  .reise-approx h3 { margin: 0; font-size: 19px; font-weight: 600; letter-spacing: -.01em; color: var(--gran); } .reise-approx summary:hover h3 { text-decoration: underline; text-underline-offset: 4px; } .reise-approx summary small { font-size: 15px; color: var(--dus); }
  .reise-approx ul { display: flex; flex-wrap: wrap; gap: 0 18px; padding-bottom: 14px; } .reise-approx li a { display: inline-flex; align-items: center; min-height: 44px; color: var(--blad); font-weight: 600; text-underline-offset: 4px; }
  @media (max-width: 899px) { .rv2 { padding: 13px; gap: 9px; } }
`;

export interface NettverkV2Input {
  words: SideV2Words;
  /** The network this one is a part of. */
  parent?: { name: string; href: string };
  /** What kind of network it is; not on the page that lists them all. */
  kind?: string;
  heading: string;
  lede: string;
  /** `lede` is in Norwegian on a page that is not. */
  ledeNb?: boolean;
  /** Finished parts of the page as it is written today: before the list, the list's own heading, and after it. */
  beforeHtml?: string;
  listHeading?: string;
  rows?: ListRow[];
  emptyHtml?: string;
  afterHtml?: string;
}

/** A market network, or all of them: who is in it on paper, and the country beside. */
export function renderNettverkV2(i: NettverkV2Input): string {
  return renderRfbListeV2({
    lang: i.words.lang, crumbs: [{ name: i.words.home, href: adresse("/", i.words.lang) }, ...(i.parent ? [i.parent] : [])], here: i.heading, headingHtml: esc(i.heading), overHeadingHtml: i.kind ? `<p class="nv2-slag">${esc(i.kind)}</p>` : "",
    lines: [i.ledeNb ? `<span lang="nb">${esc(i.lede)}</span>` : esc(i.lede)], rows: i.rows ?? [], emptyHtml: i.emptyHtml, afterHtml: i.afterHtml && unstyled(plain(i.afterHtml)),
    beforeHtml: [i.beforeHtml && unstyled(plain(i.beforeHtml)), i.listHeading && `<h2>${esc(i.listHeading)}</h2>`].filter(Boolean).join("\n        "),
    allKinds: i.words.allKinds, searchButton: i.words.searchButton,
  });
}

export const nettverkV2Css = (): string => rfbListerV2Css() + `
  .li2 .nv2-slag { margin: 0 0 .5em; font-size: 17px; font-weight: 500; line-height: 1.2; color: var(--glod); }
  .li2-papir .v2-actions a { display: inline-flex; align-items: center; min-height: 52px; padding: 0 26px; border-radius: 14px; background: var(--blad); color: #fff; font-weight: 600; text-decoration: none; } .li2-papir .v2-actions a:hover { background: var(--gran); }
  .li2-papir .card { border: 0; border-radius: 0; background: none; box-shadow: none; overflow: visible; } .li2-papir .card-head { padding: 0 0 12px; border: 0; background: none; } .li2-papir .card-head > span { display: none; } .li2-papir .card-head h3 { margin: 0; font-size: clamp(26px, 2.5vw, 38px); font-weight: 600; letter-spacing: -.03em; line-height: 1.05; color: var(--gran); } .li2-papir .card-body { padding: 0; }
  .li2-papir .ct-item { display: block; padding: 11px 0; border-top: 1px solid var(--strek); } .li2-papir .ct-icon { display: none; } .li2-papir .ct-label { font-size: 15px; font-weight: 400; letter-spacing: 0; text-transform: none; color: var(--dus); } .li2-papir .ct-val { font-size: 18px; overflow-wrap: anywhere; } .li2-papir .ct-val a, .li2-papir .bm-events-list a { display: inline-block; padding-block: 9px; margin-block: -9px; color: var(--blad); font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }
  .li2-papir .bm-events-list li { padding: 12px 0; border-top: 1px solid var(--strek); font-size: 17px; line-height: 1.45; } .li2-papir .bm-events-counts { margin-bottom: 12px; font-size: 17px; } .li2-papir .card-body > ul:not(.bm-events-list) li { padding: 9px 0; border-top: 1px solid var(--strek); }
`;
