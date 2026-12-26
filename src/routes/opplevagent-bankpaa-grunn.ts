/**
 * What the «Bank på» pages of Opplevagent share: addresses of the packed files,
 * pictures, menu, footer, the film window, and how a page is put on the head
 * the site already writes. No request and no database here.
 */
import { companyFooterLineHtml } from "../services/company-legal";
import { bankpaaBase, bankpaaManifest, hasBankpaaFile } from "../services/opplevagent-bankpaa-filer";
import {
  isBankpaaPreview, isOpplevagentForProdusenterEnabled, isOpplevagentForsideV3Enabled, isOpplevagentHandverksfilmEnabled,
  isOpplevagentProfilV2Enabled,
} from "../services/opplevagent-bankpaa-flags";
import { SLIK_RANGERER_VI_PATH, isProdusentloftetEnabled } from "../services/produsentloftet";
import { serializeJsonForScript } from "../services/safe-script-json";
import { BREV, FELLES, HANDVERK } from "./opplevagent-bankpaa-tekster";

export const FOR_PRODUSENTER_PATH = "/for-produsenter";
export const EKSEMPEL_PATH = "/for-produsenter/eksempel";
export const PREVIEW_END_PATH = "/forhandsvisning/avslutt";
export const KONTAKT_EPOST = "kontakt@opplevagent.no";

export const esc = (s: unknown): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** A text from the list with its {names} filled in. Plain text in, plain text out. */
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : whole));
}

/** The same, where a value is HTML (a link): the text is escaped, the value is not. */
export function fillHtml(text: string, values: Record<string, string>): string {
  return fill(esc(text), values);
}

export const num = (n: number): string => n.toLocaleString("nb-NO");

/** The address of a packed file. */
export const fil = (name: string): string => `${bankpaaBase() ?? "/bankpaa/"}${name}`;

export const produsentPath = (slug: string): string => `/kategori/gardssalg/produsent/${encodeURIComponent(slug)}`;
export const eierPath = (slug: string): string => `/kategori/gardssalg/eier/${encodeURIComponent(slug)}`;
export const mailto = (cls = "tekstlenke"): string => `<a class="${cls}" href="mailto:${KONTAKT_EPOST}">${KONTAKT_EPOST}</a>`;

/** Upright pictures are for windows narrower than 4:5. */
const TALL = "not all and (min-aspect-ratio:4/5)";

/** A picture that fills the window, in a wide and an upright version. */
export function bilde(name: string, alt: string, extra = ""): string {
  return `<picture><source media="${TALL}" srcset="${fil(`bilder/${name}-h.avif`)}" type="image/avif"><source srcset="${fil(`bilder/${name}-b.avif`)}" type="image/avif"><img src="${fil(`bilder/${name}-b.jpg`)}" alt="${esc(alt)}" ${extra}></picture>`;
}

/** A picture in one version. */
export function ettBilde(name: string, alt: string, extra = 'loading="lazy"'): string {
  return `<picture><source srcset="${fil(`bilder/${name}.avif`)}" type="image/avif"><img src="${fil(`bilder/${name}.jpg`)}" alt="${esc(alt)}" ${extra}></picture>`;
}

const LOGO = `<svg viewBox="0 0 52 48" fill="none" aria-hidden="true" focusable="false"><path d="M9 33 L24 11 L43 19 L31 38 Z" stroke="#3cc3b4" stroke-width="2" stroke-linejoin="round" opacity=".55"/><circle cx="9" cy="33" r="4" fill="#3cc3b4"/><circle cx="43" cy="19" r="4" fill="#8f9c68"/><circle cx="31" cy="38" r="4" fill="#d99b3c"/><path d="M24 3 C25.1 8.9 26.9 10.7 32.8 11.8 C26.9 12.9 25.1 14.7 24 20.6 C22.9 14.7 21.1 12.9 15.2 11.8 C21.1 10.7 22.9 8.9 24 3 Z" fill="#ff5d3b"/></svg>`;
const MERKE = `<a class="merke" href="/" aria-label="${esc(FELLES.tilForsiden)}">${LOGO}<span>opplevagent<i>.no</i></span></a>`;

/** Where those who make something are sent: the new page when it is open, otherwise the page every provider has today. */
export const produsentsiden = (): string => (isOpplevagentForProdusenterEnabled() ? FOR_PRODUSENTER_PATH : "/for-tilbydere");

type Side = "forside" | "produsenter" | "profil" | "enkel" | "ute";

