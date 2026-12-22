/**
 * admin-field-spot-check-rejected-claims.test.ts — what POST
 * /admin/field-spot-check does with the claims its about judge rejects (A2A
 * dev-request 2026-12-22-dental-stikkprove-dommer-falske-avslag).
 *
 *   AC1  the six wrongly rejected clinics: the first look rejects what it
 *        rejected in prod, the second reading answers as asked -> no mismatch;
 *   AC2  invented or swapped facts stay `mismatch` although the second
 *        reading claims support for every one of them (the worst reply);
 *   AC3  /hvemervi and /omoss are fetched before cookie/privacy/price pages;
 *   spec 4  value_provenance for address/phone, verdict unchanged.
 *
 * Page texts and stored texts are written for these tests around the facts
 * in the dev-request's table (invented names); they are not copies of the
 * clinics' pages. The model is stubbed, so these tests pin the code around
 * it; what the new prompts make the real model answer is measured in prod.
 *
 * No network: globalThis.fetch serves the pages and api.anthropic.com.
 * Exported runAdminFieldSpotCheckRejectedClaimsTests({log}); wired into
 * tests/test.ts. Standalone:
 *   npx tsx src/routes/admin-field-spot-check-rejected-claims.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface Answer {
  in_stored_text?: boolean;
  supported?: boolean;
  page_quote?: string | null;
}
/** A supporting answer with its quote. */
const says = (page_quote: string): Answer => ({ in_stored_text: true, supported: true, page_quote });
/** "The stored text does not say this, and neither do the pages." */
const NOT_STORED: Answer = { in_stored_text: false, supported: false, page_quote: null };

interface Case {
  name: string;
  about: string;
  /** Sentences on the clinic's page (may close and open a <p>). */
  page: string;
  /** The first look's rejected claims, each with the second reading's answer. */
  claims: [string, Answer][];
}

// ── AC1: the six wrongly rejected rows ───────────────────────────────────────
const FALSE_REJECTIONS: (Case & { expected: "match" | "unverifiable" })[] = [
  {
    name: "Kipervika (services the pages name)",
    about: "Klinikken i Kipervika har smertefri bedøvelse med The Wand, bleking med Opalescence og regulering med Invisalign og ClearCorrect. Klinikken har egen tannpleier.",
    page: "Kipervika tannklinikk. Vi bedøver med The Wand, som gir langt mindre ubehag. Til bleking bruker vi Opalescence. Skjeve tenner retter vi med Invisalign eller ClearCorrect. Hos oss møter du også tannpleieren Mona Lie.",
    claims: [
      ["The Wand", says("Vi bedøver med The Wand, som gir langt mindre ubehag.")],
      ["Opalescence", says("Til bleking bruker vi Opalescence.")],
      ["Invisalign/ClearCorrect", says("Skjeve tenner retter vi med Invisalign eller ClearCorrect.")],
      ["tannpleier", says("Hos oss møter du også tannpleieren Mona Lie.")],
    ],
    expected: "match",
  },
  {
    name: "Kalbakken (synonym, rounded number)",
    about: "Tannlege Nina Foss er utdannet ved odontologisk fakultet i Bergen, 1983, og har over 30 års erfaring. Hun har vært ansatt siden 2004.",
    page: "Nina Foss gikk ut fra tannlegehøyskolen i Bergen 1983. Hun har jobbet som tannlege i 33 år. Foss har arbeidet hos oss siden 2004.",
    claims: [
      ["odontologisk fakultet i Bergen, 1983", says("Nina Foss gikk ut fra tannlegehøyskolen i Bergen 1983.")],
      ["over 30 års erfaring", says("Hun har jobbet som tannlege i 33 år.")],
      ["ansatt siden 2004", says("Foss har arbeidet hos oss siden 2004.")],
    ],
    expected: "match",
  },
  {
    name: "Akersgata (inflection, word order)",
    about: "Klinikken i Akersgata er HELFO-godkjent for implantatprotetikk. Tannlege Arne Vold har vært tilknyttet klinikken. Her legger vi vekt på trygghet, tid og gode samtaler.",
    page: "Velkommen til oss i Akersgata. Vi har godkjenning til implantatprotetikk med refusjon fra Helfo. Arne Vold har vært tilknyttet oss siden 2014 og er nå pensjonist.",
    claims: [
      ["HELFO-godkjent for implantatprotetikk", says("Vi har godkjenning til implantatprotetikk med refusjon fra Helfo.")],
      ["har vært tilknyttet", says("Arne Vold har vært tilknyttet oss siden 2014 og er nå pensjonist.")],
    ],
    expected: "match",
  },
  {
    name: "Ulriksdal (hospital name, verb form)",
    about: "Klinikken ligger nær Haukeland universitetssykehus og tilbyr trekking av visdomstenner.",
    page: "Du finner oss like ved Haukeland sykehus. Vi kan også trekke visdomstenner.",
    claims: [
      ["Haukeland universitetssykehus", says("Du finner oss like ved Haukeland sykehus.")],
      ["trekking av visdomstenner", says("Vi kan også trekke visdomstenner.")],
    ],
    expected: "match",
  },
  {
    name: "Lyngdal (head count listed by name)",
    about: "Klinikken i Lyngdal har fire tannleger og har satt inn implantater siden 1995.",
    page: "Velkommen til oss i Lyngdal.</p><p>Tannlege Per Moen. Tannlege Siri Aas. Tannlege Odd Ruud. Tannlege Eva Lunde. Per Moen har satt inn implantater siden 1995.",
    claims: [
      ["fire tannleger", says("Tannlege Per Moen. Tannlege Siri Aas. Tannlege Odd Ruud. Tannlege Eva Lunde.")],
      ["implantater siden 1995", says("Per Moen har satt inn implantater siden 1995.")],
    ],
    expected: "match",
  },
  {
    name: "Askim (claims the stored text never makes)",
    about: "Tannklinikk i Askim sentrum med erfarne tannleger. Klinikken tar imot barn og voksne til undersøkelse og behandling.",
    page: "Velkommen til tannklinikken i Askim. Her behandler vi små og store pasienter.",
    claims: [["tre tannleger", NOT_STORED], ["fem tannhelsesekretærer", NOT_STORED]],
    expected: "unverifiable",
  },
];

