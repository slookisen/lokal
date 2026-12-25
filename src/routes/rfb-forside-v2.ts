// ─── Rett fra Bonden: the front page in five parts («Produsentløftet» P2) ───
// A2A dev-request 2026-12-15-produsentloftet-p2-forsidene-ryddes.
//
// Behind RFB_FORSIDE_V2_ENABLED (off = the front page, the menu, the footer,
// the search page and the cards are exactly as before). With the flag on the
// front page has five parts, in this order:
//   1. search, the category buttons and ONE line of numbers
//   2. one real question with its answer, and a link to all conversations
//   3. six producers verified by their owner, a new six every day
//   4. the producer band (T5 in the text draft)
//   5. questions and answers
// The long explanation of the numbers moves to «Slik teller vi», the three
// steps for buyers to «Hvordan det fungerer», and the sales channels and
// market networks to the search page and the footer.
//
// The layout on wide screens (the site's owner, 2026-12-19: the page looked
// lopsided at about 2500 px): everything stands in one 1100 px column. The menu is held
// to that column (V2_NAV_CSS), the top is one centred column when part 2 is
// left out (.v2-top-one; that is every page while the list of questions is
// empty, and always the English page), fewer than six producers share their
// row, and the search page holds its hits in the column (V2_SEARCH_CSS).
//
// This file holds the texts, the daily selection and the markup. It reads no
// database and no request: routes/seo.ts collects the data and calls in.
//
// The texts here are drafts. Only T5 comes word for word from the text draft
// (marketing-drafts/2026-12-15-produsentloftet-tekstutkast.md); none of them
// is shown before the owner of the site has approved them and set the flag.

export const RFB_FORSIDE_V2_FLAG = "RFB_FORSIDE_V2_ENABLED";

export function isRfbForsideV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[RFB_FORSIDE_V2_FLAG] || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export type V2Lang = "no" | "en";

export const SLIK_TELLER_VI_PATH = "/slik-teller-vi";
export const HVORDAN_DET_FUNGERER_PATH = "/hvordan-det-fungerer";
export const MARKEDSNETTVERK_PATH = "/markedsnettverk";
export const MARKEDSNETTVERK_ANCHOR = "markedsnettverk";
export const SALGSKANAL_ANCHOR = "salgskanaler";

/** How many producers the front page shows, and the cycle AK4 names. */
export const V2_FEATURED_COUNT = 6;
export const V2_CYCLE_DAYS = 14;

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ─── Texts ──────────────────────────────────────────────────────────────────

export interface RfbForsideV2Text {
  numbersProducers: (n: string) => string;
  numbersPlaces: (n: string) => string;
  numbersAi: (n: string, period: string) => string;
  numbersLink: string;
  nearMe: string;
  within: string;
  radiusAria: string;
  locating: string;
  denied: string;
  categoriesLabel: string;
  aiLabel: string;
  questionLabel: string;
  questionHeading: string;
  questionAnswerLabel: string;
  questionNote: string;
  questionOne: string;
  questionAll: string;
  producersHeading: string;
  producersSub: string;
  producersAll: string;
  bandHeading: string;
  bandWithNumber: (n: string, period: string) => string;
  bandWithoutNumber: string;
  bandButton: string;
}

const TEXT: Record<V2Lang, RfbForsideV2Text> = {
  no: {
    numbersProducers: (n) => `${n} produsenter`,
    numbersPlaces: (n) => `${n} steder`,
    numbersAi: (n, period) => `med i AI-søk ${n} ganger ${period}`,
    numbersLink: "Slik teller vi",
    nearMe: "Finn i nærheten",
    within: "innenfor",
    radiusAria: "Søkeradius",
    locating: "Henter posisjon...",
    denied: "Posisjon avslått",
    categoriesLabel: "Kategorier",
    aiLabel: "Eller spør AI-assistenten din:",
    questionLabel: "Spurt nylig",
    questionHeading: "Et ekte spørsmål",
    questionAnswerLabel: "Automatisk svar fra Rett fra Bonden",
    questionNote: "Svaret er hentet fra produsentens profil. Produsenten har ikke svart selv.",
    questionOne: "Se hele svaret",
    questionAll: "Se alle samtaler",
    producersHeading: "Verifisert av eier",
    producersSub: "Seks av produsentene som selv har bekreftet profilen sin. Utvalget byttes hver dag.",
    producersAll: "Se alle som er verifisert av eier",
    // T5, word for word.
    bandHeading: "Selger du lokal mat?",
    bandWithNumber: (n, period) => `AI-assistenter har hentet produsentene våre ${n} ganger ${period}. Se hva de får vite om deg. Det er gratis.`,
    bandWithoutNumber: "Se hva AI-assistenter får vite om deg. Det er gratis.",
    bandButton: "Finn profilen din",
  },
  en: {
    numbersProducers: (n) => `${n} producers`,
    numbersPlaces: (n) => `${n} places`,
    numbersAi: (n, period) => `in AI searches ${n} times ${period}`,
    numbersLink: "How we count",
    nearMe: "Find near me",
    within: "within",
    radiusAria: "Search radius",
    locating: "Locating...",
    denied: "Location denied",
    categoriesLabel: "Categories",
    aiLabel: "Or ask your AI assistant:",
    questionLabel: "Asked recently",
    questionHeading: "A real question",
    questionAnswerLabel: "Automatic answer from Rett fra Bonden",
    questionNote: "The answer is taken from the producer's profile. The producer has not answered in person.",
    questionOne: "See the whole answer",
    questionAll: "See all conversations",
    producersHeading: "Verified by owner",
    producersSub: "Six of the producers who have confirmed their own profile. The selection changes every day.",
    producersAll: "See all verified by owner",
    bandHeading: "Do you sell local food?",
    bandWithNumber: (n, period) => `AI assistants have fetched our producers ${n} times ${period}. See what they learn about you. It is free.`,
    bandWithoutNumber: "See what AI assistants learn about you. It is free.",
    bandButton: "Find your profile",
  },
};