export function topp(side: Side): string {
  const doors = isOpplevagentForsideV3Enabled() ? "/#dorer" : "/kategori/gardssalg";
  const links: Array<[string, string, boolean?]> = [
    [doors, FELLES.finnDor],
    ...(isOpplevagentForsideV3Enabled() ? [["/#slik", FELLES.slikSpor], ["/#handverket", FELLES.handverket]] as Array<[string, string]> : []),
    ["/opplevelser", FELLES.alleOpplevelser],
    [produsentsiden(), FELLES.forProdusenter, side === "produsenter"],
  ];
  const html = links.map(([href, text, here]) => `<a href="${href}"${here ? ' aria-current="page"' : ""}>${esc(text)}</a>`).join("");
  return `<header class="topp">${MERKE}<nav aria-label="${esc(FELLES.hovedmeny)}">${html}</nav><details><summary>${esc(FELLES.meny)}</summary><div>${html}</div></details></header>`;
}

const li = (href: string, text: string): string => `<li><a href="${href}">${esc(text)}</a></li>`;

/** The footer has every address today's footer has, and the two other sites the front page names. */
export function bunn(): string {
  return `<footer class="bunn"><div class="ramme">
<div>${MERKE}<p class="om">${esc(FELLES.bunnOm)}</p><p class="firma">${companyFooterLineHtml("nb", { contactHref: "/kontakt" })}</p>
<p class="firma">${fillHtml(FELLES.sostre, { a: `<a href="https://rettfrabonden.com">rettfrabonden.com</a>`, b: `<a href="https://finn-tannlege.com">finn-tannlege.com</a>` })}</p>
<p class="firma"><span>© ${new Date().getFullYear()} Opplevagent</span> <a href="/personvern">${esc(FELLES.personvern)}</a> <a href="/vilkar">${esc(FELLES.vilkar)}</a></p></div>
<div><h2>${esc(FELLES.bunnBesok)}</h2><ul>${li(isOpplevagentForsideV3Enabled() ? "/#dorer" : "/kategori/gardssalg", FELLES.finnDor)}${li("/opplevelser", FELLES.alleOpplevelser)}${li("/#kategorier", FELLES.kategorier)}${isProdusentloftetEnabled() ? li(SLIK_RANGERER_VI_PATH, FELLES.slikRangererVi) : ""}${li("/kontakt", FELLES.kontaktOss)}</ul></div>
<div><h2>${esc(FELLES.bunnTilby)}</h2><ul>${isOpplevagentForProdusenterEnabled() ? li(FOR_PRODUSENTER_PATH, FELLES.forProdusenter) : ""}${li("/for-tilbydere", FELLES.forTilbydere)}${li("/for-tilbydere/finn", FELLES.finnBedriften)}${li("/slik-fungerer-det", FELLES.slikFungererDet)}</ul></div>
<div><h2>${esc(FELLES.bunnAi)}</h2><ul class="kode">${["/llms.txt", "/.well-known/agent-card.json", "/mcp", "/openapi.json", "/api/opplevelser/discover"].map((p) => `<li><a href="${p}">${p.replace(/^\/(?:\.well-known\/)?/, "")}</a></li>`).join("")}</ul></div>
</div></footer>${isBankpaaPreview() ? `<p class="forhand">${esc(FELLES.forhandsvisning)} <a href="${PREVIEW_END_PATH}">${esc(FELLES.avslutt)}</a></p>` : ""}`;
}

/** Moving pictures start by themselves, so there is a button that stops them. Its script shows it when there is something to stop. */
export const stoppknapp = (): string => `<button class="stopp" type="button" hidden aria-label="${esc(FELLES.stopp)}" data-andre="${esc(FELLES.start)}"></button>`;

export type Drikk = keyof typeof HANDVERK;
/** The pictures of each step, the door in front of it, the light behind the door and the length of the film in seconds. */
export const HANDVERK_BILDER: Record<Drikk, { steg: readonly string[]; dor: number; bak: string; sek: number }> = {
  ol: { steg: ["aks", "malt", "mesk", "kok", "gjar", "tanker"], dor: 4, bak: "o", sek: 39 },
  destillat: { steg: ["kar", "brenneri", "svanehals", "kjoler", "fatild", "lager"], dor: 3, bak: "g", sek: 40 },
  sider: { steg: ["eple", "vask", "presse", "saft", "kjeller", "blomst"], dor: 6, bak: "s", sek: 42 },
};
export const DRIKKER = Object.keys(HANDVERK) as Drikk[];

