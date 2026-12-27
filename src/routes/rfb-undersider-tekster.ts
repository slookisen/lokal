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

/**
 * «Veien dit» on the profile (rfb-veien-felt.ts and src/kart3d/veien.js) and what the privacy page says about it, behind
 * VEIEN_DIT_RFB_ENABLED (A2A dev-request 2026-12-25-veien-dit-kart-paa-profilene, S3a). The button itself is PROFIL_TEKST.veien.
 */
export const VEIEN_TEKST = {
  sporsmaal: "Vil du se veien herfra? Da sender vi posisjonen din til Mapbox, som regner ut ruta. Vi lagrer den ikke.",
  ja: "Ja, vis veien",
  venter: "Finner veien …",
  rute: "{km} km, omtrent {tid} med bil",
  timer: "{t} t",
  minutter: "{m} min",
  ferge: "Ruta har ferge. Regn med ventetid i tillegg.",
  omraade: "Vi vet bare omtrent hvor stedet ligger. Det er omtrent {km} km til {sted}.",
  omraadeNaer: "Vi vet bare omtrent hvor stedet ligger. Det er under 5 km til {sted}.",
  aapne: "Åpne ruta i Google Maps",
  uten: "Uten posisjonen din kan vi ikke vise ruta her. Du kan åpne den i Google Maps.",
  ikke: "Vi kan ikke vise ruta her. Du kan åpne den i Google Maps.",
  personvern: "På siden til en produsent kan du be om å få se veien dit. Bare hvis du sier ja, og nettleseren har lov til å bruke posisjonen din, sender vi den til Mapbox i USA, som regner ut ruta. Vi runder den av til omtrent 100 meter først, og Mapbox får ikke IP-adressen din fra oss. Vi lagrer ikke posisjonen. Grunnlaget for at vi bruker posisjonen, er samtykket ditt. Vi teller også hvor mange ganger feltet åpnes, og hvor mange som går videre til Google Maps, per produsent og dag, uten noe om hvem du er. Tallene slettes etter 180 dager. Åpner du ruta i Google Maps, gjelder Googles egne vilkår.",
  personvernMottaker: "Mapbox får posisjonen din, avrundet til omtrent 100 meter, når du ber om å få se veien til en produsent.",
  personvernUtenfor: "Når du ber om å få se veien til en produsent, sendes posisjonen din, avrundet til omtrent 100 meter, til Mapbox (USA)",
} as const;