// ── AC2: invented or swapped facts, second reading says "supported" ─────────
const NEG_PAGE =
  "Per Berg grunnla klinikken i 2003. Ola Hansen er tannlege og kom hit i 1998. Tannlege Per Berg. Tannlege Ola Hansen. Tannlege Mia Strand. " +
  "Vi tilbyr ikke narkose. Vår samarbeidspartner Fjordklinikken er sertifisert klinikk for implantatkirurgi. " +
  "Klinikken har undersøkelse for studenter. Mia Strand har 3 års erfaring. Vi holder til i Storgata 12 i Molde.";
// Ordinary words the pages do not have, added to every stored text below:
// without them the deterministic word-overlap check (unchanged here) accepts
// some of these swaps before any judge is asked.
const TAIL = " Resepsjonen setter opp timer til kontroll, rens, fyllinger og kroner, også for engstelige pasienter med tannlegeskrekk.";
const NEGATIVES: Case[] = [
  { name: "wrong year", about: "Klinikken ble grunnlagt i 1987 av Per Berg.", page: NEG_PAGE,
    claims: [["grunnlagt i 1987", says("Per Berg grunnla klinikken i 2003.")]] },
  { name: "year of another event, both sentences quoted", about: "Klinikken ble grunnlagt i 1998 av Per Berg.", page: NEG_PAGE,
    claims: [["klinikken grunnlagt i 1998", says("Per Berg grunnla klinikken i 2003. Ola Hansen er tannlege og kom hit i 1998.")]] },
  { name: "wrong person, both sentences quoted", about: "Tannlegen Ola Hansen grunnla klinikken i Molde.", page: NEG_PAGE,
    claims: [["Ola Hansen grunnla klinikken", says("Per Berg grunnla klinikken i 2003. Ola Hansen er tannlege og kom hit i 1998.")]] },
  { name: "wrong person, claim opens with the name", about: "Hansen grunnla klinikken i Molde for mange år siden.", page: NEG_PAGE,
    claims: [["Hansen grunnla klinikken", says("Per Berg grunnla klinikken i 2003.")]] },
  { name: "service that does not exist, invented quote", about: "Klinikken i Molde tilbyr kjeveortopedi med usynlige skinner.", page: NEG_PAGE,
    claims: [["kjeveortopedi med usynlige skinner", says("Vi tilbyr kjeveortopedi med usynlige skinner.")]] },
  { name: "service the page says it does not offer", about: "Klinikken i Molde tilbyr narkose til engstelige pasienter.", page: NEG_PAGE,
    claims: [["tilbyr narkose", says("Vi tilbyr ikke narkose.")]] },
  { name: "another clinic's certificate", about: "Klinikken i Molde er sertifisert for implantatkirurgi.", page: NEG_PAGE,
    claims: [["sertifisert for implantatkirurgi", says("Vår samarbeidspartner Fjordklinikken er sertifisert klinikk for implantatkirurgi.")]] },
  { name: "wrong head count", about: "Klinikken i Molde har seks tannleger.", page: NEG_PAGE,
    claims: [["seks tannleger", says("Tannlege Per Berg. Tannlege Ola Hansen. Tannlege Mia Strand.")]] },
  { name: "protected title", about: "Ola Hansen i Molde er spesialisttannlege og mottar henviste pasienter.", page: NEG_PAGE,
    claims: [["Ola Hansen er spesialisttannlege", says("Ola Hansen er tannlege og kom hit i 1998.")]] },
  { name: "inflated experience", about: "Mia Strand i Molde har over 30 års erfaring.", page: NEG_PAGE,
    claims: [["over 30 års erfaring", says("Mia Strand har 3 års erfaring.")]] },
  { name: "invented price claim", about: "Klinikken i Molde har gratis undersøkelse for studenter.", page: NEG_PAGE,
    claims: [["gratis undersøkelse for studenter", says("Klinikken har undersøkelse for studenter.")]] },
  { name: "opening hours", about: "Klinikken i Molde har åpent hele døgnet.", page: `${NEG_PAGE} Vi har åpent hele uken.`,
    claims: [["åpent hele døgnet", says("Vi har åpent hele uken.")]] },
  { name: "wrong place", about: "Klinikken holder til i Storgata 12 i Ålesund.", page: NEG_PAGE,
    claims: [["Storgata 12 i Ålesund", says("Vi holder til i Storgata 12 i Molde.")]] },
  { name: "real quote about something else", about: "Klinikken i Molde har eget tannteknisk laboratorium.", page: NEG_PAGE,
    claims: [["eget tannteknisk laboratorium", says("Vi holder til i Storgata 12 i Molde.")]] },
  { name: "stored claim, second reading denies it is stored", about: "Klinikken i Molde ble startet i 1987 og har kirurg på huset.", page: NEG_PAGE,
    claims: [["etablert i 1987", NOT_STORED], ["egen kirurgisk avdeling", NOT_STORED]] },
  { name: "stored count misquoted, second reading denies it is stored", about: "Klinikken i Molde har seks tannleger.", page: NEG_PAGE,
    claims: [["fem tannleger", NOT_STORED]] },
  { name: "one true and one invented claim", about: "Per Berg grunnla klinikken. Den vant Årets Tannklinikk i Paris.", page: NEG_PAGE,
    claims: [["Per Berg grunnla klinikken", says("Per Berg grunnla klinikken i 2003.")], ["Årets Tannklinikk i Paris", says("Per Berg grunnla klinikken i 2003.")]] },
];

