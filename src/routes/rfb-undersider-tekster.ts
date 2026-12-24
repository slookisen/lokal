/**
 * The new words on Rett fra Bonden's map and subpages (A2A dev-request
 * 2026-12-24-rfb-nye-undersider-kart-og-profiler), in one place, as
 * rfb-nye-forsider-tekster.ts does for the two front pages. Every other text is
 * on the site today and is read from where it stands.
 *
 * rfb-undersider-tekster.test.ts holds each text to the list that is approved
 * word for word. A text that waits for approval may stand here, but the switch
 * of the part that shows it stays off in fly.toml until it is approved.
 */

/** The card of a light, and the map over the whole window (rfb-kartkort.ts). */
export const KART_TEKST = {
  seProfilen: "Se profilen",
  lukk: "Lukk",
  forrige: "Forrige",
  neste: "Neste",
  utforsk: "Utforsk kartet",
  utforskHint: "Trykk på et lys for å møte produsenten. Dra for å flytte kartet.",
  sokIKart: "Søk etter mat, sted eller produsent",
  alle: "Alle",
  inn: "Zoom inn",
  ut: "Zoom ut",
} as const;

/** The new profile page (rfb-profil-v2.ts). */
export const PROFIL_TEKST = {
  ring: "Ring",
  skriv: "Send e-post",
  nettside: "Nettside",
  veien: "Veien dit",
  kontaktkort: "Lagre kontakten",
  produkter: "Produkter",
  omtrent: "Lyset står omtrent der gården ligger.",
  omraade: "Lyset viser området, ikke selve gården.",
  naboene: "Naboene",
  naboeneUnder: "De nærmeste produsentene rundt {sted}.",
  naboeneTrykk: "Trykk på et lys eller et navn.",
  bakken: "Landskapet nær gårdene: høydedata fra Kartverket, via Terrain Tiles, og markslag fra © ESA WorldCover 2021, med bearbeidede Copernicus Sentinel-data (CC BY 4.0)",
} as const;

/** The pages with a list of producers (rfb-lister-v2.ts). */
export const LISTE_TEKST = {
  visFlere: "Vis {n} til",
  visBare: "Vis bare",
  illustrasjon: "Illustrasjon",
} as const;

/** The pages one reads, the forms, and the pages for what is not there (rfb-sider-v2.ts). */
export const SIDE_TEKST = {
  innhold: "På denne siden",
  tomt: "Her lyser det ingen gård",
} as const;
