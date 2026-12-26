/**
 * produsentguider-tekster.ts — the text of the guides for producers
 * («Produsentløftet» P5-4). One file, so Daniel can read all of it in one
 * place. NOT approved: written during the build from the titles in T15 (A2A
 * marketing-drafts/2026-12-15-produsentloftet-tekstutkast.md). Nothing here is
 * shown while PRODUSENTGUIDER_ENABLED is off.
 *
 * Every statement about what the service does was checked against the code on
 * the day it was written, and produsentloftet-p5.test.ts (the t-* checks)
 * holds the ones a test can hold. Change what the service does, and the test
 * asks you to look at the guide again.
 *
 * Rules (the draft's «Regler for alle tekstene»):
 *   - the two sentences in `lede` answer the question in the title;
 *   - never a promise of placement, customers or sales;
 *   - «hentet» about the number «Med i AI-søk»;
 *   - none of the words «MCP», «A2A», «protokoll», «agent-kort»;
 *   - a link to «Sjekk om du står oppført» (the renderer adds the button; the
 *     first step of each guide links to it too).
 */

import { OPPLEVAGENT_PRICE_MESSAGE } from "../owner-features/price-message";
import { PRODUSENT_GUIDE_PATHS } from "../config/produsentguide-paths";
import { opplevagentTakeOverButtonName } from "../services/produsentloftet";
import type { GuideLinks, ProdusentGuide } from "./produsentguider";

const CHECK_LABEL = "Sjekk om du står oppført";

const check = (l: GuideLinks, text: string): string => `<a href="${l.check}">${text}</a>`;

// The same paragraph in every guide: what we cannot promise.
const NO_PROMISE_RFB =
  "<p>Vi bestemmer ikke hva en AI-assistent svarer, og vi kan ikke love at den nevner deg. Ingen kan betale for plassering hos oss, og vi lover verken kunder eller salg. Det vi kan si, er at riktige opplysninger gir assistenten noe riktig å svare med.</p>";
const NO_PROMISE_OA =
  "<p>Vi bestemmer ikke hva en AI-assistent svarer, og vi kan ikke love at den nevner deg. Ingen kan betale for plassering hos oss, og vi lover verken gjester eller salg. Det vi kan si, er at riktige opplysninger gir assistenten noe riktig å svare med.</p>";

const FAQ_FREE_RFB = {
  q: "Koster det noe å stå oppført?",
  a: "Nei. Det er gratis å stå oppført på Rett fra Bonden, å bli funnet og å ta over profilen.",
};
const FAQ_NO_PAID_PLACEMENT_RFB = {
  q: "Kan jeg betale for å komme høyere opp?",
  a: "Nei. Ingen kan betale for plassering hos oss, og vi selger ikke annonser.",
};
const FAQ_CLAIM_RFB = {
  q: "Hvordan bekrefter jeg at profilen er min?",
  a: "Vi sender en kode til e-postadressen som står på profilen. Står det ingen adresse der, eller er den feil, ser vi på forespørselen for hånd.",
};

