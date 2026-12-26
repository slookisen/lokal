/**
 * One experience, /opplevelse/…, in the look of «Gå ut» (A2A dev-request
 * 2026-12-26-opplevagent-gaa-ut-andre-opplevelser, U4), behind
 * OPPLEVAGENT_OPPLEVELSE_V2_ENABLED. Norwegian only. The page of one provider,
 * /tilbyder/…, is a list and stands in opplevagent-gaa-ut.ts, behind the same switch.
 *
 * What a visitor needs to decide comes first: what it is, where, how long, the
 * price and the way to the provider. A field the catalogue does not have is not
 * mentioned. The head is the one the page has today; experiences-seo.ts reads the
 * row and says what may be shown, this file only draws it.
 */
import { isOpplevagentOpplevelseV2Enabled } from "../services/opplevagent-bankpaa-flags";
import { listGaaUtRows, type GaaUtRow } from "../services/experience-store";
import type { ExperienceFact, ExperienceFactKey } from "../services/experience-page-facts";
import { esc, fill, num } from "./opplevagent-bankpaa-grunn";
import { bildenote, gaaUtHode, gaaUtKropp, gaaUtRad, h1Str, navnPa, paaNy, sesong, slagBilde, slagNavn, slagVises, sti, stor, utBilde, varighet } from "./opplevagent-gaa-ut";
import { GAA_UT_KJENT as K, OPPLEVELSE as T, OPPLEVELSE_KJENT as O } from "./opplevagent-gaa-ut-tekster";

export interface OpplevelseSide {
  slug: string;
  navn: string;
  category: string | null;
  kommune: string | null;
  fylke: string | null;
  varighet: [number | null, number | null];
  season: readonly string[];
  pris: { fra: number | null; enhet: string | null };
  /** The fact list of today's page (experience-page-facts.ts). */
  fakta: readonly ExperienceFact[];
  bestilling: string | null;
  beskrivelse: string;
  automatisk: boolean;
  tilbyder: { navn: string; side: string; verifisert: boolean; orgNr: string } | null;
  /** The way out, through the counting address: `bestill` when the provider's own address is one for booking. */
  ut: { href: string; bestill: boolean } | null;
  nettsted: string | null;
  /** HTML of today's page, "" when it has none: the phone link, the map of a known point, the two counts of AI. */
  telefon: string;
  kart: string;
  kartStil: string;
  ki: readonly string[];
  kilde: { href: string; vert: string } | null;
  oppdatert: { iso: string; text: string } | null;
}

/** Is this an address where one books? A front page is not, nor the terms, the prices, the opening hours or somebody's own page there, and the button must not say so. */
export const erBestilling = (url: string): boolean =>
  /(?:^|[^a-z])(?:book|bestill|billett|ticket|reserv)/i.test(url)
  && !/vilk(?:å|a|%C3%A5)r|condition|terms|betingelse|policy|personvern|pri[sc]|(?:å|a|%C3%A5)pningstid|opening|log(?:g|-)?-?inn?\b|min-side|bedrift|faq/i.test(url);

