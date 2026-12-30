/**
 * «Gå ut»: the entrance to every experience that is not drink from a farm, and
 * the lists behind it (A2A dev-request 2026-12-26-opplevagent-gaa-ut-andre-
 * opplevelser, U3), behind OPPLEVAGENT_GAA_UT_ENABLED: /opplevelser, /kategori/…,
 * /fylke/…, /kommune/…, /kategori/…/kommune, /sok and /reise. Norwegian only.
 *
 * The page keeps the head it has today: title, description, canonical, robots
 * and JSON-LD are written by experiences-seo.ts. This file writes the body, from
 * the same rows. If it cannot, the page is the one of today.
 */
import { bankpaaManifest } from "../services/opplevagent-bankpaa-filer";
import { isOpplevagentGaaUtEnabled, isOpplevagentOpplevelseV2Enabled } from "../services/opplevagent-bankpaa-flags";
import { listGaaUtRows, listPublishedCategories, listPublishedFylker, type BrowseFilter, type GaaUtRow } from "../services/experience-store";
import { inPlace } from "../services/place-preposition";
import { bunn, esc, ettBilde, fil, fill, harKlipp, medNyKropp, num, topp } from "./opplevagent-bankpaa-grunn";
import { FORSIDE } from "./opplevagent-bankpaa-tekster";
import { GAA_UT as T, GAA_UT_KJENT as K, GAA_UT_SLAG as SLAG, OPPLEVELSE_KJENT as O } from "./opplevagent-gaa-ut-tekster";

export interface Lenke { navn: string; href: string; antall?: number; aktiv?: boolean }
type Side = "inngang" | "kategori" | "fylke" | "kommune" | "kombo" | "tilbyder";

/** What a handler of today says about its page besides what renderBrowsePage() already gets. */
export interface GaaUtValg {
  side: Side;
  filter: BrowseFilter;
  /** The same experiences cut another way: the kommuner of a fylke, the kinds of a kommune. Asked for only when the page is shown. */
  lenker?: () => { navn: string; liste: Lenke[] };
  /** «Nærmest deg først»: is the list sorted that way now, and the two lines about it (HTML of today). */
  naer?: { aktiv: boolean; radius: number; linjer: string };
  /** The page of one provider: where it is, the way to its own page (the counting address), and today's contact lines. */
  tilbyder?: { sted: string; nettsted: string | null; verifisert: boolean; kontakt: string };
}

export interface GaaUtListe extends GaaUtValg {
  h1: string;
  crumbs: ReadonlyArray<{ name: string; href?: string }>;
  /** The rows of today's page, in its order. */
  slugs: readonly string[];
  total: number;
  page: number;
  /** HTML of today's page, "" when it has none. */
  pager: string;
  kart: string;
  kartStil: string;
  sporsmal: string;
  tom: string;
  avstand: (r: { slug: string; kommune: string | null }) => string | null;
}

export const slagNavn = (category: string | null | undefined): string => {
  if (!category) return "";
  return Object.hasOwn(SLAG, category) ? SLAG[category].navn : category.replace(/_/g, " ");
};
export const slagBilde = (category: string | null | undefined): string =>
  category && Object.hasOwn(SLAG, category) ? SLAG[category].bilde : "port-annet";

const nb = (a: string, b: string): number => a.localeCompare(b, "nb");
export const navnPa = (r: { title: string; title_no?: string | null }): string => r.title_no || r.title;
export const slagVises = (category: string | null | undefined): boolean => Boolean(category && Object.hasOwn(SLAG, category) && SLAG[category].vis !== false);
export const stor = (s: string): string => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** Which of the three sizes a heading gets: by its length, and by its longest word, which must fit on a line of its own. */
export function h1Str(h1: string, lang = [26, 9], lengst = [48, 13]): string {
  const ord = Math.max(...h1.split(/[\s–—-]+/).map((o) => o.length));
  return h1.length > lengst[0] || ord > lengst[1] ? ' class="lengst"' : h1.length > lang[0] || ord > lang[1] ? ' class="lang"' : "";
}

