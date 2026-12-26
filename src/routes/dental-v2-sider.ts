/**
 * The clinic profile and the search form in Finn-tannlege's new look (A2A
 * dev-request 2026-12-25-finn-tannlege-porselen-ny-nettside). dental-seo.ts
 * builds every section as before and hands them in; this file only sets them.
 */
import { dentalMapPoint, type DentalMapRow } from "../services/dental-kart";
import { mayBeSoleProprietorship } from "../services/dental-places-display";
import { dentalV2GatekartWords, dentalV2Map, dentalV2Script, esc, type CardParts } from "./dental-v2";
import { DENTAL_V2_TEKST as T } from "./dental-v2-tekster";

/** A page's own markup, as it was, with the skip link's target on its <main>, and an <h1> on the pages of nothing, whose heading is an <h3>. */
export function dentalV2Text(content: string): string {
  if (/id="innhold"/.test(content)) return content;
  if (!/<h1[\s>]/.test(content)) content = content.replace(/<h3([^>]*)>([^<]*)<\/h3>/, "<h1$1>$2</h1>");
  return /<main[\s>]/.test(content) ? content.replace(/<main/, '<main id="innhold"') : `<main id="innhold">${content}</main>`;
}

export interface SearchFormParts {
  q: string;
  helfo: boolean;
  akutt: boolean;
  acuteLabel: string;
  fylker: Array<{ value: string; label: string; chosen: boolean }>;
  /** The <option>s, already escaped. */
  specialtyOptions: string;
}

/** The same form as before: the same fields, names and values. */
export function dentalV2SearchForm(p: SearchFormParts): string {
  return `<form class="filter" method="get" action="/sok" role="search" aria-label="Filtrer søk etter tannlege">
      <label class="skjult" for="q">Søk</label><input id="q" name="q" type="search" value="${esc(p.q)}" placeholder="${T.forsiden.felt}" enterkeyhint="search">
      <label class="skjult" for="fylke">Fylke</label><select id="fylke" name="fylke"><option value="">Alle fylker</option>${p.fylker.map((f) => `<option value="${esc(f.value)}"${f.chosen ? " selected" : ""}>${esc(f.label)}</option>`).join("")}</select>
      <label class="skjult" for="spesialitet">Spesialitet</label><select id="spesialitet" name="spesialitet"><option value="">Alle spesialiteter</option>${p.specialtyOptions}</select>
      <label class="hak"><input type="checkbox" name="helfo" value="1"${p.helfo ? " checked" : ""}>Helfo-avtale</label>
      <label class="hak"><input type="checkbox" name="akutt" value="1"${p.akutt ? " checked" : ""}>${esc(p.acuteLabel)}</label>
      <button type="submit" class="knapp gull">${T.forsiden.sok}</button>
    </form>`;
}

export interface ProfileParts {
  /** The stored row, for the point on the map only. */
  row: DentalMapRow;
  name: string;
  place: string;
  /** What its card says, for the street map. */
  card: Pick<CardParts, "place" | "phone">;
  /** HTML, built by renderClinicProfile. */
  badges: string;
  call: string;
  book: string;
  beacon: string;
  mapsHref: string | null;
  fylke: string | null;
  tiles: string;
  notices: string;
  about: string;
  keyInfo: string;
  hours: string;
  specialists: string;
  treatments: string;
  practical: string;
  related: string;
  verification: string;
  disclaimer: string;
  trap: string;
}

export function dentalV2Profile(p: ProfileParts): string {
  const point = dentalMapPoint(p.row);
  // A company's link is its point, so it is there only when the map shows that point. A (possible) sole proprietor's is the address on the page (dentalMapsHref).
  const mapsHref = mayBeSoleProprietorship(p.row) || (point && !point.approx) ? p.mapsHref : null;
  const map = point
    ? dentalV2Map({
        note: point.approx ? T.profil.omtrent : "", noteShown: true, point: `${point.lat},${point.lng}${point.approx ? ",1" : ""}`,
        gatekart: { tittel: p.name, klinikk: [point.lat, point.lng, point.approx ? 1 : 0, p.name, "", p.card.place, p.card.phone?.label ?? ""] },
      })
    : "";
  return `
<main id="innhold" class="pr">
  <div class="pr-topp">
    ${p.fylke ? `<nav class="sti" aria-label="Brødsmulesti"><a href="/fylke/${encodeURIComponent(p.fylke)}">&larr;&nbsp;Flere tannleger i ${esc(p.fylke)}</a></nav>` : ""}
    <h1>${esc(p.name)}</h1>
    ${p.place ? `<div class="sted">${esc(p.place)}</div>` : ""}
    ${p.badges ? `<div class="merker">${p.badges}</div>` : ""}
    ${p.call || p.book || mapsHref ? `<div class="pr-gjor">${p.call}${p.book}${mapsHref ? `<a class="btn-secondary" href="${esc(mapsHref)}" rel="nofollow noopener" target="_blank">Google Maps</a>` : ""}</div>` : ""}${p.beacon}
  </div>
  ${map || p.hours ? `<aside class="pr-side" aria-label="Kart og åpningstider">${map}${p.hours}</aside>` : ""}
  <div class="pr-hoved">
    ${p.notices}${p.about}${p.keyInfo}${p.specialists}${p.treatments}${p.practical}${p.related}${p.verification}${p.tiles}${p.disclaimer}
  </div>
${p.trap}</main>${map ? dentalV2GatekartWords() : ""}${dentalV2Script("side")}`;
}