/** Is there a film to show here? Its file is a 404 while the switch is off. The upright film is enough. */
export function harFilm(k: Drikk): boolean {
  return isOpplevagentHandverksfilmEnabled() && hasBankpaaFile(`film/${k}-h.mp4`);
}

/** The attributes of a button that opens a film (js/felles.js). `data-bred`: there is a wide one too. */
export const filmknapp = (k: Drikk): string => `data-film="${k}"${hasBankpaaFile(`film/${k}-b.mp4`) ? " data-bred" : ""} data-tittel="${esc(HANDVERK[k].film)}"`;

export const filmvindu = (): string =>
  DRIKKER.some(harFilm)
    ? `<dialog class="film" aria-label="${esc(FELLES.film)}"><video controls playsinline preload="none"></video><div class="linje"><span></span><button type="button">${esc(FELLES.lukk)}</button></div></dialog>`
    : "";

/** The e-mail a producer gets, as an example. Only the producer's answer opens the door. */
export function brev(til: string, withEmail = false): string {
  const row = (label: string, value: string, cls: string) => `<dt>${esc(label)}</dt><dd class="${cls}">${esc(value)}</dd>`;
  return `<div class="brev"><p class="til">${esc(til)}</p><h2 tabindex="-1">${esc(BREV.tittel)}</h2><dl>${row(BREV.gjest, BREV.gjestV, "b-hvem")}${withEmail ? row(BREV.epost, BREV.epostV, "b-post") : ""}${row(BREV.dag, BREV.dagV, "b-dag")}${row(BREV.antall, BREV.antallV, "b-ant")}</dl><p class="mld">${esc(BREV.melding)}</p><div class="valg" role="group" aria-label="${esc(BREV.svar)}"><button type="button" data-s="ja">${esc(BREV.bekreft)}</button><button type="button" data-s="annet">${esc(BREV.foresla)}</button><button type="button" data-s="nei">${esc(BREV.avsla)}</button></div></div>`;
}

/**
 * From a door in the list to the door on the profile, the picture grows to fill the screen (browsers
 * that know how; the names of the parts are in the styles). In the head itself: from a style file,
 * Chrome finds the rule too late for a page that is still coming in. Only when both pages are open: it
 * takes two.
 */
const OVERGANG = "\n<style id=\"overgang\">@media(prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}</style>";

/** Is there a clip of this name? */
export const harKlipp = (name: string): boolean => Object.hasOwn(bankpaaManifest()?.files ?? {}, `klipp/${name}.mp4`);

/** What goes in the head for one of the pages, after everything the site writes there itself. */
export function hodeFiler(page: "forside" | "produsenter" | "eksempel" | "profil", hero: string): string {
  const pre = (name: string, media: string) =>
    `<link rel="preload" as="image" href="${fil(`bilder/${name}.avif`)}" type="image/avif" media="${media}" fetchpriority="high">`;
  return `<link rel="preload" href="${fil("font/bricolage.woff2")}" as="font" type="font/woff2" crossorigin>
${pre(`${hero}-b`, "(min-aspect-ratio:4/5)")}${pre(`${hero}-h`, TALL)}
<link rel="stylesheet" href="${fil(`css/${page}.css`)}">${(page === "forside" || page === "profil") && isOpplevagentForsideV3Enabled() && isOpplevagentProfilV2Enabled() ? OVERGANG : ""}`;
}

/** The page's script, with the words it is to say and the clips there are. */
export function skript(page: "forside" | "produsenter" | "eksempel" | "profil", data: unknown): string {
  const klipp = Object.keys(bankpaaManifest()?.files ?? {}).filter((f) => f.startsWith("klipp/")).map((f) => f.slice("klipp/".length, -".mp4".length));
  return `<script type="application/json" id="bp-data">${serializeJsonForScript({ side: data, klipp })}</script>
<script type="module" src="${fil(`js/${page}.js`)}"></script>`;
}

/**
 * The new body and styles on the head the page has today: title, description,
 * canonical, languages, sharing pictures and JSON-LD stay letter for letter.
 * `html` is the whole page as before; its first <style> is where the head's
 * own content ends.
 */
export function medNyKropp(html: string, files: string, body: string): string | null {
  const style = html.indexOf("<style>");
  const end = html.indexOf("</head>");
  if (style < 0 || end < style) return null;
  return `${html.slice(0, style)}${files}\n</head>\n<body>\n${body}\n</body>\n</html>`;
}