/** 90 → «1,5 timer», 100 → «1 t 40 min», 2880 → «2 døgn». Never rounded. */
function tid(m: number): string {
  if (m < 60) return `${m} minutter`;
  if (m % 1440 === 0) return `${m / 1440} døgn`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (rest === 0) return h === 1 ? "1 time" : `${num(h)} timer`;
  return rest === 30 ? `${num(h)},5 timer` : `${num(h)} t ${rest} min`;
}
export function varighet(min: number | null | undefined, max?: number | null): string {
  if (min && max && min !== max) {
    for (const [del, ord] of [[1440, "døgn"], [60, "timer"], [1, "minutter"]] as const) {
      if (min % del === 0 && max % del === 0 && min >= del && (del !== 1 || max < 60)) return `${num(min / del)}–${num(max / del)} ${ord}`;
    }
    return `${tid(min)} – ${tid(max)}`;
  }
  const en = min || max;
  return en ? `ca. ${tid(en)}` : "";
}

const HELE = "hele året";
/** Every spelling the catalogue has (experience-store.ts, SEASON_SPELLINGS), and «hele_aret», which it also has. */
const SESONG = new Map([
  ["vår", "spring vår vaar var"], ["sommer", "summer sommer"], ["høst", "autumn fall høst host haust"], ["vinter", "winter vinter"],
  [HELE, "year_round all_year helår helar hele_året hele_aret"],
].flatMap(([ord, skrevet]) => skrevet.split(" ").map((s) => [s, ord] as const)));
const ARET = ["vår", "sommer", "høst", "vinter"];
const arstider = (season: readonly string[]): string[] => [...new Set(season.map((s) => SESONG.get(s.trim().toLowerCase()) ?? s.replace(/_/g, " ")))];
export function sesong(season: readonly string[]): string {
  const ord = arstider(season);
  if (ord.includes(HELE) || ARET.every((a) => ord.includes(a))) return HELE;
  ord.sort((a, b) => ARET.indexOf(a) - ARET.indexOf(b));
  return ord.length < 2 ? ord.join("") : `${ord.slice(0, -1).join(", ")} og ${ord[ord.length - 1]}`;
}

const PRISNIVA: Record<string, string> = { gratis: "Gratis", rimelig: "Rimelig", standard: "Standard", premium: "Premium" };
function pris(r: GaaUtRow): string {
  if (r.price_from) return `${r.price_unit === "per_adult" ? "Voksenpris" : "fra"} ${num(r.price_from)} kr`;
  return r.price_band && Object.hasOwn(PRISNIVA, r.price_band) ? PRISNIVA[r.price_band] : "";
}

const omVinteren = (r: GaaUtRow): boolean => arstider(r.season).some((a) => a === "vinter" || a === HELE);
const under300 = (r: GaaUtRow): boolean => (r.price_from ? r.price_from < 300 : r.price_band === "gratis");

/** One experience in a list. `uten`: what the page or the heading over it already says. */
type Uten = ReadonlyArray<"fylke" | "kommune" | "slag">;
export function gaaUtRad(r: GaaUtRow, uten: Uten = [], avstand: string | null = null): string {
  const p = pris(r);
  const fylke = uten.includes("fylke") ? "" : r.fylke;
  const sted = uten.includes("kommune") ? fylke : r.kommune || fylke;
  const fakta = [avstand, sted, uten.includes("slag") ? "" : slagNavn(r.category), varighet(r.duration_min, r.duration_max), stor(sesong(r.season))].filter(Boolean);
  const valg = `${under300(r) ? "b" : ""}${omVinteren(r) ? "v" : ""}`;
  return `<li${valg ? ` data-f="${valg}"` : ""}><a class="opp" href="/opplevelse/${encodeURIComponent(r.slug)}"><b>${esc(navnPa(r))}</b>${p ? ` <span class="pris">${esc(p)}</span>` : ""}${fakta.length ? ` <span class="fakta-l">${fakta.map((f) => esc(f)).join(" · ")}</span>` : ""}</a></li>`;
}

const anker = (navn: string): string =>
  navn.toLowerCase().replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "andre";

/** What the page says already. A kommune name that is in two counties does not say which. */
function sagt(rows: readonly GaaUtRow[], side: Side): Uten {
  if (side !== "kommune" && side !== "kombo") return [];
  return new Set(rows.map((r) => r.fylke)).size > 1 ? ["kommune"] : ["kommune", "fylke"];
}

