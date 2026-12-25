// ─── produsentloftet.ts — «Produsentløftet»: the promise and its texts ──────
// A2A dev-request 2026-12-15-produsentloftet-p1-loftet-og-tekstene (P1-1).
//
// One place for the promise to producers («gratis, og ingen kan betale for
// plass») and for the texts that carry it: the profile banner (T3/T4), the
// top of «For produsenter» / «For tilbydere» (T6) and the greeting «Hvorfor
// er dette gratis?» (T2). The wording comes from A2A
// marketing-drafts/2026-12-15-produsentloftet-tekstutkast.md. Nothing here is
// shown unless PRODUSENTLOFTET_ENABLED is on, and the texts are NOT approved
// until Daniel has approved them word for word: never edit the wording
// without a new approval.
//
// Rules the texts follow (the draft's «Regler for alle tekstene»):
//   - Never a promise of placement, sales or «øverst». Only what the platform
//     controls: listing is free, nobody can pay for a place.
//   - «Gratis» covers being listed, being found and taking over the profile.
//     Orders and visits keep today's reservation (30 days' notice).
//   - No «MCP», «A2A», «protokoll» or «agent-kort» in text producers read.
//   - Numbers are read live by the caller; none is written in here.
//   - «Hentet» for the «Med i AI-søk» count, never «anbefalt» or «vist».
//
// Dependency-free (no database, no route module), so every surface can import
// it.

/** PRODUSENTLOFTET_ENABLED: "1" or "true" (any case, trimmed) = on. Default off: every page is as before. */
export function isProdusentloftetEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.PRODUSENTLOFTET_ENABLED || "").trim().toLowerCase();
  return v === "true" || v === "1";
}

/** The public page «Slik rangerer vi» (routes/slik-rangerer-vi.ts), on both sites. */
export const SLIK_RANGERER_VI_PATH = "/slik-rangerer-vi";

export type LoftetLang = "no" | "en";
export type LoftetBrand = "rfb" | "opplevagent";
/**
 * T1 — the promise, short form. The ONE key every surface uses.
 * Daniel chose this wording (the draft's variant B) on 2026-12-15, and the
 * other variant is deleted. The Norwegian sentence is approved word for word
 * (A2A daniel-responses/2026-12-15-live-produsentloftet-t1-variant-b-valgt.md;
 * produsentloftet.test.ts holds its sha256). The English one is a translation
 * he reads in the test environment before the flag is turned on.
 */
export const LOFTET_T1: Record<LoftetLang, string> = {
  no: "Å bli funnet hos oss koster ingenting, og ingen kan betale for å komme foran. Du kommer med i svaret når du passer til det kunden spør om.",
  en: "Being found with us costs nothing, and nobody can pay to get ahead. You are part of the answer when you match what the customer asks for.",
};

/** The promise. */
export function loftetText(lang: LoftetLang): string {
  return LOFTET_T1[lang];
}

/**
 * Opplevagent's answer to «Hva koster det?» on «For tilbydere» while the
 * promise is on, word for word as Daniel approved it on 2026-12-18 (post 16;
 * A2A marketing-drafts/2026-12-18-produsentloftet-godkjente-tekster.json,
 * P1-39). The promise says «gjesten» there, as the rest of that page does,
 * and the price line says what costs nothing («Besøk»), since it follows a
 * sentence that already says being found is free. The rest of the price line
 * is «Prisbudskapet» (owner-features/price-message.ts), and a test holds the
 * two together.
 */
export const OPPLEVAGENT_PRICE_ANSWER_WITH_LOFTET = {
  loftet: "Å bli funnet hos oss koster ingenting, og ingen kan betale for å komme foran. Du kommer med i svaret når du passer til det gjesten spør om.",
  price: "Besøk koster ingenting i dag. Innfører vi provisjon på besøk, får du beskjed minst 30 dager før, og du kan slå av besøk når som helst.",
} as const;

// ─── «Sist oppdatert» on pages that go public with a flag ──────────────────

const MONTHS_NO = ["januar", "februar", "mars", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "desember"];
const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The environment values that carry the day a page went public: an ISO date (2026-12-20), set together with the page's flag. */
export const SLIK_RANGERER_VI_OPPDATERT_ENV = "SLIK_RANGERER_VI_OPPDATERT";
export const PRODUSENTGUIDER_OPPDATERT_ENV = "PRODUSENTGUIDER_OPPDATERT";