/** The two addresses open the same page: with or without «www.», the last «/», and what only tells where a visitor came from. */
export function sammeSide(a: string, b: string): boolean {
  const kort = (url: string): string => {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (k.startsWith("utm_")) u.searchParams.delete(k);
    return `${u.host.replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  };
  try { return kort(a) === kort(b); } catch { return false; }
}

/** «Nordland Adventures (Nordland Turselskap AS)» → «Nordland Adventures»: the name as one says it, for a button. */
export function kortNavn(navn: string): string {
  const kort = navn.split(/\s+[—–/|]\s+|\s*\(/)[0].replace(/\s+(?:AS|ASA|SA|ANS|DA|BA|KS|NUF)$/, "").trim();
  return kort && kort.length <= 32 ? kort : O.tilbyderen;
}

const ENHET: Record<string, string> = { per_adult: " per voksen", per_person: " pr. person", per_group: " pr. gruppe" };

/** The band under the picture: today's facts, with length, price and season as the lists say them. */
function fakta(d: OpplevelseSide): string {
  const egne: Partial<Record<ExperienceFactKey, string>> = {
    duration: varighet(...d.varighet),
    price: d.pris.fra ? `${d.pris.enhet === "per_adult" ? "" : "fra "}${num(d.pris.fra)} kr${ENHET[d.pris.enhet ?? ""] ?? ""}` : undefined,
    season: sesong(d.season),
  };
  const rekke: ExperienceFactKey[] = ["duration", "price", "season", "indoor", "group", "age", "languages", "accessibility", ...(d.bestilling ? ["booking" as const] : [])];
  const inni = rekke.flatMap((k) => {
    const f = d.fakta.find((x) => x.key === k);
    return f && !f.unknown ? `<div><dt>${esc(f.label)}</dt><dd>${esc(stor(egne[k] || f.value))}</dd></div>` : [];
  }).join("");
  return inni ? `<section class="fakt" aria-label="${esc(O.fakta)}"><dl class="ramme">${inni}</dl></section>` : "";
}

function hvor(d: OpplevelseSide): string {
  const k = d.kommune;
  const f = d.fylke && d.fylke !== k ? d.fylke : null;
  const lenke = (side: string, navn: string): string => `<a href="/${side}/${encodeURIComponent(navn)}">${esc(navn)}</a>`;
  const sted = [k ? lenke("kommune", k) : "", f ? lenke("fylke", f) : ""].filter(Boolean).join(" i ");
  const oppmote = d.fakta.find((x) => x.key === "meeting")?.value;
  if (!sted && !oppmote && !d.kart) return "";
  // A search for the name: the stored point of a kommune can be somewhere else (Flakstad stood by Hamar).
  const kart = d.kart || (k || f
    ? `<p><a href="https://www.openstreetmap.org/search?query=${encodeURIComponent([k, f, "Norge"].filter(Boolean).join(", "))}" target="_blank" rel="noopener">${esc(fill(T.paaKartet, { sted: k || f || "" }))}</a></p>` : "");
  return `<section class="hvor-er"><h2>${esc(T.hvorErDet)}</h2>${sted ? `<p>${sted}.${d.kart || oppmote ? "" : ` ${esc(T.ikkeAdresse)}`}</p>` : ""}${oppmote ? `<p>${esc(O.oppmote)}: ${esc(oppmote)}</p>` : ""}${kart}</section>`;
}

function tilbyder(d: OpplevelseSide): string {
  const t = d.tilbyder;
  const ut = (href: string, tekst: string): string => `<li><a href="${esc(href)}" target="_blank" rel="noopener nofollow">${esc(tekst)}</a></li>`;
  const lenker = [
    d.ut ? ut(d.ut.href, d.ut.bestill ? T.tilBestilling : T.tilNettsiden) : "",
    d.nettsted && d.nettsted !== d.ut?.href ? ut(d.nettsted, O.nettsted) : "",
    d.telefon ? `<li>${esc(O.telefon)}: ${d.telefon}</li>` : "",
    t ? `<li><a href="${esc(t.side)}">${esc(fill(T.altFra, { navn: kortNavn(t.navn) }))}</a></li>` : "",
  ].join("");
  if (!t && !lenker) return "";
  // Nobody books what is free or needs no booking, or with nobody.
  const fritt = !t || d.bestilling === "none" || d.fakta.some((f) => f.key === "price" && f.value === "Gratis");
  return `<section class="kort"><h2>${esc(t?.navn || O.tilbyder)}</h2>${fritt ? "" : `<p>${esc(T.hosDem)}</p>`}${lenker ? `<ul>${lenker}</ul>` : ""}</section>`;
}

function om(d: OpplevelseSide): string {
  const t = d.tilbyder;
  const linjer = [
    t ? (t.verifisert ? `${esc(O.verifisert)}${t.orgNr ? `, ${esc(O.orgNr)} ${esc(t.orgNr.replace(/^(\d{3})(\d{3})(\d{3})$/, "$1 $2 $3"))}` : ""}.` : esc(O.verifiseres)) : "",
    d.kilde ? `${esc(O.kilde)}: <a href="${esc(d.kilde.href)}" target="_blank" rel="noopener nofollow">${esc(d.kilde.vert)}</a>` : "",
    d.oppdatert ? `${esc(O.oppdatert)} <time datetime="${d.oppdatert.iso}">${esc(d.oppdatert.text)}</time>` : "",
    ...d.ki,
  ].filter(Boolean);
  return linjer.length ? `<section class="kort om-siden"><details><summary>${esc(T.om)}</summary><ul>${linjer.map((l) => `<li>${l}</li>`).join("")}</ul></details></section>` : "";
}

/** Six more: the same kind in the same fylke, the kommune first; then the other kinds there. */
function mer(d: OpplevelseSide): string {
  const annen = (r: GaaUtRow): boolean => r.slug !== d.slug;
  const naer = (a: GaaUtRow, b: GaaUtRow): number =>
    Number(b.category === d.category) - Number(a.category === d.category) || Number(b.kommune === d.kommune) - Number(a.kommune === d.kommune) || navnPa(a).localeCompare(navnPa(b), "nb");
  if (!d.fylke) return "";
  const rows = listGaaUtRows({ fylke: d.fylke }).filter((r) => annen(r) && (r.category === d.category || slagVises(r.category))).sort(naer).slice(0, 6);
  if (!rows.length) return "";
  return `<section class="fler"><div class="ramme"><h2>${esc(fill(T.merI, { fylke: d.fylke }))}</h2><ul>${rows.map((r) => gaaUtRad(r, ["fylke"])).join("")}</ul></div></section>`;
}

/** `html`, the page of one experience as it is today, in the new look; unchanged while the switch is off. */
export function gaaUtOpplevelse(html: string, les: () => OpplevelseSide): string {
  return paaNy(isOpplevagentOpplevelseV2Enabled, html, () => {
    const d = les();
    const knapp = d.ut
      ? (cls: string): string => `<a class="knapp${cls}" href="${esc(d.ut?.href)}" target="_blank" rel="noopener nofollow">${esc(fill(d.ut?.bestill ? T.bestill : T.tilNettsiden, { navn: d.tilbyder ? kortNavn(d.tilbyder.navn) : O.tilbyderen }))}</a>`
      : null;
    const sted = [...new Set([d.kommune, d.fylke].filter(Boolean))].join(", ");
    const tekst = d.beskrivelse.split(/\n\s*\n/).map((a) => a.trim()).filter(Boolean).map((a) => `<p class="tekst-u">${esc(a)}</p>`).join("");
    const over = d.category ? { name: slagNavn(d.category), href: `/kategori/${encodeURIComponent(d.category)}` } : { name: K.alle, href: "/opplevelser" };
    return {
      hode: gaaUtHode(slagBilde(d.category), d.kart ? d.kartStil : ""),
      kropp: gaaUtKropp(`<section class="port en"><div class="utsyn">${utBilde(slagBilde(d.category))}</div>${bildenote()}<div class="ramme ord">${sti([over])}<h1${h1Str(d.navn, [44, 13], [90, 17])}>${esc(d.navn)}</h1>${sted ? `<p class="hvor">${esc(sted)}</p>` : ""}${knapp ? `<p class="knapper">${knapp("")}</p>` : ""}</div></section>
${fakta(d)}
<div class="lys"><div class="ramme midt"><div>${tekst ? `<section>${tekst}${d.automatisk ? `<p class="smaa">${esc(O.automatisk)}.</p>` : ""}</section>` : ""}${hvor(d)}</div><div>${tilbyder(d)}${om(d)}</div></div>
${mer(d)}</div>`, knapp ? `<div class="fast nede">${knapp(" mork")}</div>` : ""),
    };
  });
}