interface Gruppe { navn: string; id: string; rader: string[] }
function grupper(rows: readonly GaaUtRow[], side: Side): Gruppe[] {
  const resten = side === "kategori" ? T.andreSteder : FORSIDE.andreOpplevelser;
  const uten: Uten = side === "kategori" ? ["fylke", "slag"] : [...sagt(rows, side), "slag"];
  const etter = new Map<string, GaaUtRow[]>();
  for (const r of rows) {
    const k = (side === "kategori" ? r.fylke : slagNavn(r.category)) || resten;
    etter.set(k, [...(etter.get(k) ?? []), r]);
  }
  const rekke = Object.values(SLAG).map((s) => s.navn);
  const plass = (navn: string): number => (navn === resten ? 2e6 : side === "kategori" || rekke.indexOf(navn) >= 0 ? Math.max(0, side === "kategori" ? 0 : rekke.indexOf(navn)) : 1e6);
  return [...etter.entries()]
    .sort(([a], [b]) => plass(a) - plass(b) || nb(a, b))
    .map(([navn, list]) => ({
      navn, id: anker(navn),
      rader: list.sort((a, b) => nb(navnPa(a), navnPa(b))).map((r) => gaaUtRad(r, uten)),
    }));
}

const gruppe = (navn: string, rader: readonly string[], id = ""): string =>
  `<section class="fylke"${id ? ` id="${esc(id)}"` : ""}>${navn ? `<h2>${esc(navn)}</h2>` : ""}<ul>${rader.join("")}</ul></section>`;

const lenkeliste = (navn: string, liste: readonly Lenke[], tag: "h2" | "h3" = "h2", id = ""): string =>
  liste.length
    ? `<section class="landet lys"${id ? ` id="${id}"` : ""}><div class="ramme"><${tag}>${esc(navn)}</${tag}><ul class="fylker">${liste.map((l) => `<li><a href="${esc(l.href)}">${esc(l.navn)}${l.antall ? ` <span>${num(l.antall)}</span>` : ""}</a></li>`).join("")}</ul></div></section>`
    : "";

/** The search field. `skjult`: what the page asks to have first in the answer, as today. */
function sokefelt(q = "", skjult: BrowseFilter = {}): string {
  const inn = skjult.category ? `<input type="hidden" name="category" value="${esc(skjult.category)}">` : skjult.fylke ? `<input type="hidden" name="fylke" value="${esc(skjult.fylke)}">` : "";
  return `<form class="sokut" action="/sok" method="get" role="search"><label class="vh" for="sok-q">${esc(T.sokHer)}</label><input id="sok-q" name="q" type="search" placeholder="${esc(T.sokHer)}" value="${esc(q)}" autocomplete="off" enterkeyhint="search">${inn}<button>${esc(K.sok)}</button></form>`;
}

const naerknapp = (radius: number, sorter: boolean, tekst: string): string =>
  `<button type="button" class="js-bare" data-naer="${radius}"${sorter ? " data-sorter" : ""} data-henter="${esc(K.henter)}" data-avslatt="${esc(K.avslatt)}">${esc(tekst)}</button>`;

export const utBilde = (navn: string, extra = 'fetchpriority="high"'): string => ettBilde(navn, "", `width="1080" height="1350" ${extra}`);
/** The views are drawn on a computer, and are no picture of the place the page is about. Every page with one says so. */
export const bildenote = (): string => `<p class="bildenote">${esc(T.bildet)}</p>`;

/** From one page to the next the picture through the gate stays. In the head itself, as on the front page (opplevagent-bankpaa-grunn.ts). */
const OVERGANG = "<style>@media(prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}</style>";

export function gaaUtHode(bilde: string, stil = ""): string {
  return `<link rel="preload" href="${fil("font/bricolage.woff2")}" as="font" type="font/woff2" crossorigin>
${bilde ? `<link rel="preload" as="image" href="${fil(`bilder/${bilde}.avif`)}" type="image/avif" fetchpriority="high">\n` : ""}<link rel="stylesheet" href="${fil("css/ut.css")}">
${OVERGANG}${stil ? `\n<style>${stil}</style>` : ""}`;
}

export const gaaUtKropp = (inni: string, etter = ""): string => `<a class="hopp" href="#main">Hopp til innhold</a>
${topp("ute")}
<main id="main" class="ute" tabindex="-1">${inni}</main>
${etter}${bunn()}
<script type="module" src="${fil("js/ut.js")}"></script>`;

