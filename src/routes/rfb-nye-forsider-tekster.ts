/**
 * The new words on Rett fra Bonden's two new pages (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter), in one place so they can
 * be swapped without touching the pages. The code (K1, K2 …) is the text's
 * number in the case's list. The pages are off until the list is approved;
 * nothing here is in the packed browser files: the page hands them over.
 *
 * Every other text on the pages is on the site today and is read from where it
 * stands (i18n/locales, rfb-forside-v2.ts, services/rfb-search-reading.ts).
 * {n}, {vare}, {sted}, {km}, {dato} and {ord} are filled in as the page is shown.
 */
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

/** On the site today, but written inside other pages' markup. */
export const I_DRIFT = {
  ingenKanBetale: "Ingen kan betale for å komme foran.",
  slikRangererVi: "Slik rangerer vi",
  tilBordet: "Direkte fra bonden til bordet ditt.",
  trengerPosisjon: "For å vise hva som er nær deg trenger vi posisjonen din — tillat den i nettleseren, eller skriv inn et stedsnavn.",
  ingenResultater: "Ingen resultater for «{ord}»",
} as const;