/**
 * The date under «Sist oppdatert» on a page that first goes public when its
 * flag is turned on. Daniel decided on 2026-12-18 (post 11 and 17 of the
 * approval list) that «Slik rangerer vi» says the day the flag was turned
 * on, and the guides follow the same rule. That day is not known when the
 * code is written, so it is read from an environment value set together
 * with the flag. `textDate` is the day the text was last changed (ISO): it
 * stands when the value is missing, is no real date, or is earlier than the
 * text itself (a typing error must not date the page before it was
 * written). The page never fails on the value.
 */
export function publishedDateText(envName: string, textDate: string, env: NodeJS.ProcessEnv = process.env): { no: string; en: string } {
  const read = (value: string | undefined): [number, number, number] | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? "").trim());
    if (!m) return null;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const t = new Date(Date.UTC(y, mo - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? [y, mo, d] : null;
  };
  const text = read(textDate);
  if (!text) throw new Error(`publishedDateText: «${textDate}» is no ISO date`);
  const given = read(env[envName]);
  const iso = (p: [number, number, number]): number => p[0] * 10000 + p[1] * 100 + p[2];
  const [y, mo, d] = given && iso(given) >= iso(text) ? given : text;
  return { no: `${d}. ${MONTHS_NO[mo - 1]} ${y}`, en: `${d} ${MONTHS_EN[mo - 1]} ${y}` };
}

// ─── T2: the greeting «Hvorfor er dette gratis?» ────────────────────────────

export interface LoftetGreeting {
  heading: string;
  paragraphs: [string, string];
  /** «Daniel, Rett fra Bonden» / «Daniel, Opplevagent». */
  signature: string;
}

const BRAND_NAME: Record<LoftetBrand, string> = { rfb: "Rett fra Bonden", opplevagent: "Opplevagent" };

/**
 * The signature. Daniel approved «Daniel, Rett fra Bonden» and «Daniel,
 * Opplevagent» with the two greetings on 2026-12-15 (A2A daniel-responses/
 * 2026-12-15-live-produsentloftet-t2-hilsenen-godkjent.md and
 * …-t2-opplevagent-hilsenen-godkjent.md).
 */
export function loftetSignature(brand: LoftetBrand): string {
  return `Daniel, ${BRAND_NAME[brand]}`;
}

// The two Norwegian greetings are approved word for word, with their
// signatures (produsentloftet.test.ts holds the sha256 of each). The English
// texts are translations and are not approved.
const HILSEN: Record<LoftetBrand, Record<LoftetLang, { heading: string; paragraphs: [string, string] }>> = {
  rfb: {
    no: {
      heading: "Hvorfor er dette gratis?",
      paragraphs: [
        "Jeg har bygget Rett fra Bonden fordi jeg vil at folk flest skal finne lokal mat like lett som de finner kjedene. Jeg tar ikke betalt for at du står her, og det skal ikke koste deg noe ekstra å bli funnet.",
        "Stadig flere spør en AI-assistent før de handler. Da skal gården din kunne være med i svaret fordi du passer til spørsmålet, ikke fordi noen har betalt for plassen.",
      ],
    },
    en: {
      heading: "Why is this free?",
      paragraphs: [
        "I built Rett fra Bonden because I want everyone to find local food as easily as they find the supermarket chains. I do not charge you for being listed here, and being found should not cost you anything extra.",
        "More and more people ask an AI assistant before they shop. When they do, your farm should be able to be part of the answer because you match the question, not because someone has paid for the spot.",
      ],
    },
  },
  opplevagent: {
    no: {
      heading: "Hvorfor er dette gratis?",
      paragraphs: [
        "Jeg har bygget Opplevagent fordi jeg vil at folk flest skal finne lokale opplevelser og besøk hos produsenter like lett som de finner de store aktørene. Jeg tar ikke betalt for at du står her, og det skal ikke koste deg noe ekstra å bli funnet.",
        "Stadig flere spør en AI-assistent før de bestemmer seg for hva de skal finne på. Da skal stedet ditt kunne være med i svaret fordi du passer til spørsmålet, ikke fordi noen har betalt for plassen.",
      ],
    },
    // Opplevagent's provider pages are Norwegian only; the English text is here for the day they are not.
    en: {
      heading: "Why is this free?",
      paragraphs: [
        "I built Opplevagent because I want most people to find local experiences and visits to producers as easily as they find the big operators. I do not charge you for being listed here, and being found should not cost you anything extra.",
        "More and more people ask an AI assistant before they decide what to do. Then your place should be able to be part of the answer because you match the question, not because someone has paid for the place.",
      ],
    },
  },
};

