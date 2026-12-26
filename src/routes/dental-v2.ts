/**
 * What the new pages of Finn-tannlege share (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside): the nav, the footer, the
 * clinic card and the list with its map. dental-seo.ts asks for them while
 * DENTAL_DESIGN_V2_ENABLED (services/dental-design-flags.ts) is on, and hands
 * in what it already has worked out: which badges a clinic may carry, whether
 * it is open, its address on the site. Nothing here decides what is true of a
 * clinic, and nothing here reads the database but the clinic's point on the
 * map (services/dental-kart.ts).
 *
 * Every page is whole without script: the script only makes the map live.
 */
import { DENTAL_PREVIEW_BADGE } from "../middleware/dental-forhandsvisning";
import { isDentalForKlinikkerEnabled, isDentalGatekartEnabled, isDentalPreview } from "../services/dental-design-flags";
import { dentalMapPoint, type DentalMapRow } from "../services/dental-kart";
import { porselenUrl } from "../services/dental-porselen-filer";
import { serializeJsonForScript } from "../services/safe-script-json";
import { dentalV2Css } from "./dental-v2-css";
import { DENTAL_GATEKART_TEKST, DENTAL_V2_TEKST as T } from "./dental-v2-tekster";

export function esc(text: unknown): string {
  if (text === null || text === undefined) return "";
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
export const tall = (n: number): string => n.toLocaleString("nb");

export const DENTAL_FOR_KLINIKKER_PATH = "/for-klinikker";
/** Where its search answers: an endless room of addresses, so it is limited and never indexed. */
export const DENTAL_FOR_KLINIKKER_FINN_PATH = "/for-klinikker/finn";

const LENS = `<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="7.6" cy="7.6" r="5.6"/><path d="m11.8 11.8 4.4 4.4M7.6 5.2V10M5.2 7.6H10"/></svg>`;
const PHONE = `<svg width="17" height="17" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2A1.5 1.5 0 0 0 2 3.5v.5C2 9.3 6.7 14 12 14h.5A1.5 1.5 0 0 0 14 12.5v-1.38a1 1 0 0 0-.72-.96l-2.38-.67a1 1 0 0 0-1.08.42l-.66 1C8.07 10.32 5.68 7.93 5.09 6.84l1-.66A1 1 0 0 0 6.51 5.1L5.84 2.72A1 1 0 0 0 4.88 2H3.5Z" fill="currentColor"/></svg>`;
export const IKON = { ring: PHONE } as const;

/** The mark: a tooth in a magnifying glass, the same drawing as the icons (F2-S4). */
export function dentalMerke(toothPath: string): string {
  return `<svg viewBox="0 0 72 72" aria-hidden="true"><circle cx="30" cy="30" r="24" fill="#FCFDFC" stroke="currentColor" stroke-width="6.5"/><line x1="48" y1="48" x2="64" y2="64" stroke="#C8973A" stroke-width="9.5" stroke-linecap="round"/><g transform="translate(16,11) scale(0.78)"><path d="${toothPath}" fill="currentColor"/></g></svg>`;
}

/** The style, the typeface and, for a page that has one, its script. After the head's own tags. */
export function dentalV2Head(): string {
  const font = porselenUrl("porselen-sans.woff2");
  return `${font ? `<link rel="preload" href="${font}" as="font" type="font/woff2" crossorigin>\n` : ""}<meta name="theme-color" content="#E9F2EE">${dentalV2Css(font)}`;
}

function links(): Array<[href: string, label: string, cls?: string]> {
  const m = T.meny;
  return [
    ["/sok", m.sok], ["/sok?akutt=1", m.akutt], ["/#spesialister", m.spesialister], ["/#fylker", m.fylker], ["/om", m.om],
    ...(isDentalForKlinikkerEnabled() ? [[DENTAL_FOR_KLINIKKER_PATH, m.klinikker, "for"] as [string, string, string]] : []),
  ];
}

export function dentalV2Nav(toothPath: string, langAttr: string): string {
  const list = links();
  return `<a class="hopp" href="#innhold">Hopp til innholdet</a>
<header class="topp"${langAttr}><nav class="topp-in" aria-label="Hovednavigasjon">
  <a href="/" class="merke">${dentalMerke(toothPath)}Finn-tannlege</a>
  <div class="topp-lenker">${list.map(([href, label, cls]) => `<a href="${href}"${cls ? ` class="${cls}"` : ""}>${label}</a>`).join("")}</div>
  <details class="meny"><summary>${T.meny.apne}<i></i></summary><div class="meny-ark">${list.map(([href, label]) => `<a href="${href}">${label}</a>`).join("")}<a href="/kontakt">Kontakt</a></div></details>
</nav></header>`;
}

export interface FooterParts {
  langAttr: string;
  /** The sources' names, as the old footer links them to /proveniens. */
  sources: string[];
  companyLine: string;
  disambiguation: string;
}

/** The same links and lines as the footer from before, and who drew the map. */
export function dentalV2Footer(p: FooterParts): string {
  return `<footer class="bunn"${p.langAttr}><div class="bunn-in">
  <div class="bunn-spalter">
    <div><h2>Tjeneste</h2>
      <a href="/sok">Søk etter tannlege</a><a href="/hvordan-det-fungerer">Slik fungerer det</a><a href="/om">Om finn-tannlege.com</a><a href="/kontakt">Kontakt oss</a>${isDentalForKlinikkerEnabled() ? `<a href="${DENTAL_FOR_KLINIKKER_PATH}">${T.meny.klinikker}</a>` : ""}<a href="/personvern">Personvern</a><a href="/vilkar">Vilkår</a>
    </div>
    <div><h2>Datakilder</h2>
      ${p.sources.map((label) => `<a href="/proveniens">${esc(label)}</a>`).join("")}
    </div>
    <div><h2>For agenter</h2>
      <a href="/llms.txt">llms.txt</a><a href="/guide-tannlege-ai">AI-assistenter (MCP)</a><a href="/api/tannlege/agents">/api/tannlege</a>
    </div>
    <div><h2>A2A-nettverket</h2>
      <a href="https://rettfrabonden.com" rel="noopener">rettfrabonden.com</a><a href="https://opplevagent.no" rel="noopener">opplevagent.no</a>
    </div>
  </div>
  <div class="bunn-nederst">
    ${p.companyLine}
    ${p.disambiguation}
    <div>&copy; ${new Date().getFullYear()} Finn-tannlege.com. ${T.bilder} Høyder på kartet: Terrain Tiles med GMTED2010 og SRTM fra U.S. Geological Survey og ETOPO1 fra NOAA. Grenser: Natural Earth.</div>
  </div>
</div></footer>${isDentalPreview() ? DENTAL_PREVIEW_BADGE : ""}`;
}

// ─── The clinic card ─────────────────────────────────────────

export interface CardParts {
  /** The stored row, for the point on the map only. */
  row: DentalMapRow;
  href: string;
  name: string;
  place: string;
  /** Badges, already decided: [class, label]. */
  badges: Array<[cls: string, label: string]>;
  specialties: Array<{ label: string; href: string | null }>;
  phone: { href: string; label: string } | null;
  heading?: "h2" | "h3";
}

export function dentalV2Card(c: CardParts): string {
  const p = dentalMapPoint(c.row);
  const h = c.heading ?? "h2";
  return `<div class="kk" role="listitem"${p ? ` data-p="${p.lat},${p.lng}${p.approx ? ",1" : ""}"` : ""}>
  <div><${h}><a href="${esc(c.href)}">${esc(c.name)}</a></${h}>
    <div class="sted">${esc(c.place)}</div>
    ${c.badges.length ? `<div class="merker">${c.badges.map(([cls, label]) => `<span class="badge ${cls}">${esc(label)}</span>`).join("")}</div>` : ""}
    ${c.specialties.length ? `<div class="fag">${c.specialties.map((s) => (s.href ? `<a href="${esc(s.href)}" style="z-index:1;position:relative">${esc(s.label)}</a>` : `<span>${esc(s.label)}</span>`)).join("")}</div>` : ""}
  </div>
  ${c.phone ? `<a class="ring" href="${c.phone.href}">${PHONE}${esc(c.phone.label)}</a>` : ""}
</div>`;
}

// ─── A list with its map ─────────────────────────────────────

/** What the street map opens with (src/porselen/gatekart.js). */
export interface GatekartValg {
  /** Its heading. */
  tittel: string;
  /** Which clinics, as GET /api/kart/tannlege/utvalg reads it; "" is everyone. */
  valg?: string;
  /** Or one clinic alone, as a row of GET /api/kart/tannlege. */
  klinikk?: [lat: number, lng: number, approx: 0 | 1, name: string, key: string, place: string, phone: string];
}

/** The button on the porcelain map that opens the street map; the script shows it. "" while the switch is off. */
export function dentalV2GatekartButton(valg: GatekartValg): string {
  return isDentalGatekartEnabled() ? `<button type="button" class="zoom" data-gatekart="${esc(JSON.stringify(valg))}" hidden>${LENS}${esc(DENTAL_GATEKART_TEKST.apne)}</button>` : "";
}

/** The street map's words, for the script. "" while the switch is off. */
export function dentalV2GatekartWords(): string {
  if (!isDentalGatekartEnabled()) return "";
  const { personvern: _p, apne: _a, ...rest } = DENTAL_GATEKART_TEKST;
  const words = { ...rest, her: rest.her("%"), ring: rest.ring("%"), en: T.treff.en, flere: T.treff.flere("%"), kart: T.treff.kart("%", "%") };
  return `<script type="application/json" id="gk-tekst">${serializeJsonForScript(words)}</script>`;
}

/**
 * The porcelain map: the still picture, which the script (src/porselen/side.js) makes live. Not read aloud: it shows
 * what the list says. The button over it is.
 */
export function dentalV2Map(o: { note: string; noteShown: boolean; point?: string; gatekart: GatekartValg }): string {
  const still = porselenUrl("norge-hoy-liten.webp");
  if (!still) return "";
  const button = dentalV2GatekartButton(o.gatekart);
  const [all, each] = button ? ["", ' aria-hidden="true"'] : [' aria-hidden="true"', ""];
  return `<div class="kartflate" data-kart${o.point ? ` data-p="${o.point}"` : ""}${all}><img src="${still}" alt="" width="720" height="982" loading="lazy" decoding="async"><canvas${each}></canvas>${o.note ? `<p class="note"${each}${o.noteShown ? "" : " hidden"}>${o.note}</p>` : ""}${button}</div>`;
}

export function dentalV2Script(entry: "side" | "forside" | "klinikker"): string {
  const url = porselenUrl(entry);
  return url ? `<script type="module" src="${url}"></script>` : "";
}

export interface ListPageParts {
  crumbs: Array<[label: string, href: string]>;
  h1: string;
  count: string;
  /** Between the heading and the list: the intro, the facts. */
  before?: string;
  meta?: string;
  cards: string;
  listLabel: string;
  /** The page nav and what comes after the list. */
  after?: string;
  /** Over everything, under the heading (the search form). */
  top?: string;
  /** Which clinics the page lists, for the street map: the query dentalMapSelection() (dental-seo.ts) reads. */
  kart?: string;
}

export function dentalV2ListPage(p: ListPageParts): string {
  return `
<main id="innhold">
  <div class="topp-in" style="height:auto;display:block"><div class="hode">
    ${p.crumbs.length ? `<nav class="sti" aria-label="Brødsmulesti">${p.crumbs.map(([label, href]) => `<a href="${esc(href)}">&larr;&nbsp;${esc(label)}</a>`).join("")}</nav>` : ""}
    <h1>${esc(p.h1)}</h1>
    ${p.count ? `<p class="antall">${p.count}</p>` : ""}
    ${p.top ?? ""}
  </div></div>
  <div class="todelt">
    ${dentalV2Map({ note: T.liste.sentrum, noteShown: false, gatekart: { tittel: p.h1, valg: p.kart ?? "" } })}
    <div>
      ${p.before ?? ""}
      ${p.meta ?? ""}
      <div class="clinic-list" role="list" aria-label="${esc(p.listLabel)}">${p.cards}</div>
      ${p.after ?? ""}
    </div>
  </div>
</main>${dentalV2GatekartWords()}${dentalV2Script("side")}`;
}
