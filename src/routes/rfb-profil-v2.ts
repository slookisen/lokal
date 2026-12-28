/**
 * A producer's profile in the look of Rett fra Bonden's new pages (A2A
 * dev-request 2026-12-24-rfb-nye-undersider-kart-og-profiler, S3), behind
 * RFB_PROFIL_V2_ENABLED (services/rfb-nye-forsider-flags.ts), in English
 * behind RFB_ENGELSK_V2_ENABLED too.
 *
 * Top to bottom: the name, what they sell and the ways to reach them, over the
 * land around the farm; on paper what the profile says, with the contact
 * details beside it; the nearest producers on the map; the offer to whoever
 * owns the farm; questions and answers; other producers of the same kind.
 *
 * It says what the profile has always said. routes/seo.ts works out every fact
 * and every owner's choice for both looks and hands over the finished pieces;
 * this file puts them in place, with a picture for whoever gets no 3D map.
 * Everything a visitor or a machine reads is in the HTML and visible without
 * script. The few new words are in rfb-undersider-tekster.ts.
 */
import { kart3dEntryUrl } from "../services/rfb-kart-filer";
import type { MapNeighbour, MapPoint } from "../services/rfb-kart";
import { serializeJsonForScript } from "../services/safe-script-json";
import { isSeasonalEntry, WEEKDAY_NAMES, type OpeningHoursEntry } from "../utils/opening-hours";
import { RFB_KART_POINTS_PATH, RFB_KART_SEARCH_PATH } from "./rfb-kart";
import { kartkortButton, kartkortForScript, kartlagCss, searchSentences } from "./rfb-kartkort";
import { esc, fill, nyeForsiderCss, picture } from "./rfb-nye-forsider-grunn";
import { adresse, tekster, type SideLang } from "./rfb-engelske-tekster";

/** A button at the top. `track`: what the page's own click counter calls it; `out`: opens in a new tab. */
export interface ProfileAction { href: string; text: string; detail?: string; track?: "phone" | "email"; out?: boolean; /** Not for crawlers to follow. */ nofollow?: boolean; id?: string }
/** One part of the paper: its heading as on the page today, and its finished content. */
export interface ProfilePart { heading: string; html: string; kind?: string }

export interface RfbProfilV2Input {
  /** The page's language; Norwegian when it is left out. */
  lang?: SideLang;
  id: string;
  name: string;
  city: string;
  /** Home and the place, before the name. */
  crumbs: Array<{ name: string; href: string }>;
  addressLine: string;
  answer: string | null;
  /** `primaryNb`, `secondaryNb`: written in Norwegian, on a page that is not. */
  description: { primary: string; secondary: string | null; primaryNb?: boolean; secondaryNb?: boolean } | null;
  /** What the page says about a text that is not in its own language, and more about it. */
  originalNote?: { text: string; more: string } | null;
  /** Finished badges: the owner's and the register's, and the kinds of goods with the search for them. */
  badges: string[];
  kinds: Array<{ label: string; href: string }>;
  debioApprovalHtml: string;
  updated: { iso: string; text: string } | null;
  actions: ProfileAction[];
  orderButtonHtml: string;
  contactHeading: string;
  contactItems: string[];
  noContact: string;
  vcardHref: string;
  source: string;
  disclaimer: string | null;
  products: { count: number; dateLineHtml: string; html: string } | null;
  hours: { heading: string; list: readonly OpeningHoursEntry[]; html: string; today: number | null; todayText: string } | null;
  /** `alone`: only the tiles that the page's script fills in; the part is not seen until one of them is. */
  activity: { heading: string; html: string; tilesHtml: string; alone: boolean } | null;
  parts: ProfilePart[];
  ownerHtml: string;
  faqHtml: string;
  /** Other producers of the same kind; and of the same place, for a producer that is not on the map. */
  othersHtml: string[];
  map: { point: MapPoint; near: MapNeighbour[] } | null;
  /** Every kind of goods, key and name, for the cards. */
  allKinds: Array<{ key: string; label: string }>;
  searchButton: string;
  /** Where the ground close to the farms is served, or null when this server has none (services/rfb-terreng.ts). */
  groundUrl: string | null;
  scriptHtml: string;
  /** The panel of «Veien dit» (rfb-veien-felt.ts), or "" as long as the button is only a link. */
  veienHtml?: string;
}

