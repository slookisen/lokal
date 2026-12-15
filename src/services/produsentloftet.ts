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
export type LoftetVariant = "A" | "B";

/**
 * T1 has two variants and Daniel chooses: A is his own sentence, B is the
 * recommended one (it only promises what the platform controls).
 * PRODUSENTLOFTET_VARIANT=A shows A; anything else shows B. The variable
 * exists so both can be read in the test environment before he decides; the
 * variant he does not choose is deleted afterwards.
 */
export function produsentloftetVariant(env: NodeJS.ProcessEnv = process.env): LoftetVariant {
  return (env.PRODUSENTLOFTET_VARIANT || "").trim().toUpperCase() === "A" ? "A" : "B";
}

/** T1 — the promise, short form. The ONE key every surface uses. */
export const LOFTET_T1: Record<LoftetVariant, Record<LoftetLang, string>> = {
  A: {
    no: "Å bli funnet hos oss koster ingenting. AI finner de beste treffene, ikke dem som betaler mest.",
    en: "Being found with us costs nothing. AI finds the best matches, not those who pay the most.",
  },
  B: {
    no: "Å bli funnet hos oss koster ingenting, og ingen kan betale for å komme foran. Du kommer med i svaret når du passer til det kunden spør om.",
    en: "Being found with us costs nothing, and nobody can pay to get ahead. You are part of the answer when you match what the customer asks for.",
  },
};

/** The promise in the chosen variant. */
export function loftetText(lang: LoftetLang, env: NodeJS.ProcessEnv = process.env): string {
  return LOFTET_T1[produsentloftetVariant(env)][lang];
}

// ─── T2: the greeting «Hvorfor er dette gratis?» ────────────────────────────

export interface LoftetGreeting {
  heading: string;
  paragraphs: [string, string];
  /** «Daniel, Rett fra Bonden» unless PRODUSENTLOFTET_SIGNATUR says otherwise. */
  signature: string;
}

const BRAND_NAME: Record<LoftetBrand, string> = { rfb: "Rett fra Bonden", opplevagent: "Opplevagent" };

/**
 * The signature is Daniel's choice (first name, full name or the company
 * only; A2A dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn
 * is the rule it meets). PRODUSENTLOFTET_SIGNATUR unset = the draft's
 * «Daniel, <brand>»; "selskap" = the brand alone; any other text = that name
 * before the brand. At most 60 characters; the caller escapes it.
 */
export function loftetSignature(brand: LoftetBrand, env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.PRODUSENTLOFTET_SIGNATUR || "").trim().slice(0, 60);
  if (raw.toLowerCase() === "selskap") return BRAND_NAME[brand];
  return `${raw || "Daniel"}, ${BRAND_NAME[brand]}`;
}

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
        "I built Rett fra Bonden because I want most people to find local food as easily as they find the chains. I do not charge you for being listed here, and being found should not cost you anything extra.",
        "More and more people ask an AI assistant before they shop. Then your farm should be able to be part of the answer because you match the question, not because someone has paid for the place.",
      ],
    },
  },
  opplevagent: {
    no: {
      heading: "Hvorfor er dette gratis?",
      paragraphs: [
        "Jeg har bygget Opplevagent fordi jeg vil at folk flest skal finne lokale opplevelser og besøk hos produsenter like lett som de finner kjedene. Jeg tar ikke betalt for at du står her, og det skal ikke koste deg noe ekstra å bli funnet.",
        "Stadig flere spør en AI-assistent før de handler. Da skal stedet ditt kunne være med i svaret fordi du passer til spørsmålet, ikke fordi noen har betalt for plassen.",
      ],
    },
    // Opplevagent's provider pages are Norwegian only; the English text is here for the day they are not.
    en: {
      heading: "Why is this free?",
      paragraphs: [
        "I built Opplevagent because I want most people to find local experiences and visits to producers as easily as they find the chains. I do not charge you for being listed here, and being found should not cost you anything extra.",
        "More and more people ask an AI assistant before they shop. Then your place should be able to be part of the answer because you match the question, not because someone has paid for the place.",
      ],
    },
  },
};

export function loftetGreeting(brand: LoftetBrand, lang: LoftetLang, env: NodeJS.ProcessEnv = process.env): LoftetGreeting {
  return { ...HILSEN[brand][lang], signature: loftetSignature(brand, env) };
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
export function loftetGreetingHtml(brand: LoftetBrand, lang: LoftetLang, env: NodeJS.ProcessEnv = process.env, headingId = "pl-hilsen-h"): string {
  const g = loftetGreeting(brand, lang, env);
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

/** T3 (Rett fra Bonden) and T4 (Opplevagent): the same two variants on both platforms. `name` is plain text; the caller escapes the result. */
export function claimBannerText(lang: LoftetLang, name: string): ClaimBannerText {
  if (lang === "en") {
    return {
      plain: `Customers and AI assistants find ${name} here.`,
      countTemplate: `AI assistants have fetched ${name} {n} {ganger} {periode}.`,
      body: "Take over the profile for free, and decide for yourself what they learn.",
      button: "Take over the profile",
      times: { one: "time", many: "times" },
    };
  }
  return {
    plain: `Kunder og AI-assistenter finner ${name} her.`,
    countTemplate: `AI-assistenter har hentet ${name} {n} {ganger} {periode}.`,
    body: "Ta over profilen gratis, og bestem selv hva de får vite.",
    button: "Ta over profilen",
    times: { one: "gang", many: "ganger" },
  };
}

/**
 * The tile's period label as it reads at the end of the banner's sentence.
 * Norwegian labels fit as they are («siden 26. okt. 2026», «siste 12
 * måneder»); English «last 12 months» needs «in the» before it.
 */
export function claimBannerPeriod(lang: LoftetLang, label: string): string {
  return lang === "en" && label.startsWith("last") ? `in the ${label}` : label;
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
        { title: "Synlig.", text: "Du står trolig oppført allerede. Du trenger ikke gjøre noe." },
        { title: "Riktig.", text: "Ta over profilen på to minutter. Da bestemmer du hva som står der: varer, åpningstider og kontaktinfo." },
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
        { title: "Visible.", text: "You are probably listed already. You do not need to do anything." },
        { title: "Correct.", text: "Take over the profile in two minutes. Then you decide what it says: products, opening hours and contact details." },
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
        { title: "Synlig.", text: "Du står trolig oppført allerede. Du trenger ikke gjøre noe." },
        { title: "Riktig.", text: "Ta over profilen på to minutter. Da bestemmer du hva som står der: produkter, åpningstider og praktisk informasjon." },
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
        { title: "Visible.", text: "You are probably listed already. You do not need to do anything." },
        { title: "Correct.", text: "Take over the profile in two minutes. Then you decide what it says: products, opening hours and practical information." },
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
  const p = period.charAt(0).toLocaleUpperCase("nb-NO") + period.slice(1);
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
export function rfbPriceAnswer(lang: LoftetLang, env: NodeJS.ProcessEnv = process.env): string {
  return lang === "en"
    ? `${loftetText("en", env)} Orders are free today. If we want to introduce or change a fee for orders, we will notify you at least 30 days in advance, and it only applies if you accept it.`
    : `${loftetText("no", env)} Bestillinger er gratis i dag. Hvis vi vil innføre eller endre en avgift for bestillinger, varsler vi deg minst 30 dager før, og den gjelder bare hvis du godtar den.`;
}