export const PRODUSENT_GUIDE_TEXTS: readonly ProdusentGuide[] = [
  // ── 1. Rett fra Bonden ────────────────────────────────────────────────────
  {
    key: "ai",
    site: "rfb",
    path: PRODUSENT_GUIDE_PATHS.rfb.ai,
    ref: "ai",
    title: "Slik blir gårdsbutikken din funnet i ChatGPT og andre AI-assistenter",
    metaDescription:
      "Slik blir gårdsbutikken din funnet når noen spør ChatGPT eller en annen AI-assistent om lokal mat: sjekk om du står oppført på Rett fra Bonden, ta over profilen og rett opplysningene. Det er gratis.",
    lede: [
      "En AI-assistent svarer ut fra opplysninger den kan hente og lese: hva du selger, hvor du holder til, når du har åpent og hvordan kunden får tak i deg.",
      "Står du oppført på Rett fra Bonden med riktige opplysninger, kan assistentene hente dem derfra, og det er gratis.",
    ],
    checkLabel: CHECK_LABEL,
    sections: [
      {
        heading: "Gjør dette",
        html: (l) => `<ol>
      <li><strong>Sjekk om du står oppført.</strong> Søk på navnet ditt på ${check(l, "siden for produsenter")}. Mange produsenter står der allerede, fordi profilene er bygget på offentlige kilder.</li>
      <li><strong>Ta over profilen.</strong> Velg «Dette er min butikk». Vi sender en kode til e-postadressen som står på profilen, og med den bekrefter du at profilen er din. Står det ingen adresse der, eller er den feil, ser vi på forespørselen for hånd.</li>
      <li><strong>Rett opplysningene.</strong> Se over beskrivelsen, varene, åpningstidene og kontaktopplysningene. Assistentene henter opplysningene fra profilen din.</li>
      <li><strong>Står du ikke oppført?</strong> Registrer deg samme sted. Du trenger navn, en kort beskrivelse, e-postadresse og hva slags varer du selger. Vi ser over nye profiler før de vises.</li>
    </ol>`,
      },
      {
        heading: "Hvor får assistentene svarene fra?",
        html: () => `<p>Assistentene bruker flere kilder: søk på nettet, nettsider de kan lese, og tjenester de er koblet til. Rett fra Bonden er en slik tjeneste. Vi har en app i ChatGPT, og tjenesten kan kobles til Claude og andre assistenter. Profilsiden din er også en vanlig nettside som søkemotorer og assistenter kan lese.</p>
    <p>Når en assistent henter opplysninger fra oss, får den det som står på profilen: navn, sted, beskrivelse, varer, åpningstider og kontaktopplysninger. Mangler noe, har assistenten mindre å svare med.</p>`,
      },
      {
        heading: "Se om profilen blir hentet",
        html: () => `<p>Profilen kan vise tallet «Med i AI-søk». Det teller hvor mange ganger profilen har vært blant treffene en AI-assistent har hentet fra oss. Tallet sier ikke om assistenten nevnte deg i svaret, for det vet vi ikke.</p>`,
      },
      { heading: "Det vi ikke kan love", html: () => NO_PROMISE_RFB },
    ],
    faq: [
      FAQ_FREE_RFB,
      FAQ_NO_PAID_PLACEMENT_RFB,
      {
        q: "Må jeg ha egen nettside?",
        a: "Nei. Profilen din på Rett fra Bonden er en egen side på nettet. Har du nettside, kan du legge inn adressen.",
      },
      FAQ_CLAIM_RFB,
      {
        q: "Kan dere love at ChatGPT nevner gården min?",
        a: "Nei. Vi bestemmer ikke hva en assistent svarer. Vi gjør opplysningene dine tilgjengelige for assistenter som henter dem fra oss.",
      },
    ],
  },

  // ── 2. Rett fra Bonden ────────────────────────────────────────────────────
  {
    key: "opplysninger",
    site: "rfb",
    path: PRODUSENT_GUIDE_PATHS.rfb.opplysninger,
    ref: "opplysninger",
    title: "Sju opplysninger AI-assistenter trenger om gården din",
    metaDescription:
      "Sju opplysninger en AI-assistent trenger for å svare riktig om gården din: varer, sted, åpningstider, kontakt, hvor du selger, betaling og en kort beskrivelse. Slik legger du dem inn på Rett fra Bonden.",
    lede: [
      "En AI-assistent kan bare svare med det den finner om deg.",
      "Disse sju opplysningene bør stå på profilen din: hva du selger, hvor du holder til, når du har åpent, hvordan kunden når deg, hvor du selger, hvordan kunden betaler, og en kort beskrivelse.",
    ],
    checkLabel: CHECK_LABEL,
    sections: [
      {
        heading: "De sju opplysningene",
        html: () => `<ol>
      <li><strong>Hva du selger.</strong> Legg inn varene, gjerne med pris. Den som spør etter honning eller lammekjøtt, skal kunne finne deg på varen og ikke bare på navnet.</li>
      <li><strong>Hvor du holder til.</strong> Adresse og postnummer. Mange spør etter noe i nærheten eller i en bestemt kommune.</li>
      <li><strong>Når du har åpent.</strong> Uten åpningstider kan ikke assistenten si når kunden kan komme.</li>
      <li><strong>Hvordan kunden når deg.</strong> Telefon, e-post og nettside om du har.</li>
      <li><strong>Hvor du selger.</strong> Henting på gården, REKO-ring, Bondens marked eller levering.</li>
      <li><strong>Hvordan kunden betaler.</strong> For eksempel Vipps, kort eller kontant.</li>
      <li><strong>En kort beskrivelse.</strong> Skriv med egne ord hva du driver med, og hva som er spesielt hos deg.</li>
    </ol>`,
      },
      {
        heading: "Slik legger du dem inn",
        html: (l) => `<p>Først ${check(l, "sjekker du om du står oppført")}. Så tar du over profilen, og da kan du rette opplysningene selv. Det er gratis.</p>
    <p>Vil du se hele veien fra søk til ferdig profil, står den i <a href="${l.guide.ai}">guiden om å bli funnet i ChatGPT og andre AI-assistenter</a>.</p>`,
      },
      {
        heading: "Er du økologisk?",
        html: () => `<p>Økologisk merking viser vi bare når godkjenningen står i Debios register. Krysser du av for Debio eller økologisk selv uten at godkjenningen står der, viser vi ikke merkingen.</p>`,
      },
      { heading: "Det vi ikke kan love", html: () => NO_PROMISE_RFB },
    ],
    faq: [
      {
        q: "Må jeg fylle ut alle sju?",
        a: "Nei. Men hver opplysning som mangler, er et spørsmål assistenten ikke kan svare på.",
      },
      {
        q: "Må jeg oppgi priser?",
        a: "Nei. Varene kan stå uten pris.",
      },
      {
        q: "Hvem kan endre opplysningene?",
        a: "Den som har tatt over profilen. Vi bekrefter eierskapet med en kode til e-postadressen som står på profilen.",
      },
      FAQ_FREE_RFB,
      FAQ_NO_PAID_PLACEMENT_RFB,
    ],
  },

  // ── 3. Rett fra Bonden ────────────────────────────────────────────────────
  {
    key: "reko",
    site: "rfb",
    path: PRODUSENT_GUIDE_PATHS.rfb.reko,
    ref: "reko",
    title: "Selger du på REKO uten egen nettside? Slik blir du funnet",
    metaDescription:
      "Du trenger ikke egen nettside for å bli funnet. Slik får du en profil på Rett fra Bonden som søkemotorer og AI-assistenter kan lese, med varene dine og hvor du selger. Det er gratis.",
    lede: [
      "Du trenger ikke egen nettside for å bli funnet.",
      "En profil på Rett fra Bonden er en egen side på nettet med varene dine, hvor du selger og hvordan kunden får tak i deg, og både søkemotorer og AI-assistenter kan lese den.",
    ],
    checkLabel: CHECK_LABEL,
    sections: [
      {
        heading: "Gjør dette",
        html: (l) => `<ol>
      <li><strong>Sjekk om du står oppført.</strong> Søk på navnet ditt på ${check(l, "siden for produsenter")}.</li>
      <li><strong>Står du ikke der, registrerer du deg samme sted.</strong> Du trenger navn, en kort beskrivelse, e-postadresse og hva slags varer du selger. Feltet for nettside kan stå tomt.</li>
      <li><strong>Skriv hvor du selger.</strong> For eksempel hvilken REKO-ring du leverer til, hvilket marked du står på, eller at kunden kan hente hos deg.</li>
      <li><strong>Legg inn varene.</strong> Da kan du bli funnet på det du selger, og ikke bare på navnet.</li>
    </ol>
    <p>Vi ser over nye profiler før de vises.</p>`,
      },
      {
        heading: "Hva med REKO-gruppa på Facebook?",
        html: () => `<p>REKO-ringene bruker som regel Facebook-grupper. Det som står i en lukket gruppe, kan verken søkemotorer eller AI-assistenter lese. Profilen din hos oss er åpen, og den forteller hvor kunden finner deg. Den erstatter ikke REKO-ringen, men hjelper flere å finne veien dit.</p>`,
      },
      {
        heading: "Hva bør stå på profilen?",
        html: (l) => `<p>Sju opplysninger dekker det meste en kunde spør om. De står i <a href="${l.guide.opplysninger}">guiden om hva AI-assistenter trenger å vite om gården din</a>.</p>`,
      },
      { heading: "Det vi ikke kan love", html: () => NO_PROMISE_RFB },
    ],
    faq: [
      {
        q: "Må jeg ha egen nettside?",
        a: "Nei. Du kan registrere deg uten nettside, og profilen din på Rett fra Bonden er en egen side på nettet.",
      },
      {
        q: "Må jeg ha organisasjonsnummer?",
        a: "Nei. Organisasjonsnummer er valgfritt når du registrerer deg.",
      },
      {
        q: "Hvor lang tid tar det før profilen vises?",
        a: "Vi ser over nye profiler før de vises. Hvor lang tid det tar, varierer.",
      },
      FAQ_FREE_RFB,
      FAQ_NO_PAID_PLACEMENT_RFB,
    ],
  },

  // ── 4. Opplevagent ────────────────────────────────────────────────────────
  {
    key: "ai",
    site: "opplevagent",
    path: PRODUSENT_GUIDE_PATHS.opplevagent.ai,
    ref: "ai",
    title: "Slik finner gjestene bryggeriet, sideriet eller gården din når de spør en AI-assistent",
    metaDescription:
      "Slik blir bryggeriet, sideriet eller gården din funnet når noen spør en AI-assistent om et sted å besøke: sjekk om du står oppført på Opplevagent, ta over profilen og rett opplysningene.",
    lede: [
      "Når noen spør en AI-assistent om et bryggeri, sideri eller gårdsutsalg å besøke, svarer den ut fra opplysninger den kan hente: hvem du er, hvor du holder til, hva du lager og når du har åpent.",
      "Står du oppført på Opplevagent med riktige opplysninger, kan assistentene hente dem derfra, og det er gratis å stå oppført.",
    ],
    checkLabel: CHECK_LABEL,
    sections: [
      {
        heading: "Gjør dette",
        html: (l) => `<ol>
      <li><strong>Sjekk om du står oppført.</strong> ${check(l, "Søk på navnet til bedriften")}. Profilen finnes ofte allerede. Den er bygget på offentlige kilder: Brønnøysundregistrene og bedriftens egen nettside.</li>
      <li><strong>Ta over profilen.</strong> På profilsiden velger du «${opplevagentTakeOverButtonName()}». Vi sender en innloggingslenke til en adresse vi har funnet for bedriften, som regel på bedriftens egen nettside. Har vi ikke funnet noen adresse, bekrefter vi eierskapet for hånd: skriv til kontakt@opplevagent.no.</li>
      <li><strong>Rett opplysningene.</strong> Du kan endre beskrivelsen, teksten om besøket, åpningstidene, produktene og nettadressen.</li>
      <li><strong>Bestem om gjester skal kunne be om besøk.</strong> Det er slått av til du slår det på, og ingenting er avtalt før du har sagt ja.</li>
    </ol>
    <p>Finner du ikke profilen, eller har du ikke tilgang til adressen vi sender lenken til, hjelper vi deg på <a href="mailto:kontakt@opplevagent.no">kontakt@opplevagent.no</a>.</p>`,
      },
      {
        heading: "Hvor får assistentene svarene fra?",
        html: () => `<p>Assistentene bruker flere kilder: søk på nettet, nettsider de kan lese, og tjenester de er koblet til. Opplevagent er en slik tjeneste. Vi har en app i ChatGPT, og tjenesten kan kobles til Claude og andre assistenter. Profilsiden din er også en vanlig nettside som søkemotorer og assistenter kan lese.</p>`,
      },
      { heading: "Det vi ikke kan love", html: () => NO_PROMISE_OA },
    ],
    faq: [
      {
        q: "Koster det noe?",
        a: `Det er gratis å stå oppført og å ta over profilen. Om besøk: ${OPPLEVAGENT_PRICE_MESSAGE}`,
      },
      {
        q: "Kan jeg betale for å komme høyere opp?",
        a: "Nei. Ingen kan betale for plassering hos oss.",
      },
      {
        q: "Kan alle tilbydere ta over profilen sin?",
        a: "I dag gjelder det produsenter med gårdssalg og besøk, som bryggerier, siderier og gårdsutsalg.",
      },
      {
        q: "Hvordan bekrefter jeg at profilen er min?",
        a: "Vi sender en innloggingslenke til en adresse vi har funnet for bedriften, som regel på bedriftens egen nettside. Du trenger ikke passord. Har vi ikke funnet noen adresse, bekrefter vi eierskapet for hånd: skriv til kontakt@opplevagent.no.",
      },
      {
        q: "Kan dere love at assistenten nevner stedet mitt?",
        a: "Nei. Vi bestemmer ikke hva en assistent svarer. Vi gjør opplysningene dine tilgjengelige for assistenter som henter dem fra oss.",
      },
    ],
  },
];