export const sti = (crumbs: GaaUtListe["crumbs"]): string => {
  const vei = crumbs.filter((c) => c.href && c.href !== "/");
  return vei.length ? `<nav class="sti" aria-label="Brødsmuler">${vei.map((c) => `<a href="${esc(c.href)}">${esc(c.name)}</a>`).join('<span aria-hidden="true">/</span>')}</nav>` : "";
};

const doren = (): string => `<section class="tilbake"><div class="ramme"><img src="${fil("dorer/0.webp")}" alt="" width="400" height="600" loading="lazy"><h2>${esc(T.hjemme)}</h2><p class="ingress">${esc(T.hjemmeT)}</p><a class="knapp" href="/#dorer">${esc(K.finnDor)}</a></div></section>`;

function inngang(d: GaaUtListe, rows: readonly GaaUtRow[]): string {
  const antall = new Map(listPublishedCategories().map((c) => [c.category, c.count]));
  const slag = Object.entries(SLAG).filter(([k, s]) => s.vis !== false && antall.get(k));
  const liste = `<section class="liste lys"><div class="ramme">${rows.length ? gruppe(K.alle, rows.map((r) => gaaUtRad(r, [], d.avstand(r)))) : d.tom}${d.pager}</div></section>`;
  if (d.page > 1) return `<section class="hode"><div class="ramme"><h1>${esc(d.h1)}</h1>${sokefelt()}</div></section>${liste}`;
  const film = harKlipp("port-annet") ? `<video data-src="${fil("klipp/port-annet.mp4")}" muted playsinline preload="none" aria-hidden="true" tabindex="-1"></video>` : "";
  const fylker = listPublishedFylker().sort((a, b) => nb(a.fylke, b.fylke)).map((f) => ({ navn: f.fylke, href: `/fylke/${encodeURIComponent(f.fylke)}`, antall: f.count }));
  return `<section class="port inng"><div class="utsyn">${utBilde("port-annet")}${film}</div>${bildenote()}<div class="ramme ord"><h1>${esc(T.h1)}</h1><p class="ingress">${esc(T.ingress)}</p>${sokefelt()}</div></section>
<section class="valget lys" id="kategorier"><div class="ramme"><h2>${esc(T.hvaLyst)}</h2><div class="vindu" aria-hidden="true">${slag.map(([, s], i) => `<img ${i ? "data-" : ""}src="${fil(`bilder/${s.bilde}.avif`)}" alt="" width="1080" height="1350" data-v="${s.bilde}"${i ? "" : ' class="paa" loading="lazy"'}>`).join("")}</div>
<ul class="slag">${slag.map(([k, s]) => `<li><a href="/kategori/${encodeURIComponent(k)}" data-v="${s.bilde}"><b>${esc(s.navn)}</b> <span class="tall">${num(antall.get(k) ?? 0)}</span> <span class="hva">${esc(s.hva)}</span></a></li>`).join("")}</ul></div></section>
${lenkeliste(T.hvor, fylker)}
${liste}`;
}

/** `hele`: every experience the page is about, also when it shows 24 of them. */
const ingress = (hele: readonly GaaUtRow[], total: number, side: Side): string => {
  const kommuner = side === "kategori" || side === "fylke" ? new Set(hele.map((r) => r.kommune).filter(Boolean)).size : 0;
  return total === 1 ? T.en : fill(kommuner > 1 ? T.antallKommuner : T.antall, { antall: num(total), kommuner: num(kommuner) });
};

/** The picture through the gate: the kind of the page, or what a provider has most of; a page about all kinds in one place has the road. */
function bildeFor(d: GaaUtListe, rows: readonly GaaUtRow[]): string {
  if (d.side !== "tilbyder") return slagBilde(d.filter.category);
  const antall = new Map<string | null, number>();
  for (const r of rows) antall.set(r.category, (antall.get(r.category) ?? 0) + 1);
  return slagBilde([...antall.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]);
}

