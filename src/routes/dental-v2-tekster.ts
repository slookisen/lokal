/**
 * The words that are new on Finn-tannlege's new pages (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside), in one place: Daniel
 * approves them word for word, and dental-v2-tekster.test.ts locks them. Words the
 * site had already (the emergency notice, the specialties' descriptions, the
 * «Verifisert» text, the sources) are read from where they were.
 *
 * What must hold for a sentence to stay:
 *  - `naer.note`: the browser sorts the clinics itself and asks for the
 *    nearest by org.nr; no address of ours takes a position (dental-kart.ts).
 *  - `forsiden.gratis`: from /hvordan-det-fungerer. No clinic can pay for a
 *    place in the list: the order is in listPublicDentalAgents().
 */
export const DENTAL_V2_TEKST = {
  meny: { apne: "Meny", sok: "Søk", akutt: "Akutt", spesialister: "Spesialister", fylker: "Fylker", klinikker: "For klinikker", om: "Om" },
  forsiden: {
    ingress: (n: string) => `Uavhengig oversikt over ${n} tannlegeklinikker i Norge, med Helfo-avtale, spesialiteter og åpningstider.`,
    felt: "Sted, klinikk eller spesialist",
    sok: "Søk",
    gull: "Gullet viser hvor klinikkene er.",
    gratis: "Oppføring er gratis. Vi tar ikke betalt for å vises i søkeresultatene.",
  },
  naer: {
    knapp: "Nær meg",
    note: "Posisjonen din sendes ikke til oss. Nettleseren finner selv ut hva som er nærmest.",
    tittel: "Klinikkene nærmest deg",
    leter: "Finner ut hvor du er …",
    nektet: "Vi fikk ikke posisjonen din. Skriv inn stedet i søkefeltet.",
    luftlinje: "Avstandene er i luftlinje.",
  },
  treff: {
    en: "1 klinikk",
    flere: (n: string) => `${n} klinikker`,
    ingen: "Ingen klinikker funnet",
    ingenHjelp: "Prøv et annet sted, eller færre ord.",
    alle: (n: string) => `Se alle ${n}`,
    kart: (vist: string, alle: string) => `Kartet viser ${vist} av ${alle}.`,
    tilbake: "Tilbake til hele landet",
    leter: "Søker …",
    feil: "Søket svarte ikke. Prøv igjen.",
  },
  akutt: {
    tittel: "Har du vondt nå?",
    legevakt: "Ring legevakten",
    nod: "Ring 113 ved akutt fare",
    klinikker: "Klinikker som oppgir akutthjelp",
  },
  spesialister: {
    tittel: "Hvilken spesialist trenger du?",
    ingress: "Gullet viser hva hver av dem behandler.",
    dra: "Dra for å se behandlingen",
    se: (hvem: string) => `Finn ${hvem}`,
    // Slug → the trouble as the patient has it, what the specialist is called, and «Finn en …».
    rader: {
      kjeveortopedi: ["Skjeve tenner eller feil bitt", "Kjeveortoped", "en kjeveortoped"],
      "oral-kirurgi-og-oral-medisin": ["Visdomstenner og inngrep i kjeven", "Oralkirurg", "en oralkirurg"],
      periodonti: ["Sykdom i tannkjøttet", "Periodontist", "en periodontist"],
      endodonti: ["Rotfylling", "Endodontist", "en endodontist"],
      pedodonti: ["Barn og unge", "Pedodontist", "en pedodontist"],
      "oral-protetikk": ["Kroner, broer og nye tenner", "Protetiker", "en protetiker"],
      "kjeve-og-ansiktsradiologi": ["Røntgen av tenner og kjeve", "Kjeve- og ansiktsradiolog", "en kjeve- og ansiktsradiolog"],
    } as Record<string, readonly [string, string, string]>,
  },
  kort: {
    tittel: "Slik leser du et klinikkort",
    rader: [
      ["Verifisert", "Den siste kontrollen fant klinikken aktiv i Brønnøysundregistrene, og nettstedet eller en offentlig oppføring bekreftet."],
      ["Helfo-avtale", "Klinikken har direkteoppgjør. Helfos del av en behandling som gir støtte, går rett til klinikken, og du betaler resten."],
      ["Tar imot akuttpasienter", "Klinikken sier det selv. Det betyr ikke at den kan ta imot deg nå, så ring før du drar dit."],
      ["Rekkefølgen", "Ingen klinikk kan betale for å stå øverst. Klinikker med «Verifisert» kommer først."],
    ],
    kilder: "Metode og kilder",
  },
  steder: { tittel: "Hele landet, sted for sted", byer: "De største stedene" },
  assistent: {
    tittel: "Spør assistenten din",
    tekst: "Koble Finn-tannlege til Claude, ChatGPT eller en annen assistent, og spør med egne ord. Den søker i den samme oversikten. Det er gratis, og du trenger ingen konto hos oss.",
    knapp: "Slik kobler du til",
    kopier: "Kopier adressen",
    kopiert: "Kopiert",
  },
  klinikkbaand: {
    tittel: "Er dette din klinikk?",
    tekst: "Se klinikken slik pasientene ser den, og hva som mangler.",
    felt: "Navnet på klinikken",
    knapp: "Se i speilet",
  },
  tall: { tittel: "Hvor mye oversikten brukes" },
  bilder: "Kartet og tennene er tegnet på datamaskin.",
  liste: {
    kart: "Klinikkene på kartet",
    sentrum: "Gull uten eksakt adresse står midt i postnummeret eller på stedet.",
  },
  profil: { omtrent: "Omtrentlig plassering, ut fra postnummeret eller stedet." },
} as const;

/**
 * The words of the street map (A2A dev-request
 * 2026-12-26-finn-tannlege-gatekart). What must hold for a sentence to stay:
 *  - `personvern`: the browser gets the map's pictures straight from
 *    Kartverket, and asks for none before the map is opened
 *    (src/porselen/gatekart.js; checked in a browser for the PR).
 *  - `feilKart`: the clinics come from us, so they are there without it.
 */
export const DENTAL_GATEKART_TEKST = {
  apne: "Zoom inn på gatekart",
  tittel: "Klinikkene på kartet",
  lukk: "Lukk",
  inn: "Zoom inn",
  ut: "Zoom ut",
  eksakt: "Eksakt adresse",
  omtrentlig: "Omtrentlig, bare postnummer",
  omtrent: "Omtrentlig plassering, ut fra postnummeret eller stedet.",
  her: (n: string) => `${n} klinikker her`,
  ring: (nummer: string) => `Ring ${nummer}`,
  se: "Se klinikken",
  lukkKort: "Lukk klinikken",
  henter: "Henter klinikkene …",
  feilKlinikker: "Klinikkene kom ikke. Lukk kartet og prøv igjen.",
  feilKart: "Kartverket svarer ikke akkurat nå, så gatene mangler. Klinikkene står der de skal.",
  personvern: "gatekartet. Når du åpner det, henter nettleseren din kartbildene rett fra Kartverket. Kartverket får da IP-adressen din og ser hvilket område du ser på. Ingenting hentes derfra før du åpner gatekartet.",
} as const;