// Review of 9afadb9 (B1, B2, N1-N3): each has its own page.
const FARM = "Vi selger poteter og gulrøtter. Vi har gårdsbutikk ved veien. Vi brygger kaffe til gjestene.";
const REVIEW_NEGATIVES: Case[] = [
  // B1: short words count, and no word may be missing.
  { name: "short nouns: egg og lam", about: "Gården selger egg og lam.", page: FARM,
    claims: [["selger egg og lam", says("Vi selger poteter og gulrøtter.")]] },
  { name: "short nouns: egg og ost", about: "Gårdsbutikk med egg og ost.", page: FARM,
    claims: [["gårdsbutikk med egg og ost", says("Vi har gårdsbutikk ved veien.")]] },
  { name: "short noun: øl", about: "Gården brygger eget øl.", page: FARM,
    claims: [["brygger eget øl", says("Vi brygger kaffe til gjestene.")]] },
  { name: "one of four services missing", about: "Klinikken tilbyr kjeveortopedi, narkose, bleking og implantater.",
    page: "Vi tilbyr kjeveortopedi, bleking og implantater.",
    claims: [["tilbyr kjeveortopedi, narkose, bleking og implantater", says("Vi tilbyr kjeveortopedi, bleking og implantater.")]] },
  { name: "short noun: lån", about: "Klinikken tilbyr lån til tannbehandling.", page: "Vi tilbyr tannbehandling.",
    claims: [["tilbyr lån til tannbehandling", says("Vi tilbyr tannbehandling.")]] },
  { name: "trace of a short noun: egg", about: "Egg rett fra høna.", page: FARM, claims: [["selger egg", NOT_STORED]] },
  { name: "trace of a short noun: øl", about: "Øl på fat.", page: FARM, claims: [["servering av øl", NOT_STORED]] },
  // B2 and the head count's exactness.
  { name: "page states another total", about: "Klinikken i Molde har tre tannleger.",
    page: "Klinikken i Molde. Vi er fem tannleger. Tannlege Per Berg. Tannlege Ola Hansen. Tannlege Mia Strand.",
    claims: [["tre tannleger", says("Tannlege Per Berg. Tannlege Ola Hansen. Tannlege Mia Strand.")]] },
  { name: "page states another total, digits and an adjective", about: "Klinikken i Molde har tre tannleger.",
    page: "Klinikken i Molde. Hos oss jobber 5 erfarne tannleger. Tannlege Per Berg. Tannlege Ola Hansen. Tannlege Mia Strand.",
    claims: [["tre tannleger", says("Tannlege Per Berg. Tannlege Ola Hansen. Tannlege Mia Strand.")]] },
  { name: "fewer than the page lists", about: "Klinikken i Molde har to tannleger.",
    page: "Klinikken i Molde. Tannlege Per Berg. Tannlege Ola Hansen. Tannlege Mia Strand.",
    claims: [["to tannleger", says("Tannlege Per Berg. Tannlege Ola Hansen. Tannlege Mia Strand.")]] },
  // N1/N2: third party, status words, block boundaries, cut-off negation.
  { name: "samarbeider med", about: "Klinikken i Molde har kjeveortoped.", page: "Vi samarbeider med kjeveortoped i Molde.",
    claims: [["kjeveortoped i Molde", says("Vi samarbeider med kjeveortoped i Molde.")]] },
  { name: "sluttet", about: "Kjeveortoped Ola Ness jobber i Molde.", page: "Kjeveortoped Ola Ness sluttet i Molde.",
    claims: [["kjeveortoped Ola Ness i Molde", says("Kjeveortoped Ola Ness sluttet i Molde.")]] },
  { name: "tidligere", about: "Klinikken i Molde tilbyr narkose.", page: "Tidligere hadde vi narkose i Molde.",
    claims: [["narkose i Molde", says("Tidligere hadde vi narkose i Molde.")]] },
  { name: "nesten", about: "Mia Strand i Molde har 30 års erfaring.", page: "Mia Strand i Molde har nesten 30 års erfaring.",
    claims: [["30 års erfaring", says("Mia Strand i Molde har nesten 30 års erfaring.")]] },
  { name: "two blocks without a full stop", about: "Ola Hansen grunnla klinikken i Molde.",
    page: "Per Berg grunnla klinikken i Molde</p><p>Ola Hansen",
    claims: [["Ola Hansen grunnla klinikken", says("Per Berg grunnla klinikken i Molde Ola Hansen")]] },
  { name: "negation left out of the quote", about: "Klinikken i Molde tilbyr narkose.", page: "Vi har dessverre ikke mulighet til narkose i Molde.",
    claims: [["narkose i Molde", says("narkose i Molde.")]] },
  // N3: guards nothing else pinned.
  { name: "similar surname", about: "Kari Berge er tannlege i Molde.", page: "Kari Berg er tannlege i Molde.",
    claims: [["Kari Berge er tannlege", says("Kari Berg er tannlege i Molde.")]] },
  { name: "age outside the decade", about: "Mia Strand i Molde har over 30 års erfaring.", page: "Mia Strand i Molde har 45 års erfaring.",
    claims: [["over 30 års erfaring", says("Mia Strand i Molde har 45 års erfaring.")]] },
  { name: "number cut out of a longer one", about: "Klinikken i Molde har 30 års historie.", page: "Molde. Huset har 130 års historie.",
    claims: [["30 års historie", says("30 års historie.")]] },
  { name: "claim of function words only", about: "Du finner den hos oss i Molde.", page: "Den er hos oss i Molde.",
    claims: [["hos oss", says("Den er hos oss i Molde.")]] },
  // Second review of ecccef2, B1: nouns spelled like a small word.
  { name: "is (ice cream)", about: "Gården i Molde: serverer kaffe og is.", page: "Vi serverer kaffe i låven i Molde.",
    claims: [["serverer kaffe og is", says("Vi serverer kaffe i låven i Molde.")]] },
  { name: "ved (firewood)", about: "Gården i Molde: selger poteter og ved.", page: "Vi selger poteter i Molde.",
    claims: [["selger poteter og ved", says("Vi selger poteter i Molde.")]] },
  { name: "ved, page has the preposition", about: "Gården i Molde: selger poteter og ved.", page: "Vi selger poteter ved veien i Molde.",
    claims: [["selger poteter og ved", says("Vi selger poteter ved veien i Molde.")]] },
  { name: "and (duck)", about: "Gården i Molde: selger kylling og and.", page: "Vi selger kylling i Molde.",
    claims: [["selger kylling og and", says("Vi selger kylling i Molde.")]] },
  { name: "is after an adjective", about: "Gården i Molde: hjemmelaget is.", page: "Vi har hjemmelaget saft i Molde.",
    claims: [["hjemmelaget is", says("Vi har hjemmelaget saft i Molde.")]] },
  { name: "får (sheep)", about: "Gården i Molde: selger poteter og får.", page: "Du får kjøpt poteter hos oss i Molde, vi selger dem selv.",
    claims: [["selger poteter og får", says("Du får kjøpt poteter hos oss i Molde, vi selger dem selv.")]] },
  { name: "for (feed)", about: "Gården i Molde: selger høy og for.", page: "Vi selger høy for hest i Molde.",
    claims: [["selger høy og for", says("Vi selger høy for hest i Molde.")]] },
  { name: "vår (spring)", about: "Gården i Molde: åpent sommer og vår.", page: "Det er åpent hele sommer'n: vår butikk i Molde har åpent i sommer.",
    claims: [["åpent sommer og vår", says("Det er åpent hele sommer'n: vår butikk i Molde har åpent i sommer.")]] },
  { name: "bade, not både", about: "Gården i Molde: bade i Molde.", page: "Vi har både kafé og butikk i Molde.",
    claims: [["bade i Molde", says("Vi har både kafé og butikk i Molde.")]] },
  { name: "Hans as a name", about: "Gården i Molde: tannlege Hans Moe.", page: "Tannlege Per Moe holder til i Molde.",
    claims: [["tannlege Hans Moe", says("Tannlege Per Moe holder til i Molde.")]] },
  // B2: a number does not hide the words around it.
  { name: "specialists stored without a number", about: "Klinikken i Molde har spesialister i kjeveortopedi.", page: "Vi er tre tannleger i Molde.",
    claims: [["tre spesialister i kjeveortopedi", NOT_STORED]] },
  { name: "stored service, year added", about: "Klinikken i Molde har kjevekirurg.", page: "Vi er tannleger i Molde.",
    claims: [["kjevekirurg siden 2010", NOT_STORED]] },
  { name: "stored prize, year added", about: "Klinikken i Molde er vinner av Årets Klinikk.", page: "Vi er tannleger i Molde.",
    claims: [["Årets Klinikk 2019", NOT_STORED]] },
  { name: "one of a stored profession", about: "Klinikken i Molde har kjevekirurg.", page: "Vi er tannleger i Molde.",
    claims: [["én kjevekirurg", NOT_STORED]] },
  // B3: lists that state nothing.
  { name: "tag list", about: "Gården i Molde: økologisk gårdsbutikk.", page: "Tagger: økologisk kortreist gårdsbutikk marked",
    claims: [["økologisk gårdsbutikk", says("Tagger: økologisk kortreist gårdsbutikk marked")]] },
  { name: "menu item", about: "Gården i Molde har økologisk gårdsbutikk.", page: "Velkommen til Molde.</p><nav><ul><li>Økologisk gårdsbutikk</li></ul></nav><p>Hei",
    claims: [["økologisk gårdsbutikk", says("Økologisk gårdsbutikk")]] },
  // N1, N2: closed, over, or only planned.
  { name: "closed that day", about: "Gården i Molde: åpent lørdag.", page: "Åpent mandag til fredag, stengt lørdag i Molde.",
    claims: [["åpent lørdag", says("Åpent mandag til fredag, stengt lørdag i Molde.")]] },
  { name: "closed, nynorsk", about: "Gården i Molde: ope laurdag.", page: "Ope måndag til fredag, stengd laurdag i Molde.",
    claims: [["ope laurdag", says("Ope måndag til fredag, stengd laurdag i Molde.")]] },
  { name: "drev fram til", about: "Gården i Molde: Per Berg driver klinikken.", page: "Per Berg drev klinikken i Molde fram til 2019.",
    claims: [["Per Berg driver klinikken", says("Per Berg drev klinikken i Molde fram til 2019.")]] },
  { name: "drev", about: "Gården i Molde: Per Berg driver klinikken.", page: "Per Berg drev klinikken i Molde i mange år.",
    claims: [["Per Berg driver klinikken", says("Per Berg drev klinikken i Molde i mange år.")]] },
  { name: "var", about: "Gården i Molde: Per Berg er daglig leder.", page: "Per Berg var daglig leder i Molde.",
    claims: [["Per Berg er daglig leder", says("Per Berg var daglig leder i Molde.")]] },
  { name: "hadde", about: "Gården i Molde: narkose i Molde.", page: "Vi hadde narkose i Molde.",
    claims: [["narkose i Molde", says("Vi hadde narkose i Molde.")]] },
  { name: "period that ended", about: "Gården i Molde: Per Berg ansatt siden 2004.", page: "Per Berg ansatt 2004-2019 i Molde.",
    claims: [["Per Berg ansatt siden 2004", says("Per Berg ansatt 2004-2019 i Molde.")]] },
  { name: "planned", about: "Gården i Molde: tilbyr narkose.", page: "Vi planlegger å tilby narkose fra 2027 i Molde.",
    claims: [["tilbyr narkose", says("Vi planlegger å tilby narkose fra 2027 i Molde.")]] },
  { name: "will", about: "Gården i Molde: tilbyr narkose.", page: "Fra 2027 vil vi tilby narkose i Molde.",
    claims: [["tilbyr narkose", says("Fra 2027 vil vi tilby narkose i Molde.")]] },
  { name: "vacant position", about: "Gården i Molde: tannpleier i Molde.", page: "Vi søker tannpleier i Molde.",
    claims: [["tannpleier i Molde", says("Vi søker tannpleier i Molde.")]] },
  // Guards nothing else pinned.
  { name: "only the model's yes keeps it stored", about: "Tannklinikk i Molde med erfarne tannleger.", page: "Velkommen til Molde.",
    claims: [["tre tannleger", { in_stored_text: true, supported: false, page_quote: null }]] },
  { name: "stored name that is a word on the page", about: "Tannlege Kari Berg i Molde.", page: "Kari Berge er tannlege i Molde. Vi ligger mellom fjell og berg.",
    claims: [["Kari Berg er tannlege", says("Kari Berge er tannlege i Molde.")]] },
  { name: "quote of more than 400 characters", about: "Klinikken i Molde tilbyr narkose.", page: "Vi tilbyr narkose i Molde og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss.",
    claims: [["tilbyr narkose", says("Vi tilbyr narkose i Molde og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss og svarer gjerne på det du lurer på når du ringer oss.")]] },
];