export function loftetGreeting(brand: LoftetBrand, lang: LoftetLang): LoftetGreeting {
  return { ...HILSEN[brand][lang], signature: loftetSignature(brand) };
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * The greeting as one block, the same markup on «Om oss», «For produsenter»
 * and «For tilbydere»: `<section class="pl-hilsen" data-loftet="hilsen">` with
 * an `<h2>`, the two paragraphs and the signature. Every text is escaped.
 * `headingId` makes the heading the section's label.
 */
export function loftetGreetingHtml(brand: LoftetBrand, lang: LoftetLang, headingId = "pl-hilsen-h"): string {
  const g = loftetGreeting(brand, lang);
  return `<section class="pl-hilsen" data-loftet="hilsen" aria-labelledby="${escHtml(headingId)}">
      <h2 id="${escHtml(headingId)}">${escHtml(g.heading)}</h2>
      <p>${escHtml(g.paragraphs[0])}</p>
      <p>${escHtml(g.paragraphs[1])}</p>
      <p class="pl-hilsen-sign">${escHtml(g.signature)}</p>
    </section>`;
}

/** The greeting's CSS. Only plain properties, so it fits both sites' palettes; the caller adds it to the page's own CSS. */
export const LOFTET_GREETING_CSS = `
  .pl-hilsen { margin: 40px auto 0; padding: 24px; max-width: 720px; border: 1px solid rgba(0,0,0,0.12); border-radius: 12px; background: rgba(255,255,255,0.6); text-align: left; }
  .pl-hilsen h2 { font-size: 1.25rem; font-weight: 800; margin: 0 0 12px; }
  .pl-hilsen p { margin: 0 0 12px; line-height: 1.7; }
  .pl-hilsen .pl-hilsen-sign { margin: 0; font-weight: 700; }
`;

// ─── T3 / T4: the banner on a profile nobody has taken over ─────────────────

export interface ClaimBannerText {
  /** Headline without a number: «Kunder og AI-assistenter finner {navn} her.» */
  plain: string;
  /**
   * Headline with the profile's own number. `{n}` = the count, `{ganger}` =
   * «gang»/«ganger» (1 is singular), `{periode}` = the period the profile's
   * own «Med i AI-søk» tile shows («siden 26. okt. 2026»). The name is
   * already filled in.
   */
  countTemplate: string;
  /** The line under the headline (the same in both variants). */
  body: string;
  /** The button. */
  button: string;
  /** Singular and plural of «ganger», for `{ganger}`. */
  times: { one: string; many: string };
}

/**
 * A name as it goes into the number template. A name that itself spells one
 * of the template's placeholders («Gård {n}») would be filled in as if it
 * were one, so a word joiner (U+2060, no width, never shown) is put after its
 * `{`. Every other name is returned as it is.
 */
function nameInTemplate(name: string): string {
  return name.replace(/\{(?=(?:n|ganger|periode)\})/g, "{\u2060");
}

/** T3 (Rett fra Bonden) and T4 (Opplevagent): the same two variants on both platforms. `name` is plain text; the caller escapes the result. */
export function claimBannerText(lang: LoftetLang, name: string): ClaimBannerText {
  const inTemplate = nameInTemplate(name);
  if (lang === "en") {
    return {
      plain: `Customers and AI assistants find ${name} here.`,
      countTemplate: `AI assistants have fetched ${inTemplate} {n} {ganger} {periode}.`,
      body: "Take over the profile for free, and decide for yourself what they learn.",
      button: "Take over the profile",
      times: { one: "time", many: "times" },
    };
  }
  return {
    plain: `Kunder og AI-assistenter finner ${name} her.`,
    countTemplate: `AI-assistenter har hentet ${inTemplate} {n} {ganger} {periode}.`,
    body: "Ta over profilen gratis, og bestem selv hva de får vite.",
    button: "Ta over profilen",
    times: { one: "gang", many: "ganger" },
  };
}

/** What the link to the take-over flow on an Opplevagent producer's profile reads while the promise is off. */
export const OPPLEVAGENT_TAKE_OVER_BUTTON_BEFORE = "Er dette din bedrift?";

/**
 * The name of the button on an Opplevagent producer's profile, for Norwegian
 * texts that tell an owner which button to choose («For tilbydere», the
 * guide): the banner's button while the promise is on, the old link text
 * otherwise (seventh review of lokal#1826).
 */
export function opplevagentTakeOverButtonName(env: NodeJS.ProcessEnv = process.env): string {
  return isProdusentloftetEnabled(env) ? claimBannerText("no", "").button : OPPLEVAGENT_TAKE_OVER_BUTTON_BEFORE;
}

/**
 * The tile's period label as it reads inside a sentence. «siden 26. okt.
 * 2026» / «since 26 Oct 2026» fit as they are. The rolling window does not:
 * the tile's «siste 12 måneder» becomes «de siste 12 månedene», and «last 12
 * months» becomes «in the last 12 months». rfbClaimBannerCountJs() in
 * routes/seo.ts does the same in the browser.
 */
export function claimBannerPeriod(lang: LoftetLang, label: string): string {
  if (lang === "en") return label.startsWith("last") ? `in the ${label}` : label;
  return label.replace(/^siste (\d+) måneder$/, "de siste $1 månedene");
}

/** Fills a banner headline template. `countText` is the formatted number, `period` the tile's own period label (through claimBannerPeriod). */
export function fillClaimBannerCount(text: ClaimBannerText, count: number, countText: string, period: string): string {
  return text.countTemplate
    .replace("{n}", () => countText)
    .replace("{ganger}", () => (count === 1 ? text.times.one : text.times.many))
    .replace("{periode}", () => period);
}

/**
 * The `ref` value the banner's button carries. On Rett fra Bonden /selger
 * stores it as the claim's `source` (agent_claims.source), so claims started
 * from the banner can be counted per week; the click itself is counted by
 * services/claim-banner-clicks.ts.
 */
export const CLAIM_BANNER_REF = "profilbanner";

// ─── T6: the top of «For produsenter» / «For tilbydere» ─────────────────────

export interface LoftetTopText {
  lead: string;
  body: string;
  steps: [{ title: string; text: string }, { title: string; text: string }, { title: string; text: string }];
  price: string;
  checkButton: string;
  loginButton: string;
  /** `{dato}` = the period label of the site's «Med i AI-søk» count, `{n}` the count, `{ganger}` singular/plural. */
  statsTemplate: string;
  times: { one: string; many: string };
}

const TOPP: Record<LoftetBrand, Record<LoftetLang, LoftetTopText>> = {
  rfb: {
    no: {
      lead: "Når kunden spør en AI-assistent om lokal mat, skal gården din kunne være med i svaret.",
      body: "Rett fra Bonden gjør deg synlig for ChatGPT, Claude og andre assistenter, og for folk som søker selv. Det koster ingenting, og ingen kan betale for å komme foran deg.",
      steps: [
        { title: "Synlig.", text: "Mange står oppført allerede, uten å ha gjort noe selv." },
        { title: "Riktig.", text: "Ta over profilen på et par minutter. Da bestemmer du hva som står der: varer, åpningstider og kontaktinfo." },
        { title: "Solgt.", text: "Vil du, kan kunder bestille for henting eller bli sendt til nettbutikken din. Du slår det av og på selv." },
      ],
      price: "Pris: 0 kr. Ingen binding.",
      checkButton: "Sjekk om du står oppført",
      loginButton: "Logg inn",
      statsTemplate: "{periode} har AI-assistenter hentet produsentene våre {n} {ganger}.",
      times: { one: "gang", many: "ganger" },
    },
    en: {
      lead: "When a customer asks an AI assistant about local food, your farm should be able to be part of the answer.",
      body: "Rett fra Bonden makes you visible to ChatGPT, Claude and other assistants, and to people who search themselves. It costs nothing, and nobody can pay to get ahead of you.",
      steps: [
        { title: "Visible.", text: "Many are listed already, without having done anything themselves." },
        { title: "Correct.", text: "Take over the profile in a couple of minutes. Then you decide what it says: products, opening hours and contact details." },
        { title: "Sold.", text: "If you want, customers can order for pickup or be sent to your online shop. You switch it on and off yourself." },
      ],
      price: "Price: NOK 0. No lock-in.",
      checkButton: "Check whether you are listed",
      loginButton: "Log in",
      statsTemplate: "{periode}, AI assistants have fetched our producers {n} {ganger}.",
      times: { one: "time", many: "times" },
    },
  },
  opplevagent: {
    no: {
      lead: "Når gjesten spør en AI-assistent hva de kan finne på, skal stedet ditt kunne være med i svaret.",
      body: "Opplevagent gjør deg synlig for ChatGPT, Claude og andre assistenter, og for folk som søker selv. Det koster ingenting, og ingen kan betale for å komme foran deg.",
      steps: [
        { title: "Synlig.", text: "Mange bryggerier, siderier og gårdsutsalg står oppført allerede, uten å ha gjort noe selv." },
        { title: "Riktig.", text: "Ta over profilen på et par minutter. Da bestemmer du hva som står der: produkter, åpningstider og praktisk informasjon." },
        { title: "Besøk.", text: "Vil du, kan gjester sende en forespørsel om besøk. Du bekrefter selv." },
      ],
      price: "Pris: 0 kr. Ingen binding.",
      checkButton: "Sjekk om du står oppført",
      loginButton: "Logg inn",
      statsTemplate: "{periode} har AI-assistenter hentet tilbyderne våre {n} {ganger}.",
      times: { one: "gang", many: "ganger" },
    },
    en: {
      lead: "When a guest asks an AI assistant what to do, your place should be able to be part of the answer.",
      body: "Opplevagent makes you visible to ChatGPT, Claude and other assistants, and to people who search themselves. It costs nothing, and nobody can pay to get ahead of you.",
      steps: [
        { title: "Visible.", text: "Many breweries, cideries and farm shops are listed already, without having done anything themselves." },
        { title: "Correct.", text: "Take over the profile in a couple of minutes. Then you decide what it says: products, opening hours and practical information." },
        { title: "Visits.", text: "If you want, guests can send a request to visit. You confirm it yourself." },
      ],
      price: "Price: NOK 0. No lock-in.",
      checkButton: "Check whether you are listed",
      loginButton: "Log in",
      statsTemplate: "{periode}, AI assistants have fetched our providers {n} {ganger}.",
      times: { one: "time", many: "times" },
    },
  },
};

export function loftetTopText(brand: LoftetBrand, lang: LoftetLang): LoftetTopText {
  return TOPP[brand][lang];
}

/**
 * The line under the buttons: «Siden 26. okt. 2026 har AI-assistenter hentet
 * produsentene våre 30 637 ganger.» `period` is the label the front page shows
 * for the same count («siden 26. okt. 2026» / «siste 12 måneder»); it opens
 * the sentence, so its first letter is capitalised.
 */
export function fillLoftetStats(text: LoftetTopText, count: number, countText: string, period: string): string {
  const inSentence = period.replace(/^siste (\d+) måneder$/, "de siste $1 månedene").replace(/^last (\d+) months$/, "in the last $1 months");
  const p = inSentence.charAt(0).toLocaleUpperCase("nb-NO") + inSentence.slice(1);
  return text.statsTemplate
    .replace("{periode}", p)
    .replace("{n}", countText)
    .replace("{ganger}", count === 1 ? text.times.one : text.times.many);
}

// ─── P1-1: the price answer, with the promise in place of «Det koster ingenting i dag» ──

/**
 * «Hva koster det?» on «For produsenter». The promise (T1) covers the profile
 * and being found; orders keep today's reservation word for word («Hvis vi vil
 * innføre eller endre en avgift, varsler vi deg minst 30 dager før, og den
 * gjelder bare hvis du godtar den.»).
 */
export function rfbPriceAnswer(lang: LoftetLang): string {
  return lang === "en"
    ? `${loftetText("en")} Orders are free today. If we want to introduce or change a fee for orders, we will notify you at least 30 days in advance, and it only applies if you accept it.`
    : `${loftetText("no")} Bestillinger er gratis i dag. Hvis vi vil innføre eller endre en avgift for bestillinger, varsler vi deg minst 30 dager før, og den gjelder bare hvis du godtar den.`;
}