function liste(d: GaaUtListe, rows: GaaUtRow[], hele: readonly GaaUtRow[], alle: boolean, bilde: string): string {
  const { side, filter } = d;
  const delt = alle && side !== "kombo" ? grupper(rows, side) : [];
  const flere = delt.length > 1;
  const h1 = filter.category ? `${slagNavn(filter.category)}${filter.kommune ? ` ${inPlace(filter.kommune)}` : ""}` : d.h1;
  const knapper = alle && rows.length >= 12
    ? ([["b", T.under300, under300], ["v", T.omVinteren, omVinteren]] as const)
      .filter(([, , ja]) => { const n = rows.filter(ja).length; return n > 0 && n < rows.length; })
      .map(([f, tekst]) => `<button type="button" class="js-bare" data-f="${f}" aria-pressed="false">${esc(tekst)}</button>`).join("")
    : "";
  const hopp = flere ? delt.map((g) => `<a href="#${g.id}">${esc(g.navn)} <small>${g.rader.length}</small></a>`).join("") : "";
  const naer = d.naer && rows.length > 1 ? naerknapp(d.naer.radius, true, K.naermest) : "";
  const velg = knapper || hopp || naer
    ? `<nav class="velg" aria-label="${esc(side === "kategori" ? T.velgFylke : T.velgSlag)}"><div class="ramme">${naer}${knapper}${hopp}</div></nav>` : "";
  const uten: Uten = [...sagt(rows, side), ...(side === "kategori" || side === "kombo" ? ["slag" as const] : [])];
  const kropp = !rows.length ? d.tom
    : flere ? delt.map((g) => gruppe(g.navn, g.rader, g.id)).join("")
      : gruppe("", (alle ? [...rows].sort((a, b) => nb(navnPa(a), navnPa(b))) : rows).map((r) => gaaUtRad(r, uten, d.avstand(r))));
  const andre = d.lenker?.();
  const t = d.tilbyder;
  return `<section class="port kat"><div class="utsyn">${utBilde(bilde)}</div>${bildenote()}<div class="ramme ord">${sti(d.crumbs)}<h1${h1Str(h1)}>${esc(h1)}</h1>${t?.sted ? `<p class="hvor">${esc(t.sted)}</p>` : ""}<p class="ingress"${knapper ? ` id="antall" data-en="${esc(T.en)}" data-flere="${esc(T.antall)}"` : ""}>${esc(ingress(hele, d.total, side))}</p>${t?.nettsted ? `<p class="knapper"><a class="knapp" href="${esc(t.nettsted)}" target="_blank" rel="noopener nofollow">${esc(O.nettsted)}</a></p>` : ""}</div></section>
${velg}
<section class="liste lys"><div class="ramme">${d.naer?.linjer ?? ""}<p class="ingen" role="status" hidden>${esc(T.ingen)}</p>${kropp}${alle ? "" : d.pager}</div></section>
${t && (t.kontakt || t.verifisert) ? `<div class="lys kontakt"><div class="ramme"><section class="kort"><h2>${esc(O.kontakt)}</h2>${t.kontakt}${t.verifisert ? `<p class="smaa">${esc(O.verifisert)}.</p>` : ""}</section></div></div>` : ""}
${andre ? lenkeliste(andre.navn, andre.liste) : ""}
${d.kart ? `<div class="lys kartet"><div class="ramme">${d.kart}</div></div>` : ""}
<div class="lys etter"><div class="ramme">${sokefelt("", { category: filter.kommune ? null : filter.category, fylke: filter.fylke })}${d.sporsmal}</div></div>`;
}

/** The rows for `slugs`, in their order. */
function iRekke(slugs: readonly string[]): GaaUtRow[] {
  const alle = new Map(listGaaUtRows({ slugs }).map((r) => [r.slug, r]));
  return slugs.flatMap((s) => alle.get(s) ?? []);
}

export function paaNy(on: () => boolean, html: string, kropp: () => { hode: string; kropp: string }): string {
  try {
    if (!on() || !bankpaaManifest()) return html;
    const ny = kropp();
    return medNyKropp(html, ny.hode, ny.kropp) ?? html;
  } catch (e) {
    console.error("[gaa-ut] the page of today is shown:", e);
    return html;
  }
}

