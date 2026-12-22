/**
 * The new words on Rett fra Bonden's two new pages (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter), in one place so they can
 * be swapped without touching the pages. The code (K1, K2 …) is the text's
 * number in the case's list. The list was approved word for word on 2026-12-22,
 * and rfb-nye-forsider-tekster.test.ts holds the texts to it: a new or changed
 * text must be approved first. Nothing here is in the packed browser files:
 * the page hands them over.
 *
 * Every other text on the pages is on the site today and is read from where it
 * stands (i18n/locales, rfb-forside-v2.ts, services/rfb-search-reading.ts).
 * {n}, {vare}, {sted}, {km}, {dato} and {ord} are filled in as the page is shown.
 */
import { COMPANY_INFO } from "../config/company-info";

export const KJOPER_TEKST = {
  K1: "Hvert lys er en produsent, en butikk eller et marked.",
  K2: "Hva har du lyst på?",
  K3: "{n} treff på {vare} innen {km} km fra {sted}.",
  K3_uten_vare: "{n} treff innen {km} km fra {sted}.",
  K3_uten_sted: "{n} treff på {vare}.",
  K4: "Treff nær {sted}",
  K5: "Vis hele landet igjen",
  K6: "Spør AI-assistenten din. Finn bonden.",
  K7: "Hvem lager {vare} nær {sted}?",
  K8: "Leter hos Rett fra Bonden",
  K9: "Disse passer:",
  K10: "Samtalen er en illustrasjon. Treffene er ekte og hentet {dato}.",
  K11: "Å bli funnet hos oss koster ingenting. Produsenten kan komme med i svaret når den passer til det du spør om.",
  K14: "Bak hvert lys står noen",
  K16: "Legg til Rett fra Bonden, og spør som du pleier.",
  K17: "Koble til Rett fra Bonden, og spør som du pleier.",
  K19: "Bildene er laget på datamaskin og viser ingen ekte gård. Kartet er bygd av åpne høydedata.",
  K20: "Fant ikke «{ord}». Viser alle nær {sted}.",
  /** The visitor's own position, where a place name stands in K3 and K20. */
  deg: "deg",
  // Added while building:
  K21: "Få treff nær {sted}. Viser hele Norge.",
  K22: "Se alle treffene",
  K23: "Stans bevegelsen",
  K24: "Start bevegelsen",
  K25: "Høydedata: U.S. Geological Survey og NOAA, via Terrain Tiles. Kyst og grenser: Natural Earth",
} as const;

/**
 * The producers' page. B2-B4 are examples; {vare} and {sted} in B2 are the day's own (services/rfb-samtale.ts).
 * B5, the film's heading, comes with the film.
 */
export const PRODUSENT_TEKST = {
  B1: "Se om gården din er med",
  B2: "Hvem selger {vare} nær {sted}?",
  B3: { eksempel: "Eksempel", hva: "Åpningstid", fra: "Lørdag 10–14", rettet: "rettet til", til: "Lørdag 10–16" },
  B4: {
    eksempel: "Eksempel", hva: "Ny bestilling",
    varer: [["Honning, 500 g", "2 glass"], ["Egg, 12 stk.", "1 brett"]],
    hentes: "Hentes lørdag mellom 11 og 13", knapp: "Bekreft bestillingen",
  },
  B7: "Slik tar du over profilen",
  steg: [
    { nr: "B8", tittel: "Finn den.", tekst: "Søk etter navnet ditt. Finnes ikke profilen, kan du registrere en ny." },
    { nr: "B9", tittel: "Bekreft at det er deg.", tekst: "Normalt sender vi en 6-sifret kode til e-postadressen som står på profilen." },
    { nr: "B10", tittel: "Bestem selv.", tekst: "Rett varer, åpningstider og kontaktinfo. Det du skriver selv, overskrives aldri." },
  ],
  B11: "Hvilken er din?",
  B12: { sporsmal: "Hvem står bak?", svar: `${COMPANY_INFO.legalName}, org.nr. ${COMPANY_INFO.orgNrDisplay}.` },
  B13: { sporsmal: "Hvor er opplysningene fra?", svar: "Offentlig tilgjengelige kilder, for eksempel nettsider og offentlige registre." },
  B14: { sporsmal: "Vil du ikke stå her?", lenke: "Kontakt oss", rest: ", så sletter vi profilen." },
  B15: "Vil du, kan kunder bestille for henting. Du slår det av og på selv.",
  B16: "Omtrentlig plassering",
  // Added while building:
  B17: "Søk på nytt",
} as const;

/** On the site today, but written inside other pages' markup. `ingenKanBetale` is there as part of a sentence; alone it is approved as F4. */
export const I_DRIFT = {
  ingenKanBetale: "Ingen kan betale for å komme foran.",
  slikRangererVi: "Slik rangerer vi",
  tilBordet: "Direkte fra bonden til bordet ditt.",
  trengerPosisjon: "For å vise hva som er nær deg trenger vi posisjonen din — tillat den i nettleseren, eller skriv inn et stedsnavn.",
  ingenResultater: "Ingen resultater for «{ord}»",
  verifisertAvEier: "Verifisert av eier",
  nullKroner: "0 kr",
} as const;
