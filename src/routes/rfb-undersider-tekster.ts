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