export function rfbForsideV2Text(lang: V2Lang): RfbForsideV2Text {
  return TEXT[lang];
}

/**
 * The period after a number: «siden 25. okt. 2026» while the counting is
 * younger than a year, else «de siste 12 månedene». `sinceLabel` is the
 * «siden <dato>» text the number rows already use (traffic-year-compute.ts).
 */
export function v2PeriodText(lang: V2Lang, since: string | null, sinceLabel: string): string {
  if (since !== null && sinceLabel) return sinceLabel;
  return lang === "en" ? "in the last 12 months" : "de siste 12 månedene";
}

/** The footer's first line with the flag on: no trade words. */
export const V2_FOOTER_TAGLINE: Record<V2Lang, string> = {
  no: "Vi gjør norske matprodusenter synlige for AI-assistenter og for folk som søker selv, så kundene kan finne deg når de spør.",
  en: "We make Norwegian food producers visible to AI assistants and to people who search themselves, so customers can find you when they ask.",
};

export const V2_FOOTER_LABELS: Record<V2Lang, { technology: string; aiConnection: string; networks: string; allNetworks: string; channels: string; browse: string }> = {
  no: { technology: "Teknologi", aiConnection: "Kobling for AI-assistenter", networks: "Markedsnettverk", allNetworks: "Se alle markedsnettverk", channels: "Salgskanaler", browse: "Bla videre:" },
  en: { technology: "Technology", aiConnection: "Connection for AI assistants", networks: "Market networks", allNetworks: "See all market networks", channels: "Sales channels", browse: "Browse on:" },
};

/**
 * The footer with the flag on: «Hvordan det fungerer» goes to the page for
 * buyers, and the market networks get a link after the sales channels. Only
 * the footer is touched. A footer that lacks one of the two links is returned
 * with the other change alone; the tests fail on a footer where either is gone.
 */
export function applyV2FooterLinks(page: string, o: { howFrom: string; howTo: string; channels: string; networks: string }): string {
  const at = page.lastIndexOf('<footer class="ft">');
  if (at < 0) return page;
  let footer = page.slice(at);
  if (footer.includes(o.howFrom)) footer = footer.replace(o.howFrom, () => o.howTo);
  if (footer.includes(o.channels) && !footer.includes(o.networks)) footer = footer.replace(o.channels, () => o.channels + o.networks);
  return page.slice(0, at) + footer;
}

/**
 * The words the front page does not use (the case's shared rule 7, and AK1).
 * A question or an answer that holds one is left out of the front page's
 * «Spørsmål og svar» while the flag is on; it still stands on its own page.
 */
export const V2_TRADE_WORDS = /\b(MCP|A2A)\b|protokoll|protocol|agent-kort|agent card/i;

export function hasTradeWords(text: string): boolean {
  return V2_TRADE_WORDS.test(text);
}

/** The category signs the cards got wrong (bread had a pot, the rest a seedling). */
export const V2_CATEGORY_EMOJI: Readonly<Record<string, string>> = {
  bread: "&#127838;",      // 🍞
  bakery: "&#129360;",     // 🥐
  beverages: "&#129380;",  // 🥤
  preserves: "&#129387;",  // 🥫
};

// ─── The daily six ──────────────────────────────────────────────────────────