/** `html`, a list page as it is today, in the new look; unchanged while the switch is off. */
export function gaaUtListe(html: string, d: GaaUtListe): string {
  return paaNy(() => (d.side === "tilbyder" ? isOpplevagentOpplevelseV2Enabled() : isOpplevagentGaaUtEnabled()), html, () => {
    // Every experience on the first page, not 24 of them; the numbered pages stand as they are.
    const hele = d.side === "inngang" || d.naer?.aktiv ? [] : listGaaUtRows(d.filter);
    const alle = d.page === 1 && hele.length > 0;
    const rows = alle ? hele : iRekke(d.slugs);
    if (d.side === "inngang") return { hode: gaaUtHode(d.page > 1 ? "" : "port-annet"), kropp: gaaUtKropp(inngang(d, rows), doren()) };
    const bilde = bildeFor(d, rows);
    return { hode: gaaUtHode(bilde, d.kart ? d.kartStil : ""), kropp: gaaUtKropp(liste(d, rows, hele, alle, bilde), doren()) };
  });
}

export interface GaaUtSok {
  h1: string;
  q: string;
  harSokt: boolean;
  skjult: BrowseFilter;
  radius: number;
  merker: Lenke[];
  /** What the place field carries on besides the place: the search and the marks. */
  medStedet: Array<[string, string]>;
  /** HTML of today's page. */
  linjer: string;
  tom: string;
  produsenter: Array<{ navn: string; href: string; fakta: string[] }>;
  /** The answers in the order of today's page, in one group, or two when something was asked for first. */
  grupper: Array<{ navn: string; slugs: string[] }>;
  avstand: (r: { slug: string; kommune: string | null }) => string | null;
}

export function gaaUtSok(html: string, d: GaaUtSok): string {
  return paaNy(isOpplevagentGaaUtEnabled, html, () => {
    const antall = d.produsenter.length + d.grupper.reduce((n, g) => n + g.slugs.length, 0);
    const prod = d.produsenter.map((p) => `<li><a class="opp" href="${esc(p.href)}"><b>${esc(p.navn)}</b>${p.fakta.length ? ` <span class="fakta-l">${p.fakta.map((f) => esc(f)).join(" · ")}</span>` : ""}</a></li>`);
    const opp = d.grupper.filter((g) => g.slugs.length).map((g) => gruppe(g.navn || (prod.length ? K.opplevelser : ""), iRekke(g.slugs).map((r) => gaaUtRad(r, [], d.avstand(r)))));
    return {
      hode: gaaUtHode(""),
      kropp: gaaUtKropp(`<section class="hode"><div class="ramme"><nav class="sti" aria-label="Brødsmuler"><a href="/opplevelser">${esc(K.alle)}</a></nav><h1${h1Str(d.h1)}>${esc(d.h1)}</h1>${d.harSokt ? `<p class="ingress">${esc(fill(K.treff, { antall: num(antall) }))}</p>` : ""}
${sokefelt(d.q, d.skjult)}
<div class="naer">${naerknapp(d.radius, false, K.naerMeg)}<form action="/sok" method="get">${d.medStedet.map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}<label class="vh" for="sok-sted">${esc(K.brukSted)}</label><input id="sok-sted" name="sted" type="text" placeholder="${esc(K.skrivSted)}" autocomplete="off"><button>${esc(K.brukSted)}</button></form></div></div></section>
<nav class="velg" aria-label="${esc(K.filtrer)}"><div class="ramme">${d.merker.map((m) => `<a href="${esc(m.href)}"${m.aktiv ? ' aria-current="true"' : ""}>${esc(m.navn)}</a>`).join("")}</div></nav>
<section class="liste lys"><div class="ramme">${d.linjer}${prod.length ? gruppe(K.produsenter, prod) : ""}${opp.length ? opp.join("") : d.tom}</div></section>`),
    };
  });
}

/** «Langs ruten». The words and the list are the page's own; css/ut.css draws its class names. */
export function gaaUtReise(html: string, d: { hode: string; innhold: string }): string {
  return paaNy(isOpplevagentGaaUtEnabled, html, () => ({
    hode: gaaUtHode(""),
    // The words over the slider follow it from js/ut.js: the attribute of today is stopped by the page's own security header.
    kropp: gaaUtKropp(`<section class="hode"><div class="ramme">${d.hode.replace(/(<input type="range"[^>]*?)\s+oninput="[^"]*"/, "$1")}</div></section><section class="liste lys reise"><div class="ramme">${d.innhold}</div></section>`),
  }));
}