/** The small pictures before a word («🌱 Økologisk»): the new look does without them. They stand as codes in the HTML. The stars of a review stay. */
const plain = (html: string): string => html.replace(/(>|^)\s*(?:&#(?!11088;)(?:x[\da-f]+|\d{4,6});\s*)+/gi, "$1");

/** «Aarvik Gard — Bjørnafjorden»: the place smaller, under the name. The dash stays for whoever reads the text. */
function heading(name: string): string {
  const dash = name.slice(3).search(/\s[—–]\s/) + 3;
  const parts = dash > 2 ? [name, name.slice(0, dash), name.slice(dash, dash + 3), name.slice(dash + 3)] : null;
  const longest = Math.max(...(parts ? parts[1] : name).split(/[\s/-]+/).map((w) => w.length));
  const long = (parts ? parts[1] : name).length > 26 ? " pf2-langt" : "";
  return `<h1 class="pf2-navn${long}" style="--lengst:${longest}" translate="no">${parts ? `${esc(parts[1])}<small><span class="pf2-lyd">${esc(parts[2])}</span>${esc(parts[3])}</small>` : esc(name)}</h1>`;
}

/** The first sentence or two large, the rest as running text. */
export function splitLede(text: string): [string, string] {
  if (text.length <= 230) return [text, ""];
  let end = 0;
  for (const m of text.matchAll(/[.!?](?=\s+\p{Lu})/gu)) {
    if (m.index + 1 > 230) break;
    end = m.index + 1;
  }
  return end >= 50 ? [text.slice(0, end), text.slice(end).trim()] : ["", text];
}

/** The week side by side, when every line is plain opening hours on weekdays; else the lines as they are written. */
function hours(h: NonNullable<RfbProfilV2Input["hours"]>, lang: SideLang): string {
  const plainWeek = h.list.length > 0 && h.list.every((e) => e.days.length && e.open !== undefined && e.close !== undefined && !e.note && !isSeasonalEntry(e));
  const inner = plainWeek ? `<dl class="pf2-uke">${WEEKDAY_NAMES[lang].map((day, d) => {
    const open = h.list.filter((e) => (e.days as readonly number[]).includes(d));
    const today = d === h.today;
    const name = `<dt>${esc(day)}${today ? ` <small>${esc(h.todayText)}</small>` : ""}</dt>`;
    return `<div class="${[open.length ? "" : "pf2-uten", today ? "pf2-idag" : ""].filter(Boolean).join(" ")}">${name}<dd>${open.map((e) => `<span>${esc(e.open)} – ${esc(e.close)}</span>`).join(" ") || "–"}</dd></div>`;
  }).join("")}</dl>` : `<div class="hrs-grid">${h.html}</div>`;
  return part({ heading: h.heading, html: inner, kind: "timer" });
}

const part = (p: ProfilePart): string => `<section${p.kind ? ` class="pf2-${p.kind}"` : ""}><h2>${esc(p.heading)}</h2>${plain(p.html)}</section>`;

function action(a: ProfileAction, first: boolean): string {
  return `<a class="pf2-knapp${first ? " pf2-gull" : ""}"${a.id ? ` id="${a.id}"` : ""} href="${esc(a.href)}"${a.track ? ` data-track-kind="${a.track}"` : ""}${a.out ? ' target="_blank" rel="noopener"' : ""}${a.nofollow ? ' rel="nofollow"' : ""}>${esc(a.text)}${a.detail ? ` <span class="pf2-nummer">${esc(a.detail)}</span>` : ""}</a>`;
}

/** Kilometres as the front page writes them. */
const away = (n: MapNeighbour): string => [n.point.place ?? "", n.km === null ? "" : n.km < 1 ? "< 1 km" : `${n.km} km`].filter(Boolean).join(" · ");

export function renderRfbProfilV2(i: RfbProfilV2Input): string {
  const lang = i.lang ?? "no";
  const { K, P } = tekster(lang);
  const script = kart3dEntryUrl("profil");
  const { point, near } = i.map ?? { point: null, near: [] };
  const forScript = {
    id: point?.id ?? null,
    naboer: near.map((n) => n.point.id),
    tekst: { stans: K.K23, start: K.K24, svar: searchSentences(lang) },
    adresser: { punkter: adresse(RFB_KART_POINTS_PATH, lang), sok: adresse(RFB_KART_SEARCH_PATH, lang), bakke: i.groundUrl, kart: script !== null },
    ...kartkortForScript(i.searchButton, i.allKinds, lang),
  };
  const buttons = i.actions.map((a, n) => action(a, n === 0 && !i.orderButtonHtml)).join(" ");
  const lede = i.description ? splitLede(i.description.primary) : null;
  const nb = (it: boolean | undefined): string => (it ? ' lang="nb"' : "");
  const badges = i.badges.map((b) => plain(b));
  const about = lede || i.kinds.length || badges.length ? `<section class="pf2-om">
          ${lede ? `${lede[0] ? `<p class="pf2-stor"${nb(i.description?.primaryNb)}>${esc(lede[0])}</p>` : ""}${lede[1] ? `<p${nb(i.description?.primaryNb)}>${esc(lede[1])}</p>` : ""}${i.description?.secondary ? `<p${nb(i.description.secondaryNb)}>${esc(i.description.secondary)}</p>` : ""}${i.originalNote ? `<p class="pf2-kilde" title="${esc(i.originalNote.more)}">${esc(i.originalNote.text)}</p>` : ""}` : ""}
          ${i.kinds.length || badges.length ? `<ul class="pf2-merker">${i.kinds.map((k) => `<li><a href="${esc(k.href)}">${esc(k.label)}</a></li>`).join("")}${badges.map((b) => `<li>${b}</li>`).join("")}</ul>` : ""}
          ${i.debioApprovalHtml}
        </section>` : "";

  const top = `<section class="pf2-topp" id="pf2-topp" data-kart>
      <div class="pf2-sti">${i.crumbs.map((c) => `<a href="${esc(c.href)}">${esc(c.name)}</a><i aria-hidden="true">/</i>`).join("")}<span>${esc(i.name)}</span></div>
      <div class="pf2-ord">
        ${heading(i.name)}
        ${i.addressLine ? `<p class="pf2-hvor">${esc(i.addressLine)}</p>` : ""}
        ${i.answer ? `<p class="pf2-svar">${esc(i.answer)}</p>` : ""}
        <div class="pf2-knapper">${plain(i.orderButtonHtml)}${buttons}</div>${i.veienHtml ?? ""}
      </div>
      ${point ? `<p class="pf2-note">${esc(point.exact ? P.omtrent : P.omraade)}</p>` : ""}
      ${kartkortButton(lang)}<button type="button" class="v3-stans" id="v3-stans" hidden><i aria-hidden="true"></i><span>${esc(K.K23)}</span></button>
    </section>`;

  const activity = i.activity ? `<section class="pf2-aktivitet${i.activity.alone ? " pf2-venter" : ""}"><h2>${esc(i.activity.heading)}</h2>${plain(i.activity.html)}${i.activity.tilesHtml ? `<div class="pf-stats">${i.activity.tilesHtml}</div>` : ""}</section>` : "";
  const rest = [
    i.products ? `<section class="pf2-varer"><h2>${esc(P.produkter)}</h2>${i.products.dateLineHtml}<div class="prod-grid${i.products.count > 5 ? " pf2-to" : ""}">${plain(i.products.html)}</div></section>` : "",
    i.hours ? hours(i.hours, lang) : "",
    ...i.parts.map(part),
  ].filter(Boolean).join("\n          ");
  // What the page says of the producer, how to reach it, and then the rest: in this order on a phone. On a wide screen
  // the contact stands beside both. «Aktivitet» (the counts, and a rating when there is one) is last on the page.
  const paper = `<div class="pf2-papir">
      <div class="pf2-spalter">
        ${about ? `<div class="pf2-hoved pf2-forst">
          ${about}
        </div>` : ""}
        <aside class="pf2-kontakt" aria-labelledby="pf2-kontakt-t"><h2 id="pf2-kontakt-t">${esc(i.contactHeading)}</h2>
          ${i.contactItems.join("") || `<p>${esc(i.noContact)}</p>`}
          <a class="pf2-knapp pf2-lys" href="${esc(i.vcardHref)}">${esc(P.kontaktkort)}</a>
          <p class="pf2-kilde">${esc(i.source)}${i.updated ? `<br><time datetime="${esc(i.updated.iso)}" class="updated-at">${esc(i.updated.text)}</time>` : ""}</p>
          ${i.disclaimer ? `<p class="pf2-kilde">${esc(i.disclaimer)}</p>` : ""}
        </aside>
        ${rest ? `<div class="pf2-hoved pf2-resten">
          ${rest}
        </div>` : ""}
      </div>
    </div>`;

  const neighbours = near.length ? `<section class="pf2-naboer" id="pf2-naboer" data-kart aria-labelledby="pf2-naboer-t">
      <div class="pf2-glass"><h2 id="pf2-naboer-t">${esc(P.naboene)}</h2>
        <p>${esc(fill(P.naboeneUnder, { sted: point?.place || i.city || i.name }))} <span class="pf2-bare-3d">${esc(P.naboeneTrykk)}</span></p>
        <ol>${near.map((n) => `<li data-id="${esc(n.point.id)}"><a href="${esc(n.point.path)}"><b translate="no">${esc(n.point.name)}</b> <span>${esc(away(n))}</span></a></li>`).join("")}</ol>
      </div>
    </section>` : "";

  return `
  ${script ? `<script type="module" src="${script}"></script>` : ""}
  <main class="v3 pf2" id="v3">
    <div class="v3-film">
      <div class="v3-scene" id="v3-scene" aria-hidden="true">
        ${picture("norge-bred.webp", "norge-hoy.webp", 'fetchpriority="high"')}
        <canvas hidden></canvas>
      </div>
      ${top}
      ${paper}
      ${neighbours}
    </div>
    <div class="pf2-papir pf2-etter">
      ${i.ownerHtml}
      ${i.faqHtml}
      ${i.othersHtml.map(plain).join("\n      ")}
      ${activity}
      <p class="pf2-kilde">${esc(K.K25)}.${i.groundUrl ? ` ${esc(P.bakken)}.` : ""}</p>
    </div>
    <script type="application/json" id="pf2-data">${serializeJsonForScript(forScript)}</script>
    ${i.scriptHtml}
  </main>`;
}

/** Added after the shell's own styles, on this page only. */
export const rfbProfilV2Css = (): string => nyeForsiderCss() + kartlagCss() + PROFIL_CSS;

const PROFIL_CSS = `
  .pf2 { overflow-wrap: anywhere; --blad: #2D5016; --blekk: #16280f; --dus: #46553e; --strek: #d9d8c6; background: var(--papir); }
  .pf2 dl, .pf2 dd, .pf2 h3 { margin: 0; }
  .pf2-lyd { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }

  /* The land around the farm, with the name on it. */
  .pf2-topp { position: relative; min-height: 100vh; min-height: 100svh; display: flex; flex-direction: column; justify-content: space-between; gap: 40px; padding: 68px var(--kant) 78px; }
  .pf2-topp::before { content: ""; position: absolute; inset: 0; z-index: -1; pointer-events: none; background: linear-gradient(8deg, rgba(4,18,24,.9), rgba(4,18,24,.6) 28%, rgba(4,18,24,0) 60%), linear-gradient(rgba(4,18,24,.5), rgba(4,18,24,0) 18%); transition: opacity .4s; }
  .pf2-sti { display: flex; flex-wrap: wrap; align-items: center; gap: 0 9px; font-size: 15px; text-shadow: 0 1px 8px rgba(4,18,24,.8); }
  .pf2-sti a { display: inline-flex; align-items: center; justify-content: center; min-width: 44px; min-height: 44px; text-decoration: none; } .pf2-sti a:hover { text-decoration: underline; text-underline-offset: 4px; } .pf2-sti i { font-style: normal; opacity: .6; }
  .pf2-ord { max-width: 820px; transition: opacity .35s; }
  .pf2 .pf2-navn { --stor: clamp(38px, min(6.2vw, 12vh), 92px); font-size: min(var(--stor), calc((100vw - 44px) / (var(--lengst) * .56))); letter-spacing: -.045em; line-height: .95; overflow-wrap: break-word; }
  .pf2 .pf2-langt { --stor: clamp(34px, min(4.9vw, 9.6vh), 72px); }
  .pf2-navn small { display: block; margin-top: .22em; font-size: max(.46em, 20px); font-weight: 500; letter-spacing: -.03em; line-height: 1.05; }
  .pf2-hvor { margin-top: 14px !important; font-size: clamp(17px, 1.5vw, 21px); font-weight: 600; }
  .pf2-svar { margin-top: 8px !important; font-size: clamp(17px, 1.45vw, 21px); line-height: 1.42; max-width: 34em; }
  .pf2-knapper { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 24px; }
  .pf2-knapp, .pf2-knapper .btn-p { display: inline-flex; align-items: center; justify-content: center; min-height: 50px; padding: 0 22px; border: 1px solid rgba(246,243,234,.45); border-radius: 14px; background: rgba(6,26,33,.62); color: #fff !important; font-size: 17px; font-weight: 600; text-decoration: none; transform: none; transition: background .2s, border-color .2s; }
  .pf2-knapp:hover { background: rgba(6,26,33,.92); border-color: #fff; text-decoration: none; }
  .pf2-gull, .pf2-knapper .btn-p { background: var(--glod); border-color: var(--glod); color: #2a1804 !important; } .pf2-gull:hover, .pf2-knapper .btn-p:hover { background: #ffc885; transform: none; }
  .pf2-lys { background: none; border-color: #b8c0a2; color: #1a3d0a !important; } .pf2-lys:hover { background: none; border-color: #1a3d0a; }
  .pf2-nummer { margin-left: 9px; font-weight: 500; font-variant-numeric: tabular-nums; }
  .pf2 .pf2-note { display: none; position: absolute; right: var(--kant); bottom: 88px; max-width: 15em; font-size: 14px; line-height: 1.35; text-align: right; text-shadow: 0 1px 8px rgba(4,18,24,.95); transition: opacity .35s; }
  .pf2-paa .pf2-note { display: block; }
  .pf2-bare-3d { display: none; } .pf2-paa .pf2-bare-3d { display: inline; }
  .pf2-topp .v3-stans, .pf2-topp .kl-knapp { bottom: 34px; }

  /* On paper: what the profile says. */
  .pf2-papir { position: relative; padding: clamp(40px, 5.5vw, 84px) var(--kant); border-radius: 30px 30px 0 0; margin-top: -30px; background: var(--papir); color: var(--blekk); }
  .pf2-papir :focus-visible { outline-color: var(--blad); }
  .pf2-papir h2 { color: var(--gran); font-size: clamp(28px, 3vw, 44px); font-weight: 600; letter-spacing: -.03em; line-height: 1.02; text-align: left; }
  .pf2-papir a:not([class]), .pf2-kontakt .ct-val a { color: var(--blad); font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }
  .pf2-spalter { --rad: clamp(44px, 5vw, 72px); display: grid; grid-template-columns: minmax(0, 1fr) 380px; grid-template-rows: auto 1fr; column-gap: clamp(36px, 6vw, 96px); align-items: start; }
  .pf2-hoved { grid-column: 1; } .pf2-forst + .pf2-kontakt + .pf2-resten { margin-top: var(--rad); } .pf2-kontakt { grid-column: 2; grid-row: 1 / span 2; }
  .pf2-hoved { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--rad); }
  .pf2-hoved > section > h2 + *, .pf2-aktivitet > h2 + * { margin-top: 20px; }
  .pf2-om p + p { margin-top: 14px; } .pf2-om p { font-size: 18px; line-height: 1.6; max-width: 40em; } .pf2-om .pf2-stor { font-size: clamp(21px, 2vw, 29px); line-height: 1.36; letter-spacing: -.015em; max-width: none; }
  .pf2-om .pf-debio { margin-top: 16px; font-size: 16px; } .pf2-om .pf-debio a { color: var(--blad); font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }
  .pf2 .pf2-merker { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 22px; }
  .pf2-merker a, .pf2-merker .badge { display: inline-flex; align-items: center; min-height: 44px; padding: 0 17px; border-radius: 22px; background: #e8edda; color: var(--gran); font-size: 17px; font-weight: 600; text-decoration: none; }
  .pf2-merker .badge { background: none; box-shadow: inset 0 0 0 1px #b8c0a2; } .pf2-merker .badge-v { box-shadow: inset 0 0 0 2px var(--blad); }
  .pf2 .pf2-merker a:hover { background: #d8e2c2; text-decoration: none; }

  .pf2-varer .prod-dates { margin: 12px 0 0 !important; font-size: 15px !important; line-height: 1.45; color: var(--dus) !important; }
  .pf2 .prod-grid { display: block; border-top: 2px solid var(--gran); column-gap: 44px; }
  .pf2 .pf2-to { columns: 2; }
  .pf2 .prod-item { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: baseline; gap: 0 14px; padding: 13px 0; border-radius: 0; border-bottom: 1px solid var(--strek); background: none; break-inside: avoid; }
  .pf2 .prod-name { font-size: clamp(19px, 1.7vw, 24px); font-weight: 600; letter-spacing: -.02em; line-height: 1.2; overflow-wrap: anywhere; }
  .pf2 .prod-variants, .pf2 .prod-stock { font-size: 15px !important; letter-spacing: 0; line-height: 1.4; color: var(--dus) !important; } .pf2 .prod-stock { grid-column: 1 / -1; }
  .pf2 .prod-price { font-size: 17px; font-weight: 600; color: var(--blekk); } .pf2 .prod-price[data-price-not-given] { font-weight: 400; color: var(--dus); }
  .pf2 .prod-meta { display: flex; gap: 8px; align-items: baseline; } .pf2 .prod-meta:empty { display: none; }
  .pf2 .prod-season, .pf2 .prod-org { padding: 0; background: none; font-size: 16px; font-weight: 400; color: var(--dus); } .pf2 .prod-org { color: var(--blad); font-weight: 600; }

  .pf2-uke { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; }
  .pf2-uke > div { min-height: 104px; padding: 12px 4px; border-radius: 14px; background: #e8edda; text-align: center; }
  .pf2-uke dt { font-size: 15px; font-weight: 600; } .pf2-uke dt small { display: block; font-size: 14px; font-weight: 600; line-height: 1.2; color: var(--blad); } .pf2-uke dd { margin-top: 8px; font-size: 15.5px; line-height: 1.35; font-variant-numeric: tabular-nums; } .pf2-uke dd span { display: block; }
  .pf2-uke .pf2-uten { background: none; box-shadow: inset 0 0 0 1px var(--strek); color: var(--dus); } .pf2-uke .pf2-idag { box-shadow: inset 0 0 0 2px var(--blad); }
  .pf2 .hrs-grid { display: grid; grid-template-columns: minmax(130px, auto) 1fr; border-top: 2px solid var(--gran); }
  .pf2 .hrs-day, .pf2 .hrs-time { margin: 0; padding: 12px 14px 12px 0; border-bottom: 1px solid var(--strek); border-radius: 0; background: none; font-size: 17px; color: var(--blekk); } .pf2 .hrs-day:only-child { grid-column: 1 / -1; font-weight: 400; } .pf2 .hrs-open { font-size: 15px; color: var(--blad); } .pf2 .hrs-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--blad); animation: none; } .pf2 .hrs-open { display: inline-flex; align-items: center; gap: 6px; margin-left: 10px; }

  /* The smaller parts: pictures, season, delivery, approvals, links, languages, reviews. */
  .pf2 .img-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; } .pf2 .img-item img { display: block; width: 100%; height: auto; aspect-ratio: 4 / 3; object-fit: cover; border-radius: 16px; background: #e8edda; }
  .pf2 .season-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 6px 20px; padding: 13px 0; border-top: 1px solid var(--strek); } .pf2 .season-name { font-size: 18px; font-weight: 600; } .pf2 .season-live { display: none; }
  .pf2 .season-bar { display: flex; gap: 3px; } .pf2 .season-bar span { display: grid; place-items: center; width: 27px; height: 27px; border-radius: 8px; font-size: 14px; font-weight: 600; } .pf2 .sm-on { background: #cfdcb6; color: var(--gran); } .pf2 .sm-now { background: var(--blad); color: #fff; } .pf2 .sm-off { background: none; color: #6b7663; } .pf2 .season-note { grid-column: 1 / -1; font-size: 16px; color: var(--dus); }
  .pf2 .del-item { padding: 11px 0; border-top: 1px solid var(--strek); font-size: 17px; }
  .pf2 .certs-row, .pf2 .aff-grid, .pf2 .ext-links, .pf2 .lang-row, .pf2 .act-terms, .pf2 .act-badges { display: flex; flex-wrap: wrap; gap: 8px; }
  .pf2 .cert-item, .pf2 .aff-item, .pf2 .ext-link, .pf2 .lang-tag { display: inline-flex; align-items: center; min-height: 44px; padding: 8px 17px; border: 1px solid #b8c0a2; border-radius: 22px; background: none; color: var(--gran); font-size: 16.5px; font-weight: 600; line-height: 1.25; text-decoration: none; }
  .pf2 .cert-item > span:first-child, .pf2 .aff-icon, .pf2 .ct-icon, .pf2 .pf-stat-icon { display: none; }
  .pf2 a.aff-item:hover, .pf2 a.ext-link:hover { background: #e8edda; border-color: var(--gran); } .pf2 .affiliation-pending { border-style: dashed; } .pf2 .aff-labels { margin-left: 7px; font-weight: 400; }
  .pf2 .review-item { padding: 18px 0; border-top: 1px solid var(--strek); } .pf2 .review-text { font-size: 18px; line-height: 1.5; } .pf2 .review-author { margin-top: 6px; font-size: 15px; color: var(--dus); }

  .pf2 .act-grid { display: flex; flex-wrap: wrap; gap: 14px 52px; } .pf2 .act-stat strong { display: block; font-size: 60px; font-weight: 600; letter-spacing: -.05em; line-height: 1; color: #9a5a0e; font-variant-numeric: tabular-nums; } .pf2 .act-stat small { display: block; margin-top: 6px; font-size: 16px; color: var(--dus); }
  .pf2 .act-sub { margin: 24px 0 10px; font-size: 17px; font-weight: 600; color: var(--gran); } .pf2 .act-term, .pf2 .act-badge { padding: 6px 13px; border-radius: 16px; background: #e8edda; color: var(--gran); font-size: 16px; }
  .pf2 .pf-stats { display: flex; flex-wrap: wrap; gap: 18px 44px; margin-top: 26px; } .pf2 .pf-stat[data-stat] { display: none; } .pf2 .pf-stat strong { display: block; font-size: 30px; font-weight: 600; letter-spacing: -.03em; line-height: 1.1; color: #9a5a0e; font-variant-numeric: tabular-nums; } .pf2 .pf-stat small { display: block; margin-top: 3px; font-size: 16px; line-height: 1.35; } .pf2 .pf-stat-meta { font-size: 15px; color: var(--dus); }
  .pf2-venter:not(:has(.pf-stat:not([data-stat]), .pf-stat[style*="flex"])) { display: none; }

  .pf2-kontakt { position: sticky; top: 24px; padding: 28px; border-radius: 24px; background: #fffdf6; box-shadow: 0 0 0 1px #e6e3d2, 0 24px 60px -38px rgba(22,40,15,.6); }
  .pf2-kontakt h2 { font-size: 26px; margin-bottom: 14px; } .pf2-kontakt .ct-item { padding: 11px 0; border-top: 1px solid var(--strek); } .pf2-kontakt .ct-label { font-size: 14px; color: var(--dus); } .pf2-kontakt .ct-val { font-weight: 600; overflow-wrap: anywhere; } .pf2-kontakt .ct-val a { display: inline-block; padding-block: 5px; }
  .pf2-kontakt .pf2-knapp { width: 100%; margin-top: 12px; }
  .pf2-kontakt form { margin-top: 8px; font-weight: 400; } .pf2-kontakt form input, .pf2-kontakt form textarea { min-height: 44px; border-color: #8d9884 !important; border-radius: 10px !important; background: #fff; } .pf2-kontakt form p { font-size: 15px !important; color: var(--dus) !important; } .pf2-kontakt form button { min-height: 48px; border-radius: 12px !important; background: var(--blad) !important; font-size: 17px; }
  .pf2 .pf2-kilde { margin-top: 18px; font-size: 14.5px; line-height: 1.45; color: var(--dus); } .pf2 .pf2-kilde + .pf2-kilde { margin-top: 8px; }

  /* «Naboene»: the map again, with the nearest lights. */
  .pf2-naboer { position: relative; min-height: 100vh; min-height: 100svh; display: flex; align-items: center; padding: 72px var(--kant) 110px; }
  .pf2-glass { width: min(440px, 100%); padding: 28px 28px 14px; border-radius: 26px; background: rgba(6,26,33,.86); transition: opacity .35s; } .pf2-glass h2 { font-size: clamp(32px, 3.4vw, 50px); } .pf2-glass > p { margin-top: 10px; } .pf2 .pf2-glass ol { margin-top: 16px; }
  .pf2-glass li a { display: grid; grid-template-columns: 14px minmax(0, 1fr) auto; gap: 0 12px; align-items: center; min-height: 50px; padding: 8px 0; border-top: 1px solid rgba(246,243,234,.2); text-decoration: none; } .pf2-glass li a::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--glod); transition: box-shadow .2s; }
  .pf2-glass li a:hover::before, .pf2-glass li a:focus-visible::before, .pf2-glass .pf2-her a::before { box-shadow: 0 0 0 5px rgba(255,180,94,.3); } .pf2-glass b { font-weight: 600; line-height: 1.25; overflow-wrap: anywhere; } .pf2-glass li a:hover b { text-decoration: underline; text-underline-offset: 4px; } .pf2-glass li span { font-size: 15px; text-align: right; }

  .pf2-etter { display: grid; grid-template-columns: minmax(0, 1fr); gap: clamp(48px, 6vw, 88px); }
  .pf2 .claim-hero, .pf2 .claim-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 22px 40px; margin: 0; padding: clamp(26px, 3.6vw, 46px) !important; border-radius: 26px; background: var(--gran); color: var(--papir); text-align: left; }
  .pf2 .claim-hero > div, .pf2 .claim-bar > div { flex: 1 1 420px; max-width: 36em; } .pf2 .claim-hero h2, .pf2 .claim-bar h3 { color: var(--papir); font-size: clamp(25px, 2.5vw, 36px) !important; font-weight: 600; letter-spacing: -.03em; line-height: 1.08; } .pf2 .claim-hero p, .pf2 .claim-bar p { margin-top: 12px; font-size: 17px !important; opacity: 1; }
  .pf2 .claim-hero-more a { display: inline-block; padding-block: 9px; color: var(--papir); text-decoration: underline; text-underline-offset: 4px; }
  .pf2 a.claim-hero-btn, .pf2 a.claim-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 52px; padding: 0 26px !important; border-radius: 14px; background: var(--papir); color: var(--gran); font-size: 17px !important; font-weight: 600; text-decoration: none; white-space: nowrap; } .pf2 a.claim-hero-btn:hover, .pf2 a.claim-btn:hover { background: #fff; }
  .pf2 .claim-hero :focus-visible, .pf2 .claim-bar :focus-visible { outline-color: var(--glod); }
  .pf2 .faq { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: 0 44px; max-width: none; margin: 0; padding: 0; } .pf2 .faq h2 { grid-column: 1 / -1; margin-bottom: 22px; }
  .pf2 .faq-item { max-width: none; margin: 0; padding: 18px 0 20px; border-top: 2px solid var(--gran); } .pf2 .faq-item h3 { font-size: 19px; font-weight: 600; line-height: 1.25; letter-spacing: -.01em; color: var(--gran); } .pf2 .faq-item p { margin-top: 8px; font-size: 17px; line-height: 1.5; color: #36452f; overflow-wrap: anywhere; }
  .pf2 .rp-sec { max-width: none; margin: 0; padding: 0; } .pf2 .rp-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: 0 44px; margin-top: 20px; }
  .pf2 .rp-card { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 14px; align-items: baseline; align-content: start; padding: 15px 0 17px; border: 0; border-top: 1px solid var(--strek); border-radius: 0; background: none; color: var(--blekk); text-decoration: none; }
  .pf2 .rp-name { margin: 0; font-size: 19px; font-weight: 600; line-height: 1.25; color: var(--gran); overflow-wrap: anywhere; } .pf2 .rp-card:hover { transform: none; box-shadow: none; } .pf2 .rp-card:hover .rp-name { text-decoration: underline; text-underline-offset: 4px; } .pf2 .rp-city { margin: 0; font-size: 15px; color: var(--dus); text-align: right; } .pf2 .rp-preview { grid-column: 1 / -1; font-size: 16px; line-height: 1.42; color: #36452f; }

  /* With a card open, or the map alone, the page's words step back. */
  .kl-med-kort .pf2-topp::before { opacity: 0; } .kl-med-kort .pf2-ord, .kl-med-kort .pf2-note, .kl-med-kort .pf2-glass { opacity: 0; visibility: hidden; transition: opacity .35s, visibility 0s .35s; }
  .kl-i-kartet .v3-film > :not(.v3-scene) { visibility: hidden; }

  @media (max-width: 1100px) { .pf2-spalter { grid-template-columns: minmax(0, 1fr) 320px; } }
  @media (max-width: 899px) {
    .pf2 { --kant: 20px; }
    .pf2-topp { min-height: 100svh; padding: 62px 20px 92px; }
    .pf2-topp::before { background: linear-gradient(rgba(4,18,24,.42), rgba(4,18,24,0) 20%, rgba(4,18,24,0) 34%, rgba(4,18,24,.74) 58%, rgba(4,18,24,.95)); }
    .pf2-sti span, .pf2-sti i:last-of-type { display: none; }
    .pf2 .pf2-navn { --stor: clamp(34px, 11vw, 58px); } .pf2 .pf2-langt { --stor: clamp(30px, 8.6vw, 46px); }
    .pf2-knapper { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 18px; } .pf2-knapper .pf2-knapp, .pf2-knapper .btn-p { padding: 0 12px; } .pf2-knapper > :last-child:nth-child(odd) { grid-column: 1 / -1; }
    .pf2-nummer { display: none; }
    .pf2 .pf2-note { top: 112px; bottom: auto; right: 20px; max-width: 11em; }
    .pf2-topp .v3-stans { bottom: 44px; } .pf2-topp .kl-knapp { bottom: 44px; }
    .pf2-papir { border-radius: 24px 24px 0 0; } .pf2-spalter { grid-template-columns: minmax(0, 1fr); grid-template-rows: none; } .pf2-kontakt { grid-column: 1; grid-row: auto; position: static; padding: 22px 20px; } .pf2-kontakt:not(:first-child), .pf2-resten { margin-top: var(--rad); }
    .pf2 .pf2-to { columns: 1; }
    .pf2-uke { grid-template-columns: minmax(0, 1fr); gap: 0; border-top: 2px solid var(--gran); } .pf2-uke > div { display: flex; justify-content: space-between; align-items: baseline; gap: 14px; min-height: 0; padding: 11px 0; border-bottom: 1px solid var(--strek); border-radius: 0; background: none; text-align: left; } .pf2-uke dt, .pf2-uke dd { font-size: 17px; } .pf2-uke dd { margin: 0; text-align: right; } .pf2-uke dt small { display: inline; margin-left: 9px; font-size: 15px; } .pf2-uke .pf2-uten, .pf2-uke .pf2-idag { box-shadow: none; } .pf2-uke .pf2-uten { display: none; }
    .pf2 .img-grid { grid-template-columns: 1fr 1fr; } .pf2 .season-row { grid-template-columns: minmax(0, 1fr); } .pf2 .season-bar { justify-content: space-between; } .pf2 .season-bar span { width: 24px; }
    .pf2-naboer { align-items: flex-end; padding: 0 12px 60px; } .pf2-paa .pf2-naboer { min-height: 140vh; min-height: 140svh; } .pf2-glass { padding: 22px 20px 8px; border-radius: 24px; }
    .pf2 .claim-hero > div, .pf2 .claim-bar > div { flex-basis: 100%; } .pf2 a.claim-hero-btn, .pf2 a.claim-btn { width: 100%; white-space: normal; }
  }
  /* A phone held sideways: the words to the left. */
  @media (max-width: 899px) and (min-aspect-ratio: 1/1) {
    .pf2-topp { min-height: 118svh; } .pf2-topp::before { background: linear-gradient(94deg, rgba(4,18,24,.88), rgba(4,18,24,.62) 50%, rgba(4,18,24,0) 82%); } .pf2-ord { max-width: 62%; } .pf2-paa .pf2-naboer { min-height: 150svh; } .pf2-glass { width: min(400px, 60%); }
  }
  @media (prefers-reduced-motion: reduce) { .pf2-topp::before, .pf2-ord, .pf2-glass { transition: none; } }
`;
