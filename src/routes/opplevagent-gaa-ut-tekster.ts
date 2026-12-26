/**
 * The words of «Gå ut», the pages for the experiences that are not drink from a
 * farm (A2A dev-request 2026-12-26-opplevagent-gaa-ut-andre-opplevelser). New
 * sentences only: names, numbers and descriptions come from the catalogue.
 *
 * The site's owner reads every one of them before the switch is turned on;
 * routes/opplevagent-gaa-ut.test.ts keeps the checksum of the list that was read.
 */

/** The kinds, in the order they stand, with the picture through the gate. `vis: false`: not on the entrance yet. */
export const GAA_UT_SLAG: Record<string, { navn: string; hva: string; bilde: string; vis?: false }> = {
  kultur_historie: { navn: "Kultur og historie", hva: "Museer, folkemuseer, gamle hus og byvandringer.", bilde: "ut-kultur" },
  natur_friluft: { navn: "Natur og friluft", hva: "Fjellturer, kajakk, bre og havfiske.", bilde: "ut-natur" },
  sightseeing_transport: { navn: "Turer og sightseeing", hva: "Fjordcruise, båtturer og utsikt.", bilde: "ut-tur" },
  overnatting_opplevelse: { navn: "Overnatting", hva: "Rorbuer, hytter og fjellstuer.", bilde: "ut-overnatting" },
  adrenalin_action: { navn: "Fart og spenning", hva: "Rafting, klatring og zipline.", bilde: "ut-fart" },
  dyreliv_safari: { navn: "Dyr og safari", hva: "Hval, havørn, rein og hundespann.", bilde: "ut-dyr" },
  vinter_sno: { navn: "Vinter og snø", hva: "Alpint, langrenn og hundekjøring.", bilde: "ut-vinter" },
  velvaere_spa: { navn: "Ro og velvære", hva: "Badstuer, bad og spa.", bilde: "ut-velvaere" },
  // Most of these are shops and places to eat. They come to the entrance when the owner has said which of them are experiences (slice U0).
  mat_drikke: { navn: "Mat og drikke", hva: "", bilde: "ut-mat", vis: false },
};

export const GAA_UT = {
  h1: "Gå ut.",
  ingress: "Fjell, sjø, museer og gårder. Finn noe å gjøre der du er, eller dit du skal.",
  sokHer: "Sted eller aktivitet",
  hvaLyst: "Hva har du lyst til?",
  hvor: "Hvor i landet?",
  hjemme: "Bak dørene er det noen hjemme.",
  hjemmeT: "Gårdssalg finner du på forsiden. Der spør du om å få komme på besøk.",
  antallKommuner: "{antall} opplevelser i {kommuner} kommuner. Du bestiller hos tilbyderen.",
  antall: "{antall} opplevelser. Du bestiller hos tilbyderen.",
  en: "Én opplevelse. Du bestiller hos tilbyderen.",
  under300: "Under 300 kroner",
  omVinteren: "Om vinteren",
  ingen: "Ingen treff. Ta bort et av valgene.",
  andreSteder: "Andre steder",
  velgFylke: "Velg fylke",
  velgSlag: "Velg hva du har lyst til",
  bildet: "Bildet er laget på datamaskin",
  /** On «Slik rangerer vi», under «I lister uten søk»: the order these lists have. In place of the words of today, while the switch is on. */
  rangering: "På siden med alle opplevelser, og på side 2 og videre i de andre listene, kommer de vi er sikrest på opplysningene til, først, og deretter sorteres de etter tittel. På første side til en kategori, et fylke eller en kommune står alle opplevelsene i alfabetisk rekkefølge. Er de fra flere fylker eller av flere slag, står hver gruppe for seg. På sidene for fylke og kommune kan du velge «Nærmest deg først». Da sorteres de etter avstand.",
} as const;

/** Words the site has today, said on these pages too. */
export const GAA_UT_KJENT = {
  alle: "Alle opplevelser",
  seAlle: "Se alle opplevelser",
  sok: "Søk",
  finnDor: "Finn ei dør",
  naermest: "Nærmest deg først",
  naerMeg: "Nær meg",
  henter: "Henter posisjon …",
  avslatt: "Posisjon avslått",
  skrivSted: "…eller skriv inn sted",
  brukSted: "Bruk sted",
  produsenter: "Produsenter",
  opplevelser: "Opplevelser",
  treff: "{antall} treff",
  filtrer: "Filtrer opplevelser",
  ferdigSok: "Søk i opplevelser",
} as const;

export const alleGaaUtTekster = (): string[] => [
  ...Object.values(GAA_UT_SLAG).flatMap((s) => [s.navn, s.hva]).filter(Boolean),
  ...Object.values(GAA_UT),
];