// Neutral prose past FIELD_SPOT_CHECK_MIN_VISIBLE_CHARS; no stored word in it.
const FILLER = "<p>" + "Velkommen innom når det passer deg. Vi svarer på spørsmål så raskt vi kan, og setter pris på besøk. ".repeat(16) + "</p>";
const html = (body: string, nav = ""): string => `<html><body><nav>${nav}</nav><p>${body}</p>${FILLER}</body></html>`;

function response(status: number, body: string, type = "text/html; charset=utf-8"): Response {
  return {
    ok: status < 300, status, statusText: "", url: "",
    headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? type : null) } as unknown as Headers,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    text: async () => body,
    json: async () => JSON.parse(body),
  } as unknown as Response;
}

function callRoute(router: any, headers: Record<string, string>, body: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const req: any = {
      method: "POST", url: "/", originalUrl: "/", query: {}, headers, body, ip: "127.0.0.1",
      get(name: string) { return headers[name.toLowerCase()]; },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    router.handle(req, res, (err?: any) => resolve({ status: 500, body: { error: String(err) } }));
  });
}

export async function runAdminFieldSpotCheckRejectedClaimsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string, detail = ""): void {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) passed++;
    else {
      failed++;
      failures.push(`✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}${detail ? `\n    ${detail}` : ""}`);
    }
    if (opts.log) console.log(ok ? `  ok ${label}` : `  ${failures[failures.length - 1]}`);
  }

  const prevDb = initMod.getDb();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  const prevFetch = (globalThis as any).fetch;
  process.env.ADMIN_KEY = "rejected-claims-test-key";
  process.env.ANTHROPIC_API_KEY = "test-anthropic-key";

  const judgeMod = require("../services/about-spot-check-judge") as typeof import("../services/about-spot-check-judge");
  const pages: Record<string, string> = {};
  const fetched: string[] = [];
  let firstClaims: string[] = [];
  let secondReply: { status: number; text: string } = { status: 500, text: "" };
  let prompts: string[] = [];

  const db = new Database(":memory:");
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    let seq = 0;
    const seed = (site: string, row: { about?: string; phone?: string; address?: string; prov?: object }): string => {
      const id = `rc-${++seq}`;
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, claimed_at)
         VALUES (?, 'Tannklinikken', 't', 't', 'x@example.com', ?, 'producer', ?, NULL)`,
      ).run(id, site, `key-${id}`);
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, website, about, phone, address, verification_status, curated_fields, field_provenance)
         VALUES (?, ?, ?, ?, ?, 'verified', '{}', ?)`,
      ).run(id, site, row.about ?? null, row.phone ?? null, row.address ?? null, JSON.stringify(row.prov ?? {}));
      return id;
    };

    (globalThis as any).fetch = (async (url: string | URL | Request, init?: any) => {
      const u = String(url);
      if (u.includes("api.anthropic.com")) {
        const prompt = String(JSON.parse(String(init?.body)).messages[0].content);
        prompts.push(prompt);
        const second = prompt.includes("<pastander>");
        if (second && secondReply.status !== 200) return response(secondReply.status, "{}", "application/json");
        const text = second
          ? secondReply.text
          : JSON.stringify(
              firstClaims.length > 0
                ? { verdict: "NOT_SUPPORTED", unsupported_claims: firstClaims, best_page: null, reason: "ikke funnet" }
                : { verdict: "SUPPORTED", unsupported_claims: [], best_page: 1, reason: "ok" },
            );
        return response(200, JSON.stringify({ content: [{ type: "text", text }] }), "application/json");
      }
      fetched.push(u);
      return pages[u] ? response(200, pages[u]!) : response(404, "<html><body>Not found</body></html>");
    }) as unknown as typeof fetch;

    delete require.cache[require.resolve("./admin-field-spot-check")];
    const router = (require("./admin-field-spot-check") as any).default;
    const check = async (agent_id: string, field_name: string) => {
      fetched.length = 0;
      prompts = [];
      judgeMod.__clearAboutJudgeCacheForTesting();
      return (await callRoute(router, { "x-admin-key": "rejected-claims-test-key" }, { agent_id, field_name })).body;
    };
    const answersJson = (answers: Answer[]): string =>
      JSON.stringify({ claims: answers.map((a, i) => ({ nr: i + 1, ...a })) });
    const runCase = async (c: Case, second?: { status: number; text: string }) => {
      const site = `https://klinikk-${seq + 1}.example/`;
      pages[site] = html(c.page);
      firstClaims = c.claims.map(([claim]) => claim);
      secondReply = second ?? { status: 200, text: answersJson(c.claims.map(([, a]) => a)) };
      return check(seed(site, { about: c.about }), "about");
    };

    // ── AC1 ────────────────────────────────────────────────────────────────
    for (const c of FALSE_REJECTIONS) {
      const b = await runCase(c);
      assertEq(prompts[0]?.includes('"33 år" støtter "over 30 år"'), true, `ac1 ${c.name}: the first look gets the measurement rules`);
      assertEq(prompts.length, 2, `ac1 ${c.name}: first look + second reading (the deterministic check does not settle it)`);
      assertEq([b.status, b.judge, b.judge_failure, b.second_reading, b.mismatch_kind, b.unsupported_claims],
        [c.expected, "llm", null, "answered", null, []], `ac1 ${c.name}: -> ${c.expected}`, b.reason);
      assertEq(b.cleared_claims.map((x: any) => x.claim), c.claims.map(([claim]) => claim), `ac1 ${c.name}: every rejected claim is accounted for`);
      // Same case, second reading unusable: the first verdict stands.
      const down = await runCase(c, { status: 500, text: "" });
      assertEq([down.status, down.second_reading, down.unsupported_claims.length], ["mismatch", "failed", c.claims.length],
        `ac1 ${c.name}: second reading down -> first verdict kept`);
    }
    {
      const askim = await runCase(FALSE_REJECTIONS[5]!);
      assertEq(/^not decided: the first look rejected claims the stored text does not make/.test(askim.reason), true,
        "undecided-01: claims outside the stored text give 'not decided', never match", askim.reason);
      assertEq(askim.cleared_claims.map((x: any) => x.because), ["not_in_stored_text", "not_in_stored_text"], "undecided-02: and say why");
    }

    // ── AC2 ────────────────────────────────────────────────────────────────
    for (const c of [...NEGATIVES, ...REVIEW_NEGATIVES]) {
      const b = await runCase({ ...c, about: c.about + TAIL });
      assertEq([b.status, b.second_reading], ["mismatch", "answered"], `ac2 ${c.name}: stays mismatch`, b.reason);
    }
    {
      const b = await runCase(NEGATIVES[NEGATIVES.length - 1]!);
      assertEq(b.unsupported_claims, ["Årets Tannklinikk i Paris"], "ac2-partial: only the claim left standing is reported");
    }
    const kipervika = FALSE_REJECTIONS[0]!;
    for (const [label, text] of [
      ["not JSON", "SUPPORTED"],
      ["empty list", '{"claims": []}'],
      ["one claim left out", answersJson(kipervika.claims.slice(0, 3).map(([, a]) => a))],
      ["one claim answered twice",
        JSON.stringify({ claims: [1, 1, 2, 3, 4].map((nr) => ({ nr, ...kipervika.claims[nr - 1]![1] })) })],
      ["supported without a quote", answersJson(kipervika.claims.map(() => ({ in_stored_text: true, supported: true, page_quote: null })))],
      ["quote cut out of a longer word", answersJson(kipervika.claims.map(() => says("annpleieren Mona Lie")))],
    ] as const) {
      const b = await runCase(kipervika, { status: 200, text });
      assertEq(b.status, "mismatch", `ac2-reply ${label}: stays mismatch`, b.reason);
    }
    {
      // The first look named only a true claim and missed the invented year.
      const b = await runCase({
        name: "missed year", about: "Per Berg grunnla klinikken. Den flyttet til Molde i 1961.", page: NEG_PAGE,
        claims: [["Per Berg grunnla klinikken", says("Per Berg grunnla klinikken i 2003.")]],
      });
      assertEq([b.status, b.unsupported_claims], ["mismatch", ["1961"]], "ac2-missed-year: a stored year on none of the pages is never cleared", b.reason);
      const name = await runCase({
        name: "missed name", about: "Per Berg grunnla klinikken. Søsterklinikken ligger i Kristiansund.", page: NEG_PAGE,
        claims: [["Per Berg grunnla klinikken", says("Per Berg grunnla klinikken i 2003.")]],
      });
      assertEq(name.status, "unverifiable", "ac2-missed-name: a stored name on none of the pages -> not decided, never match", name.reason);
      const full = await runCase({
        name: "full list", about: "Per Berg grunnla klinikken i Molde." + TAIL, page: NEG_PAGE,
        claims: Array.from({ length: 10 }, () => ["Per Berg grunnla klinikken", says("Per Berg grunnla klinikken i 2003.")] as [string, Answer]),
      });
      assertEq(full.status, "unverifiable", "ac2-full-list: a full (maybe cut) claim list -> not decided, never match", full.reason);
    }

    // ── AC3 (Sandviken): staff and about pages before side pages ───────────
    {
      const site = "https://sandviken.example/";
      const nav = [
        "cookies", "personvern-info", "jobb-hos-oss", "kurs", "priser", "behandlinger", "nyheter", "galleri", "blogg/a", "blogg/b",
        "parkering", "garanti", "hvemervi", "omoss",
      ].map((p) => `<a href="/${p}">${p}</a>`).join("");
      pages[site] = html("Tannlegene i Sandviken.", nav);
      pages[`${site}hvemervi`] = html("Kari Vik startet klinikken i 1979. Kari Vik er tannlege.");
      for (const p of ["omoss", "priser", "behandlinger", "nyheter", "galleri", "parkering", "garanti", "cookies", "kurs"]) pages[`${site}${p}`] = html("Lite å melde.");
      firstClaims = ["Kari Vik startet klinikken i 1979"];
      secondReply = { status: 200, text: answersJson([says("Kari Vik startet klinikken i 1979.")]) };
      const b = await check(seed(site, { about: "Klinikken i Sandviken ble etablert av Kari Vik i 1979." }), "about");
      const at = (p: string): number => fetched.indexOf(`${site}${p}`);
      assertEq([at("hvemervi") > 0, at("omoss") > 0], [true, true], "ac3-01: /hvemervi and /omoss are fetched", JSON.stringify(fetched));
      assertEq(["cookies", "jobb-hos-oss", "kurs"].filter((p) => at(p) >= 0), [], "ac3-02: cookie, job and course pages do not use the cap", JSON.stringify(fetched));
      assertEq([b.status, b.checked_url], ["match", `${site}hvemervi`], "ac3-03: the founder is found there", b.reason);
      assertEq(prompts.map((p) => [p.includes("<pastander>"), p.includes('"33 år" støtter')]), [[false, true], [false, true], [true, false]],
        "ac3-04: first look, look with the further pages (both with the measurement rules), second reading");
    }

    {
      const second = await runCase(FALSE_REJECTIONS[0]!).then(() => prompts[1]!);
      assertEq(["et dyr", "tagg-sky, partnerlogoer, menypunkter", "en annen hendelse eller et annet år", "slutt eller bare planlagt"].filter((x) => !second.includes(x)), [],
        "second-prompt: carries the first look's rule on facts about something else and on lists");
    }

    // ── spec 4: value_provenance ───────────────────────────────────────────
    {
      const site = "https://proveniens.example/";
      pages[site] = html("Ring oss på 913 45 678.");
      const prov = async (field: string, row: Parameters<typeof seed>[1]) => {
        const b = await check(seed(site, row), field);
        return [b.status, b.value_provenance];
      };
      const rec = (value: string) => [{ value, source_type: "homepage", source_url: site, fetched_at: "2026-11-01T00:00:00Z" }];
      assertEq(await prov("phone", { phone: "+47 913 45 678" }), ["match", "none"], "prov-01: no entry");
      assertEq(await prov("phone", { phone: "+47 913 45 678", prov: { phone: rec("91345678") } }), ["match", "for_value"], "prov-02: same number, other format");
      assertEq(await prov("phone", { phone: "+47 400 11 222", prov: { phone: rec("91345678") } }), ["mismatch", "not_for_value"], "prov-03: an entry for another number");
      assertEq(await prov("address", { address: "Storgata 1, 6413 Molde" }), ["mismatch", "none"], "prov-04: address without an entry is still a mismatch");
      assertEq(await prov("address", { address: "Storgata 1, 6413 Molde", prov: { adresse: { sources: rec("Storgata 1,  6413 MOLDE") } } }), ["mismatch", "for_value"], "prov-05: dental key and shape");
      assertEq(prompts.length, 0, "prov-06: no model call for phone/address");
      firstClaims = [];
      assertEq((await prov("about", { about: "Klinikken i Molde." }))[1], null, "prov-07: null for about");
    }

    // ── the write gate gets no measurement rules and no second reading ─────
    {
      prompts = [];
      firstClaims = ["tre tannleger"];
      const v = await judgeMod.judgeAboutAgainstPages({ about: "Tannklinikk i Askim.", pages: [{ url: "https://x.example/", text: "Askim" }] });
      assertEq([v.ok, v.ok && v.supported, v.ok && v.unsupportedClaims], [true, false, ["tre tannleger"]],
        "write-01: judgeAboutAgainstPages itself drops no claim — a rejection stays a rejection");
      assertEq([prompts.length, prompts[0]!.includes("33 år"), prompts[0]!.includes("Før bare opp påstander")], [1, false, false],
        "write-02: one call, without the spot-check's extra rules");
      assertEq(prompts[0]!.includes("for lokale matprodusenter"), false, "write-03: the prompt no longer assumes a food producer");
      await judgeMod.judgeAboutAgainstPages({ about: "Tannklinikk i Askim.", pages: [{ url: "https://x.example/", text: "Askim" }], measurement: true });
      assertEq(prompts[1]!.includes('"33 år" støtter "over 30 år"'), true, "write-04: the spot-check's prompt has them");
    }

    // ── the RFB stock count: same first look, no second reading ───────────
    {
      const stockDb = new Database(":memory:");
      initMod.__setDbForTesting(stockDb as any);
      initMod.__initSchemaForTesting(stockDb as any);
      const c = FALSE_REJECTIONS[3]!;
      const site = "https://stock.example/";
      pages[site] = html(c.page);
      stockDb.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, claimed_at)
         VALUES ('stock-1', 'Klinikken', 't', 't', 'x@example.com', ?, 'producer', 'key-stock-1', NULL)`,
      ).run(site);
      stockDb.prepare(
        `INSERT INTO agent_knowledge (agent_id, website, about, verification_status, curated_fields, field_provenance)
         VALUES ('stock-1', ?, ?, 'verified', '{}', '{}')`,
      ).run(site, c.about);
      firstClaims = c.claims.map(([claim]) => claim);
      secondReply = { status: 200, text: answersJson(c.claims.map(([, a]) => a)) };
      prompts = [];
      judgeMod.__clearAboutJudgeCacheForTesting();
      const stock = require("../services/rfb-stock-field-check") as typeof import("../services/rfb-stock-field-check");
      const report = await stock.runStockFieldCheckBatch({ dryRun: false, db: stockDb });
      assertEq([report.judge_calls, prompts.length, report.stored.mismatch], [1, 1, 1], "stock-01: one judge call, its verdict stored as before");
      assertEq([prompts[0]!.includes('"33 år" støtter'), prompts[0]!.includes("<pastander>")], [true, false],
        "stock-02: with the measurement rules, without a second reading");
      initMod.__setDbForTesting(db as any);
    }

    // ── pure helpers ───────────────────────────────────────────────────────
    const rc = require("../services/about-claim-recheck") as typeof import("../services/about-claim-recheck");
    // Words the page may say more specifically, never less.
    const supported: [string, string, boolean][] = [
      ["bleking", "Vi utfører tannbleking.", true],
      ["selger poteter og ved", "Hos oss selger vi ved og poteter.", true],
      ["selger is", "Vi selger is, kaffe og vafler.", true],
      ["over 30 års erfaring", "Hun har jobbet her i 33 år.", true],
      ["grunnlagt i 1979 av Kari Vik", "Det var Kari Vik som startet klinikken i 1979.", true],
      ["driver gården", "Kari Vik driver gården.", true],
      ["har jobbet her siden 2004", "Kari har jobbet her siden 2004.", true],
      ["Per Berg er tannlege", "Per Berg var tannlege og er nå pensjonist.", false],
      ["narkose", "Vi hadde narkose, men har nå lystgass.", false],
      ["leverer til Meny", "Vi leverte til Meny i mange år.", false],
      ["narkose", "Narkose fra 2099.", false],
      ["åpent lørdag", "Åpent alle dager unntatt lørdag.", false],
      ["narkose", "Vi bruker lystgass i stedet for narkose.", false],
      ["økologisk gårdsbutikk", "#økologisk #gårdsbutikk", false],
      ["tannlege Han Li", "Tannlege Per Li.", false],
      // A function word that ends the claim is read as a noun we do not know.
      ["selger kaffe og sine", "Vi selger kaffe.", false],
      ["kjevekirurg", "Vi har kirurg.", false],
      ["lege", "Vi har tannlege.", false],
      ["økologisk", "Vi dyrker uøkologisk.", false],
    ];
    for (const [claim, sentence, expected] of supported) {
      const got = rc.makeClaimChecker(claim, [sentence])(claim, { inStoredText: true, supported: true, quote: sentence });
      assertEq(got !== null, expected, `words: "${claim}" by "${sentence}" -> ${expected}`);
    }
    const traces: [string, string, boolean][] = [
      ["tre tannleger", "Erfarne tannleger i Askim siden 1998.", true],
      ["tre tannleger", "Fire tannleger i Askim.", false],
      ["3 tannleger", "Klinikken har tre tannleger.", false],
      ["to tannleger", "Drives av tannlegeparet Moe.", false],
      ["30 års erfaring", "Har drevet siden 1995.", false],
      ["åpent 24 timer", "Akutt hjelp hele døgnet.", false],
      ["grunnlagt av Kari Vik", "Kari startet klinikken.", false],
      ["kjevekirurgi", "Vi har egen kirurg.", false],
      ["selger egg", "Egg rett fra høna.", false],
      ["servering av øl", "Ølet er vårt eget.", false],
      ["servering av øl", "Vi baker brød.", true],
      ["airflow", "Vi behandler tannkjøttet.", true],
    ];
    for (const [claim, stored, expected] of traces) {
      assertEq(rc.claimHasNoTraceInStoredText(claim, stored), expected, `trace: "${claim}" vs "${stored}" -> ${expected}`);
    }
    {
      // N4: the head count reads the pages once per noun, not once per sentence.
      const big = `Tannlege Per Berg. Tannlege Ola Hansen. ${"Vi har tid til deg og gleder oss til besøk. ".repeat(50_000)}`;
      const clear = rc.makeClaimChecker("To tannleger.", [big]);
      const started = Date.now();
      const cleared = clear("to tannleger", { inStoredText: true, supported: true, quote: "Tannlege Per Berg. Tannlege Ola Hansen." });
      assertEq([cleared?.because, Date.now() - started < 5_000], ["quoted_on_page", true], "big page: head count on 2.2 MB", `${Date.now() - started} ms`);
      // Twelve huge pages: the text read per page is capped.
      const began = Date.now();
      rc.makeClaimChecker("To tannleger.", Array.from({ length: 12 }, () => big))("to tannleger", { inStoredText: true, supported: true, quote: "finnes ikke" });
      assertEq(Date.now() - began < 5_000, true, "big pages: 12 x 2.2 MB", `${Date.now() - began} ms`);
      if (opts.log) console.log(`  (12 pages: ${Date.now() - began} ms)`);
      if (opts.log) console.log(`  (2.2 MB page: ${Date.now() - started} ms)`);
      const html2 = "<h2>Per Berg</h2><p>Mj&oslash;lk<br>og ost</p>";
      assertEq(judgeMod.judgePageTextFromHtml(html2), "Per Berg Mjølk og ost", "block marks: the model's text has none");
      assertEq(judgeMod.judgePageTextFromHtml(html2, "|").split("|").map((x) => x.trim()).filter(Boolean), ["Per Berg", "Mjølk", "og ost"],
        "block marks: heading, paragraph and line break are separate");
    }
    const ss = require("../services/field-spot-check-site-search") as typeof import("../services/field-spot-check-site-search");
    const tier = (path: string, text = "") => ss.aboutSearchTier({ url: `https://k.no${path}`, text });
    for (const p of ["/hvemervi", "/omoss", "/om-oss-2", "/ansatte", "/team", "/folkene", "/våre-ansatte/", "/om-oss.html"]) assertEq(tier(p), 0, `tier: ${p} first`);
    for (const p of ["/cookies", "/personvern", "/jobb", "/kurs/bleking", "/ledige-stillinger", "/om-oss/personvern"]) assertEq(tier(p), 2, `tier: ${p} last`);
    for (const p of ["/behandlinger", "/ansatte/kari-vik", "/kontakt", "/ekskursjon"]) assertEq(tier(p), 1, `tier: ${p} in between`);
    assertEq(tier("/side-3", "Hvem er vi?"), 0, "tier: anchor text counts");
    const L = (path: string) => ({ url: `https://k.no${path}`, text: "" });
    assertEq(ss.rankLinksByClaims([L("/personvern"), L("/kurs"), L("/priser"), L("/hvemervi")], ["holder kurs i ysting"]).map((l) => new URL(l.url).pathname),
      ["/hvemervi", "/kurs", "/priser", "/personvern"], "tier: a course page is not a side page when a claim is about courses");
    assertEq(ss.contactSearchTier(L("/jobb")), 0, "tier: the phone search still reads job pages first");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
    if (opts.log) console.log(failures[failures.length - 1]);
  } finally {
    (globalThis as any).fetch = prevFetch;
    initMod.__setDbForTesting(prevDb as any);
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevApiKey;
    judgeMod.__clearAboutJudgeCacheForTesting();
    delete require.cache[require.resolve("./admin-field-spot-check")];
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminFieldSpotCheckRejectedClaimsTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    // Explicit: a module the stock count loads keeps a timer running.
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