/** Days since 1 Jan 1970 in Norwegian time: the selection changes at midnight in Norway. */
export function osloDayIndex(nowMs: number = Date.now()): number {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date(nowMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Math.floor(Date.UTC(get("year"), get("month") - 1, get("day")) / 86400000);
}

/** A stable number per id, so the order is neither alphabetical nor by age. */
function idRank(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Today's producers: a window that moves `count` places a day through all the
 * ids in a fixed order, so nobody has a fixed place and everybody comes round.
 * With up to count × V2_CYCLE_DAYS ids (84) every id is shown within 14 days;
 * with more, a full round takes ceil(ids / count) days.
 */
export function dailySelection<T extends { id: string }>(all: readonly T[], dayIndex: number, count: number = V2_FEATURED_COUNT): T[] {
  const seen = new Set<string>();
  const ring = all
    .filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)))
    .sort((a, b) => idRank(a.id) - idRank(b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const n = ring.length;
  if (n <= count) return ring;
  const start = (((dayIndex % n) * (count % n)) % n + n) % n;
  const out: T[] = [];
  for (let i = 0; i < count; i++) out.push(ring[(start + i) % n]);
  return out;
}

// ─── Markup ─────────────────────────────────────────────────────────────────

export interface V2Producer {
  id: string;
  name: string;
  href: string;
  city: string;
  /** One category: its sign (an HTML entity) and its label. */
  categoryEmoji: string;
  categoryLabel: string;
}

export interface V2Question {
  question: string;
  answer: string;
  /** The conversation's own page. */
  href: string;
}

export interface RfbForsideV2Input {
  lang: V2Lang;
  heroTitleHtml: string;
  heroSub: string;
  searchAction: string;
  searchPlaceholder: string;
  searchAria: string;
  searchButton: string;
  categoryChipsHtml: string;
  producers: number;
  places: number;
  /** The year's «Med i AI-søk» number; null while it is not available or 0. */
  ai: { valueText: string; since: string | null; sinceLabel: string } | null;
  numberFormat: string;
  chatgptUrl: string;
  claudeUrl: string;
  slikTellerViHref: string;
  question: V2Question | null;
  samtalerHref: string;
  featured: V2Producer[];
  verifiedHref: string;
  selgerHref: string;
  faqHtml: string;
}

export const RFB_FORSIDE_V2_CSS = `
  .v2-top { background: var(--green-50); padding: 16px 24px 10px; }
  .v2-top-inner { max-width: 1100px; margin: 0 auto; display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr); gap: 36px; align-items: start; }
  .v2-top-one { grid-template-columns: minmax(0, 1fr); }
  .v2-search h1 { font-size: 2.2rem; font-weight: 800; letter-spacing: -1px; line-height: 1.1; color: var(--charcoal); margin-bottom: 6px; }
  .v2-search h1 em { font-style: normal; color: var(--green-700); }
  .v2-sub { font-size: 0.98rem; color: var(--g500); margin-bottom: 8px; max-width: 560px; }
  .v2-form { display: flex; max-width: 560px; margin-bottom: 8px; }
  .v2-form input { flex: 1; min-width: 0; padding: 12px 18px; border: 2px solid var(--g200); border-right: none; border-radius: 12px 0 0 12px; font-size: 1rem; outline: none; background: var(--white); }
  .v2-form input:focus { border-color: var(--green-700); }
  .v2-form button { padding: 12px 24px; background: var(--green-700); color: var(--white); border: 2px solid var(--green-700); border-radius: 0 12px 12px 0; font-weight: 700; font-size: 0.95rem; cursor: pointer; }
  .v2-form button:hover { background: var(--green-900); border-color: var(--green-900); }
  .v2-near { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 0.82rem; color: var(--g500); }
  .v2-near button { padding: 7px 14px; background: var(--white); color: var(--green-700); border: 1.5px solid var(--green-700); border-radius: 9px; font-weight: 700; font-size: 0.82rem; cursor: pointer; }
  .v2-near select { padding: 6px; border: 1.5px solid var(--g200); border-radius: 8px; font-size: 0.82rem; background: var(--white); }
  .v2-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
  .v2-ai { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 0.85rem; color: var(--g700); }
  .v2-ai a { padding: 6px 14px; border-radius: 9px; font-weight: 700; font-size: 0.82rem; text-decoration: none; color: var(--white); background: var(--charcoal); }
  .v2-ai a:hover { background: var(--green-900); text-decoration: none; }
  .v2-numbers { font-size: 0.88rem; color: var(--g700); }
  .v2-numbers strong { color: var(--charcoal); }
  .v2-numbers a { margin-left: 6px; white-space: nowrap; }
  .v2-q { background: var(--white); border: 1px solid var(--g200); border-radius: 16px; padding: 16px 20px; }
  .v2-q .sh-label { margin-bottom: 4px; }
  .v2-q h2 { font-size: 1.15rem; font-weight: 800; color: var(--charcoal); margin-bottom: 10px; }
  .v2-q blockquote { font-size: 1.02rem; font-weight: 600; color: var(--charcoal); border-left: 3px solid var(--green-700); padding-left: 12px; margin: 0 0 12px; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
  .v2-q-ans-label { font-size: 0.74rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; color: var(--green-700); margin-bottom: 3px; }
  .v2-q-ans { font-size: 0.9rem; color: var(--g700); margin-bottom: 8px; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; overflow: hidden; }
  .v2-q-note { font-size: 0.78rem; color: var(--g500); margin-bottom: 10px; }
  .v2-q-links { display: flex; flex-wrap: wrap; gap: 14px; font-size: 0.86rem; font-weight: 600; }
  .v2-prod { max-width: 1148px; margin: 0 auto; padding: 10px 24px 10px; }
  .v2-prod-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 16px; margin-bottom: 8px; }
  .v2-prod-head h2 { font-size: 1.15rem; font-weight: 800; color: var(--charcoal); }
  .v2-prod-head p { font-size: 0.86rem; color: var(--g500); flex: 1 1 320px; }
  .v2-prod-head a { font-size: 0.86rem; font-weight: 600; white-space: nowrap; }
  .v2-tiles { display: grid; grid-template-columns: repeat(var(--v2-n, 6), minmax(0, 1fr)); gap: 10px; }
  .v2-tile { display: block; padding: 10px 12px 8px; background: var(--white); border: 1px solid var(--g200); border-radius: 12px; text-decoration: none; color: inherit; min-width: 0; }
  .v2-tile:hover { border-color: var(--green-700); text-decoration: none; }
  .v2-tile-name { font-size: 0.9rem; font-weight: 700; color: var(--charcoal); line-height: 1.25; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
  .v2-tile-city { font-size: 0.78rem; color: var(--g500); margin-top: 2px; }
  .v2-tile-cat { font-size: 0.76rem; color: var(--g700); margin-top: 6px; }
  .v2-band { background: linear-gradient(135deg, var(--green-700) 0%, var(--green-900) 100%); color: var(--white); padding: 12px 24px; }
  .v2-band-inner { max-width: 1100px; margin: 0 auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px 28px; }
  .v2-band h2 { font-size: 1.35rem; font-weight: 800; margin-bottom: 4px; }
  .v2-band p { font-size: 0.98rem; opacity: 0.92; max-width: 720px; }
  .v2-band a { display: inline-block; padding: 12px 24px; background: var(--white); color: var(--green-900); border-radius: 12px; font-weight: 800; font-size: 0.95rem; text-decoration: none; white-space: nowrap; }
  .v2-band a:hover { background: var(--green-50); text-decoration: none; }
  .fq-grid.fq-one { grid-template-columns: minmax(0, 720px); justify-content: center; }
  @media (min-width: 601px) {
    .v2-top-one .v2-search { max-width: 760px; margin: 0 auto; text-align: center; }
    .v2-top-one .v2-sub, .v2-top-one .v2-form { margin-left: auto; margin-right: auto; }
    .v2-top-one .v2-near, .v2-top-one .v2-chips, .v2-top-one .v2-ai { justify-content: center; }
  }
  @media (max-width: 1000px) {
    .v2-top-inner { grid-template-columns: 1fr; gap: 22px; }
    .v2-tiles { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  @media (max-width: 600px) {
    .v2-top { padding: 16px 16px 14px; }
    .v2-search h1 { font-size: 1.7rem; }
    .v2-sub { font-size: 0.92rem; margin-bottom: 14px; }
    .v2-form input { padding: 12px 14px; }
    .v2-form button { padding: 12px 16px; }
    .v2-prod { padding: 14px 16px 12px; }
    .v2-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .v2-tile { padding: 10px; }
    .v2-band { padding: 18px 16px; }
    .v2-band a { width: 100%; text-align: center; }
  }
`;

/**
 * The menu inside the page's column on wide screens, on every page while the
 * flag is on (shell() in routes/seo.ts adds it, and so does the head of the
 * conversation pages in routes/conversation-ui.ts, which draw their own
 * menu). Up to 1164 px the menu keeps its own 32 px at the sides, so nothing
 * changes there. From 1165 px its two ends stand at the edges of the 1100 px
 * column the front page and the footer use, and no longer at the edges of
 * the window. The rule never gives less than those 32 px: the media query
 * reads the window with its scrollbar and the percentage reads it without,
 * so at the threshold the plain calc() pulled the menu 7 px inward of where
 * it stood one pixel narrower.
 */
export const V2_NAV_CSS = `
  @media (min-width: 1165px) { .nav { padding-left: max(32px, calc((100% - 1100px) / 2)); padding-right: max(32px, calc((100% - 1100px) / 2)); } }
`;

/**
 * The search page while the flag is on, added after SEARCH_CSS and
 * V2_BROWSE_CSS (it adjusts both). The section with the hits has no rule of
 * its own on this page (`.sec` is styled on the front page only), so the
 * cards ran from edge to edge of the window, with no margin on a phone
 * either. Here the hits, the search field above them and the sections below
 * them all start at the left edge of the same 1100 px column. The rule names
 * the hits only: before a search the first section after the field can be
 * the market networks (`.sec.umb-section`, when no sales channel has a
 * producer), and that section keeps its own padding.
 *
 * On a phone the row with the text field, the radius, «Nær meg» and the
 * button was wider than the screen, so the page scrolled sideways and the
 * button stood outside it. The text field may now shrink (it had the
 * browser's least width), and where the browser knows :has() the field gets
 * a row of its own above the other three. The form without a radius (the
 * search page before a search) fits in one row and is left as it is.
 */
export const V2_SEARCH_CSS = `
  .search-hero .container { padding: 0; }
  .search-form input { min-width: 0; }
  .search-hero + .sec:not(.umb-section) { max-width: 1148px; margin: 0 auto; padding: 24px 24px 40px; }
  .umb-section, .v2-browse-links { max-width: 1148px; }
  @media (max-width: 600px) {
    .search-hero { padding: 24px 16px; }
    .search-hero + .sec:not(.umb-section) { padding: 16px 16px 32px; }
    .v2-browse-links { padding-left: 16px; padding-right: 16px; }
    .search-form:has(select) { flex-wrap: wrap; row-gap: 8px; }
    .search-form:has(select) input { flex: 1 1 100%; border-right: 2px solid var(--g200); border-radius: 10px; }
    .search-form:has(select) select { border-left: 2px solid var(--g200) !important; border-radius: 10px 0 0 10px; }
    .search-form:has(select) button[type="submit"] { flex: 1 1 auto; }
  }
`;

function numbersLine(i: RfbForsideV2Input, T: RfbForsideV2Text): string {
  const fmt = (n: number) => n.toLocaleString(i.numberFormat);
  const parts = [
    `<strong>${esc(T.numbersProducers(fmt(i.producers)))}</strong>`,
    esc(T.numbersPlaces(fmt(i.places))),
  ];
  if (i.ai) parts.push(esc(T.numbersAi(i.ai.valueText, v2PeriodText(i.lang, i.ai.since, i.ai.sinceLabel))));
  return `<p class="v2-numbers" data-v2="tall">${parts.join(" &middot; ")} <a href="${esc(i.slikTellerViHref)}">${esc(T.numbersLink)}</a></p>`;
}

/** Part 4: the producer band. The number sentence is T5; without a number the sentence about it falls away. */
export function renderRfbProducerBand(lang: V2Lang, ai: RfbForsideV2Input["ai"], selgerHref: string): string {
  const T = TEXT[lang];
  const body = ai ? T.bandWithNumber(ai.valueText, v2PeriodText(lang, ai.since, ai.sinceLabel)) : T.bandWithoutNumber;
  return `<section class="v2-band" data-v2="produsentband" aria-labelledby="v2-band-h">
      <div class="v2-band-inner">
        <div>
          <h2 id="v2-band-h">${esc(T.bandHeading)}</h2>
          <p>${esc(body)}</p>
        </div>
        <a href="${esc(selgerHref)}">${esc(T.bandButton)}</a>
      </div>
    </section>`;
}

export function renderRfbForsideV2(i: RfbForsideV2Input): string {
  const T = TEXT[i.lang];

  const search = `<div class="v2-search" data-v2="sok">
          <h1>${i.heroTitleHtml}</h1>
          <p class="v2-sub">${esc(i.heroSub)}</p>
          <form class="v2-form" action="${esc(i.searchAction)}" method="GET">
            <input type="text" name="q" placeholder="${esc(i.searchPlaceholder)}" aria-label="${esc(i.searchAria)}">
            <button type="submit">${esc(i.searchButton)}</button>
          </form>
          <div class="v2-near" id="v2Near">
            <button type="button" id="homeGeoBtn">\u{1F4CD} ${esc(T.nearMe)}</button>
            <label for="homeRadius">${esc(T.within)}</label>
            <select id="homeRadius" aria-label="${esc(T.radiusAria)}">
              <option value="10">10 km</option><option value="25">25 km</option><option value="30" selected>30 km</option><option value="50">50 km</option><option value="100">100 km</option>
            </select>
          </div>
          <script>
          (function(){
            var b = document.getElementById('homeGeoBtn');
            if (!b) return;
            if (!('geolocation' in navigator)) { b.parentNode.style.display = 'none'; return; }
            b.addEventListener('click', function(){
              var original = b.innerHTML;
              b.textContent = ${JSON.stringify(T.locating)};
              b.disabled = true;
              navigator.geolocation.getCurrentPosition(function(pos){
                var sel = document.getElementById('homeRadius');
                var r = (sel && sel.value) || '30';
                window.location.href = ${JSON.stringify(i.searchAction)} + '?lat=' + pos.coords.latitude.toFixed(3) + '&lng=' + pos.coords.longitude.toFixed(3) + '&radius=' + encodeURIComponent(r);
              }, function(){
                b.textContent = ${JSON.stringify(T.denied)};
                b.disabled = false;
                setTimeout(function(){ b.innerHTML = original; }, 2500);
              }, { enableHighAccuracy: false, timeout: 8000 });
            });
          })();
          </script>
          <div class="v2-chips" aria-label="${esc(T.categoriesLabel)}">${i.categoryChipsHtml}</div>
          <div class="v2-ai"><span>${esc(T.aiLabel)}</span>
            <a href="${esc(i.chatgptUrl)}" target="_blank" rel="noopener">ChatGPT</a>
            <a href="${esc(i.claudeUrl)}" target="_blank" rel="noopener">Claude</a>
          </div>
          ${numbersLine(i, T)}
        </div>`;

  const q = i.question;
  const question = q
    ? `<aside class="v2-q" data-v2="sporsmal" aria-labelledby="v2-q-h">
          <div class="sh-label">${esc(T.questionLabel)}</div>
          <h2 id="v2-q-h">${esc(T.questionHeading)}</h2>
          <blockquote>${esc(q.question)}</blockquote>
          <div class="v2-q-ans-label">${esc(T.questionAnswerLabel)}</div>
          <p class="v2-q-ans">${esc(q.answer)}</p>
          <p class="v2-q-note">${esc(T.questionNote)}</p>
          <div class="v2-q-links"><a href="${esc(q.href)}" rel="nofollow">${esc(T.questionOne)}</a><a href="${esc(i.samtalerHref)}">${esc(T.questionAll)} &rarr;</a></div>
        </aside>`
    : "";

  const tiles = i.featured.map((p) => `<a class="v2-tile" href="${esc(p.href)}">
          <div class="v2-tile-name" translate="no">${esc(p.name)}</div>
          ${p.city ? `<div class="v2-tile-city" translate="no">${esc(p.city)}</div>` : ""}
          ${p.categoryLabel ? `<div class="v2-tile-cat">${p.categoryEmoji} ${esc(p.categoryLabel)}</div>` : ""}
        </a>`).join("\n        ");
  // Six stand six across. Fewer (a small catalogue) share the row instead of
  // leaving its right half empty; one or two keep the width of a third.
  const tileColumns = i.featured.length < V2_FEATURED_COUNT ? ` style="--v2-n:${Math.max(3, i.featured.length)}"` : "";
  const producers = i.featured.length > 0
    ? `<section class="v2-prod" data-v2="produsenter" aria-labelledby="v2-prod-h">
      <div class="v2-prod-head">
        <h2 id="v2-prod-h">${esc(T.producersHeading)}</h2>
        <p>${esc(T.producersSub)}</p>
        <a href="${esc(i.verifiedHref)}">${esc(T.producersAll)} &rarr;</a>
      </div>
      <div class="v2-tiles"${tileColumns}>
        ${tiles}
      </div>
    </section>`
    : "";

  return `
    <section class="v2-top">
      <div class="v2-top-inner${question ? "" : " v2-top-one"}">
        ${search}
        ${question}
      </div>
    </section>
    ${producers}
    ${renderRfbProducerBand(i.lang, i.ai, i.selgerHref)}${i.faqHtml ? `\n    ${i.faqHtml}` : ""}`;
}

/** The sales channels and the market networks where they stand outside the front page. */
export const V2_BROWSE_CSS = `
  .v2-browse-links { max-width: 1100px; margin: 0 auto; padding: 8px 24px 32px; font-size: 0.9rem; color: var(--g600); }
  .v2-browse-links a { color: var(--green-700); font-weight: 600; }
  .cats-section { background: var(--g50); padding: 40px 24px; }
  .cats-grid { max-width: 1100px; margin: 0 auto; display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 10px; }
  .cat-card { background: var(--white); border-radius: var(--r-lg); padding: 22px 14px; text-align: center; border: 1px solid var(--g100); display: block; text-decoration: none; color: var(--charcoal); }
  .cat-card:hover { border-color: var(--green-100); text-decoration: none; }
  .cat-emoji { font-size: 1.8rem; margin-bottom: 6px; display: block; }
  .cat-name { font-size: 0.85rem; font-weight: 600; }
  .cat-count { font-size: 0.72rem; color: var(--g500); }
  .umb-section { background: var(--white); max-width: 1100px; margin: 0 auto; padding: 40px 24px; }
  .umb-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 14px; max-width: 1100px; margin: 0 auto; }
  .umb-card { background: var(--white); border-radius: var(--r-lg); padding: 20px 22px; border: 1px solid var(--g100); text-decoration: none; color: var(--charcoal); display: block; }
  .umb-card:hover { border-color: var(--green-100); text-decoration: none; }
  .umb-card-badge { display: inline-block; padding: 3px 9px; background: var(--green-50); color: var(--green-700); border-radius: 10px; font-size: 0.7rem; font-weight: 600; margin-bottom: 8px; letter-spacing: 0.3px; }
  .umb-card-name { font-weight: 700; font-size: 1rem; margin-bottom: 4px; line-height: 1.3; }
  .umb-card-meta { font-size: 0.8rem; color: var(--g500); }
  .umb-section-more { text-align: center; margin-top: 18px; font-size: 0.85rem; }
  .umb-section-more a { color: var(--green-700); text-decoration: none; font-weight: 600; }
  @media (max-width: 600px) {
    .cats-section, .umb-section { padding: 28px 16px; }
    .cats-grid { grid-template-columns: repeat(3, 1fr); }
  }
`;

// ─── «Slik teller vi» ───────────────────────────────────────────────────────

export interface SlikTellerViRow {
  label: string;
  value: string;
  period: string;
}

export interface SlikTellerViInput {
  lang: V2Lang;
  rows: SlikTellerViRow[];
  /** The line that adds the page views up; "" while the numbers are not available. */
  sumLine: string;
  producers: number;
  places: number;
  numberFormat: string;
  homeHref: string;
}

const COUNT_TEXT: Record<V2Lang, {
  title: string; description: string; lede: string; numbersHeading: string; catalogue: (p: string, s: string) => string;
  explainHeading: string; explain: string[]; back: string;
}> = {
  no: {
    title: "Slik teller vi",
    description: "Hva tallene på forsiden til Rett fra Bonden betyr, og hvordan de er telt.",
    lede: "Tallene på forsiden er telt av oss, på våre egne sider. Her står hva hvert tall betyr.",
    numbersHeading: "Tallene",
    catalogue: (p, s) => `Katalogen har ${p} produsenter på ${s} steder.`,
    explainHeading: "Hva tallene betyr",
    explain: [
      "Besøk fra mennesker: en rekke sidevisninger fra én besøkende uten mer enn 30 minutters pause.",
      "Sidevisninger fra mennesker: sider som er åpnet i en nettleser av en person.",
      "AI-søk: sider en AI-assistent (ChatGPT, Claude, Perplexity og andre) hentet fra nettsiden mens noen spurte den, pluss oppslag assistentene gjorde direkte i dataene våre.",
      "AI-crawlere: AI-tjenester som leser sidene for å kjenne dem igjen senere. Ingen har spurt dem om noe akkurat da.",
      "Med i AI-søk: antall ganger en produsent var blant treffene en AI-assistent hentet for noen som spurte, summert over alle produsenter. Tallet viser ikke hvor mange som så svaret.",
      "Andre roboter og skript teller vi for seg. De er ikke med i tallene for mennesker eller AI.",
      "Tallene er summer per dag over de siste 12 månedene. Har vi telt i kortere tid, står datoen vi startet ved tallet.",
    ],
    back: "Til forsiden",
  },
  en: {
    title: "How we count",
    description: "What the numbers on the front page of Rett fra Bonden mean, and how they are counted.",
    lede: "The numbers on the front page are counted by us, on our own pages. This is what each number means.",
    numbersHeading: "The numbers",
    catalogue: (p, s) => `The catalogue has ${p} producers in ${s} places.`,
    explainHeading: "What the numbers mean",
    explain: [
      "Visits by people: a run of page views from one visitor with no pause longer than 30 minutes.",
      "Page views by people: pages opened in a browser by a person.",
      "AI search: pages an AI assistant (ChatGPT, Claude, Perplexity and others) fetched from the site while someone was asking it, plus lookups the assistants made directly in our data.",
      "AI crawlers: AI services that read the pages so they know them later. Nobody has asked them anything at that moment.",
      "In AI searches: the number of times a producer was among the results an AI assistant fetched for someone who asked, summed over all producers. The number does not show how many people saw the answer.",
      "Other robots and scripts are counted on their own. They are not part of the numbers for people or AI.",
      "The numbers are daily sums over the last 12 months. Where we have counted for a shorter time, the date we started stands by the number.",
    ],
    back: "To the front page",
  },
};

export function slikTellerViMeta(lang: V2Lang): { title: string; description: string } {
  return { title: COUNT_TEXT[lang].title, description: COUNT_TEXT[lang].description };
}

export const V2_PAGE_CSS = `
  .v2-page { max-width: 760px; margin: 0 auto; padding: 44px 24px 64px; }
  .v2-page-wide { max-width: 1100px; }
  .v2-page h1 { font-size: 2rem; font-weight: 800; letter-spacing: -0.5px; color: var(--charcoal); margin-bottom: 10px; }
  .v2-page .v2-lede { font-size: 1.05rem; color: var(--g700); margin-bottom: 26px; }
  .v2-page h2 { font-size: 1.2rem; font-weight: 800; color: var(--charcoal); margin: 28px 0 10px; }
  .v2-page p, .v2-page li { font-size: 0.98rem; color: var(--g700); line-height: 1.6; }
  .v2-page ul { padding-left: 20px; }
  .v2-page li { margin-bottom: 8px; }
  .v2-count { width: 100%; border-collapse: collapse; margin-bottom: 10px; }
  .v2-count th, .v2-count td { text-align: left; padding: 9px 8px; border-bottom: 1px solid var(--g200); font-size: 0.95rem; vertical-align: top; }
  .v2-count td.n { font-weight: 800; color: var(--charcoal); white-space: nowrap; }
  .v2-count td.p { color: var(--g500); font-size: 0.86rem; }
  .v2-steps { list-style: none; padding: 0; counter-reset: v2step; }
  .v2-steps li { counter-increment: v2step; position: relative; padding: 4px 0 14px 48px; margin: 0; }
  .v2-steps li::before { content: counter(v2step); position: absolute; left: 0; top: 2px; width: 34px; height: 34px; border-radius: 50%; background: var(--green-700); color: var(--white); font-weight: 800; display: flex; align-items: center; justify-content: center; }
  .v2-steps h2 { margin: 0 0 4px; font-size: 1.1rem; }
  .v2-page .v2-actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 26px; }
  @media (max-width: 600px) {
    .v2-page { padding: 28px 16px 48px; }
    .v2-page h1 { font-size: 1.6rem; }
    .v2-count th, .v2-count td { padding: 8px 4px; font-size: 0.9rem; }
  }
`;

export function renderSlikTellerVi(i: SlikTellerViInput): string {
  const C = COUNT_TEXT[i.lang];
  const fmt = (n: number) => n.toLocaleString(i.numberFormat);
  const rows = i.rows.map((r) => `<tr><th scope="row">${esc(r.label)}</th><td class="n">${esc(r.value)}</td><td class="p">${esc(r.period)}</td></tr>`).join("\n        ");
  return `
    <article class="v2-page" data-v2="slik-teller-vi">
      <h1>${esc(C.title)}</h1>
      <p class="v2-lede">${esc(C.lede)}</p>
      <h2>${esc(C.numbersHeading)}</h2>
      <table class="v2-count">
        ${rows}
      </table>
      ${i.sumLine ? `<p>${esc(i.sumLine)}</p>` : ""}
      <p>${esc(C.catalogue(fmt(i.producers), fmt(i.places)))}</p>
      <h2>${esc(C.explainHeading)}</h2>
      <ul>
        ${C.explain.map((x) => `<li>${esc(x)}</li>`).join("\n        ")}
      </ul>
      <div class="v2-actions"><a class="btn-s" href="${esc(i.homeHref)}">${esc(C.back)}</a></div>
    </article>`;
}

/** The line that adds the page views up, in plain words. */
export function slikTellerViSumLine(lang: V2Lang, v: { period: string; total: string; human: string; ai: string; crawlers: string; other: string }): string {
  return lang === "en"
    ? `Page views ${v.period}: ${v.total} in all. People ${v.human}, AI assistants ${v.ai}, AI crawlers ${v.crawlers}, other robots and scripts ${v.other}.`
    : `Sidevisninger ${v.period}: ${v.total} i alt. Mennesker ${v.human}, AI-assistenter ${v.ai}, AI-crawlere ${v.crawlers}, andre roboter og skript ${v.other}.`;
}

// ─── «Hvordan det fungerer» for buyers ──────────────────────────────────────

export interface HvordanInput {
  lang: V2Lang;
  heading: string;
  steps: Array<{ title: string; body: string }>;
  homeHref: string;
  chatgptUrl: string;
  claudeUrl: string;
  technologyHref: string;
  /** The guide for buyers (/guide-mat-ai). The old front page linked it from its questions for buyers. */
  guideHref: string;
}

/** The two other sites of the company. The old front page linked them under a line with a trade word. */
export const V2_SISTER_SITES: ReadonlyArray<{ href: string; label: string }> = [
  { href: "https://finn-tannlege.com", label: "finn-tannlege.com" },
  { href: "https://opplevagent.no", label: "opplevagent.no" },
];

const HOW_TEXT: Record<V2Lang, { lede: string; search: string; ai: string; technology: string; description: string; guide: string; sisters: string }> = {
  no: {
    lede: "Rett fra Bonden er en katalog over norske matprodusenter. Du søker selv, eller du spør AI-assistenten din.",
    search: "Søk etter mat",
    ai: "Du kan også spørre AI-assistenten din:",
    technology: "For utviklere: slik er tjenesten bygget",
    description: "Slik finner du lokal mat med Rett fra Bonden, i tre trinn.",
    guide: "Guide: slik spør du AI-assistenten din om lokal mat",
    sisters: "Fra samme selskap:",
  },
  en: {
    lede: "Rett fra Bonden is a catalogue of Norwegian food producers. You search yourself, or you ask your AI assistant.",
    search: "Search for food",
    ai: "You can also ask your AI assistant:",
    technology: "For developers: how the service is built",
    description: "How to find local food with Rett fra Bonden, in three steps.",
    guide: "Guide: how to ask your AI assistant for local food",
    sisters: "From the same company:",
  },
};

export function hvordanDescription(lang: V2Lang): string {
  return HOW_TEXT[lang].description;
}

export function renderHvordanDetFungerer(i: HvordanInput): string {
  const H = HOW_TEXT[i.lang];
  return `
    <article class="v2-page" data-v2="hvordan">
      <h1>${esc(i.heading)}</h1>
      <p class="v2-lede">${esc(H.lede)}</p>
      <ol class="v2-steps">
        ${i.steps.map((s) => `<li><h2>${esc(s.title)}</h2><p>${esc(s.body)}</p></li>`).join("\n        ")}
      </ol>
      <div class="v2-actions">
        <a class="btn-s" href="${esc(i.homeHref)}">${esc(H.search)}</a>
      </div>
      <p style="margin-top:22px">${esc(H.ai)}
        <a href="${esc(i.chatgptUrl)}" target="_blank" rel="noopener">ChatGPT</a> &middot;
        <a href="${esc(i.claudeUrl)}" target="_blank" rel="noopener">Claude</a></p>
      <p style="margin-top:10px"><a href="${esc(i.guideHref)}">${esc(H.guide)}</a></p>
      <p style="margin-top:22px;font-size:0.88rem"><a href="${esc(i.technologyHref)}">${esc(H.technology)}</a></p>
      <p style="margin-top:10px;font-size:0.88rem" data-v2="sostersider">${esc(H.sisters)} ${V2_SISTER_SITES.map((x) => `<a href="${esc(x.href)}" rel="noopener">${esc(x.label)}</a>`).join(" &middot; ")}</p>
    </article>`;
}

// ─── The search page without a search, and the market networks ──────────────

const SOK_TEXT: Record<V2Lang, { heading: string; lede: string; home: string }> = {
  no: { heading: "Søk etter lokal mat", lede: "Skriv hva du leter etter, eller bla etter salgskanal og markedsnettverk.", home: "Hjem" },
  en: { heading: "Search for local food", lede: "Type what you are looking for, or browse by sales channel and market network.", home: "Home" },
};

export function sokStartHeading(lang: V2Lang): string {
  return SOK_TEXT[lang].heading;
}

export function sokStartLede(lang: V2Lang): string {
  return SOK_TEXT[lang].lede;
}

export function renderSokStart(i: { lang: V2Lang; homeHref: string; action: string; placeholder: string; aria: string; button: string; browseHtml: string }): string {
  const S = SOK_TEXT[i.lang];
  return `
    <section class="search-hero" data-v2="sok-start">
      <div class="container">
        <div class="bc" style="padding:0 0 12px;"><a href="${esc(i.homeHref)}">${esc(S.home)}</a><span>/</span>${esc(S.heading)}</div>
        <h1>${esc(S.heading)}</h1>
        <p style="color:var(--g500);margin:6px 0 14px;">${esc(S.lede)}</p>
        <form class="search-form" action="${esc(i.action)}" method="GET">
          <input type="text" name="q" placeholder="${esc(i.placeholder)}" aria-label="${esc(i.aria)}">
          <button type="submit">${esc(i.button)}</button>
        </form>
      </div>
    </section>${i.browseHtml}`;
}

const NETWORK_TEXT: Record<V2Lang, { title: string; description: string; lede: string; none: string; search: string }> = {
  no: {
    title: "Markedsnettverk i Norge",
    description: "Matnettverk som Bondens marked: finn lokallagene og markedene i hele landet.",
    lede: "Matnettverk som samler flere produsenter, som Bondens marked. Velg et nettverk for å se lokallagene og markedene.",
    none: "Ingen markedsnettverk er registrert ennå.",
    search: "Søk etter mat",
  },
  en: {
    title: "Norwegian market networks",
    description: "Food networks such as Bondens marked: find the local chapters and markets across Norway.",
    lede: "Food networks that gather several producers, such as Bondens marked. Choose a network to see its local chapters and markets.",
    none: "No market networks are registered yet.",
    search: "Search for food",
  },
};

/** The page's words, for the new look (rfb-sider-v2.ts), Norwegian only. */
export const markedsnettverkWords = () => NETWORK_TEXT.no;

export function markedsnettverkMeta(lang: V2Lang): { title: string; description: string } {
  return { title: NETWORK_TEXT[lang].title, description: NETWORK_TEXT[lang].description };
}

export function renderMarkedsnettverk(i: { lang: V2Lang; cardsHtml: string; searchHref: string }): string {
  const N = NETWORK_TEXT[i.lang];
  return `
    <article class="v2-page v2-page-wide" data-v2="markedsnettverk">
      <h1>${esc(N.title)}</h1>
      <p class="v2-lede">${esc(N.lede)}</p>
      ${i.cardsHtml || `<p>${esc(N.none)}</p>`}
      <div class="v2-actions"><a class="btn-s" href="${esc(i.searchHref)}">${esc(N.search)}</a></div>
    </article>`;
}
