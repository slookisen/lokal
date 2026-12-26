/**
 * Opplevagent's page for one kind of producer, /kategori/gardssalg/<type>, in the look of «Bank på» (A2A
 * dev-request 2026-12-26-opplevagent-gamle-sider-nytt-design-og-videresending, G1b), behind
 * OPPLEVAGENT_TYPESIDER_V2_ENABLED: the doors of the front page, those of one kind, all of them on one page.
 *
 * The addresses stay. The title, the description and the way back in the structured data are new words:
 * today's promise «gårdssalg og smaking» of every place, which nobody has confirmed. All other words are
 * the front page's own, which the site's owner has read.
 */
import { bankpaaManifest } from "../services/opplevagent-bankpaa-filer";
import { isOpplevagentForsideV3Enabled, isOpplevagentTypesiderV2Enabled } from "../services/opplevagent-bankpaa-flags";
import type { Dor } from "../services/opplevagent-dorer";
import { bunn, esc, fil, fill, num, topp } from "./opplevagent-bankpaa-grunn";
import { FORSIDE as T } from "./opplevagent-bankpaa-tekster";
import { dor } from "./opplevagent-forside-v3";

/** The site's owner reads every one of them before the switch is turned on; opplevagent-typeside.test.ts keeps the checksum of the list that was read. */
export const TYPESIDE = {
  bryggeri: "Bryggerier i Norge",
  destilleri: "Destillerier i Norge",
  sider: "Siderier i Norge",
  fruktvin: "Vin og fruktvin i Norge",
  mjod: "Mjøderier i Norge",
  kombucha: "Kombucha i Norge",
  beskrivelse: "{antall} steder på Opplevagent. Åpne profilen, se kontaktinfoen, og spør om du kan komme på besøk.",
  beskrivelseEn: "Ett sted på Opplevagent. Åpne profilen, se kontaktinfoen, og spør om du kan komme på besøk.",
  alle: "Alle dørene",
} as const;

export type TypesideSlug = "bryggeri" | "destilleri" | "sider" | "fruktvin" | "mjod" | "kombucha";
const erType = (slug: string): slug is TypesideSlug => Object.hasOwn(TYPESIDE, slug) && slug !== "beskrivelse" && slug !== "beskrivelseEn" && slug !== "alle";

/** The new words of the page, or null: the page of today. */
export function typesideTekst(slug: string | null, antall: number): { h1: string; beskrivelse: string } | null {
  if (!slug || antall < 1 || !erType(slug) || !isOpplevagentTypesiderV2Enabled() || !bankpaaManifest()) return null;
  return { h1: TYPESIDE[slug], beskrivelse: antall === 1 ? TYPESIDE.beskrivelseEn : fill(TYPESIDE.beskrivelse, { antall: num(antall) }) };
}

export interface Typeside {
  h1: string;
  beskrivelse: string;
  dorer: readonly Dor[];
  /** The other kinds that have a page, by today's names. */
  typer: ReadonlyArray<{ navn: string; href: string; antall: number; her: boolean }>;
  /** HTML of today's page, "" when no place has a position. */
  kart: string;
}

export const typesideHode = (kartStil: string): string => `<link rel="preload" href="${fil("font/bricolage.woff2")}" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${fil("css/typeside.css")}">${kartStil ? `\n<style>${kartStil}</style>` : ""}`;

export function typesideKropp(d: Typeside): string {
  const noen = d.dorer.some((x) => x.tar);
  const ingress = d.dorer.length === 1 ? d.beskrivelse : fill(noen ? T.dorerNoen : T.dorerIngen, { antall: num(d.dorer.length) });
  return `<a class="hopp" href="#main">Hopp til innhold</a>
${topp("enkel")}
<main id="main" class="typeside" tabindex="-1"><section class="gata las"><div class="ramme"><nav class="sti" aria-label="Brødsmuler"><a href="${isOpplevagentForsideV3Enabled() ? "/#dorer" : "/kategori/gardssalg"}">${esc(TYPESIDE.alle)}</a></nav>
<div class="hode"><h1>${esc(d.h1)}</h1><p class="ingress">${esc(ingress)}</p></div>
<form class="sok" action="/sok" method="get" role="search"><label class="vh" for="q">${esc(T.stedEllerNavn)}</label><input id="q" name="q" type="search" placeholder="${esc(T.stedEllerNavn)}" autocomplete="off" enterkeyhint="search"><input type="hidden" name="category" value="gardssalg"><button class="knapp">${esc(T.sok)}</button></form>
<nav class="typer" aria-label="${esc(T.velgBlant)}">${d.typer.map((t) => `<a href="${esc(t.href)}"${t.her ? ' aria-current="page"' : ""}>${esc(t.navn)} <span>${num(t.antall)}</span></a>`).join("")}</nav>
<p class="status">${esc(T.sortert)}${d.kart ? ` <a href="#gardssalg-map-h">${esc(T.paKart)}</a>` : ""}</p></div>
<ul class="dorer">${d.dorer.map(dor).join("")}</ul><p class="laget ramme">${esc(T.dorerLaget)}</p></section>
${d.kart ? `<section class="lys kartet"><div class="ramme">${d.kart}</div></section>` : ""}
<section class="lys regler"><div class="ramme"><p>${esc(T.regel1)}</p><p>${esc(T.regel2)}</p><p>${esc(T.regel3)}</p></div></section></main>
${bunn()}`;
}
