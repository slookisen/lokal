/**
 * produsentguider.ts — «Produsentløftet» P5-4 (A2A dev-request
 * 2026-12-15-produsentloftet-p5-ai-flatene-svarer-produsenter): the guides
 * that answer a producer who asks «how do I get found by AI assistants?».
 *
 * Three on Rett fra Bonden and one on Opplevagent (titles: T15 in A2A
 * marketing-drafts/2026-12-15-produsentloftet-tekstutkast.md). Behind
 * PRODUSENTGUIDER_ENABLED (default off): the routes answer as before the
 * guides existed, and nothing links to them, lists them in a sitemap or names
 * them in /llms.txt.
 *
 * The text is in guide-texts (./produsentguider-tekster.ts) and was written
 * during the build. It is NOT approved: Daniel reads it before the switch
 * goes on. The rules it keeps (the draft's «Regler for alle tekstene»):
 *   - the first two sentences answer the question in the title;
 *   - no promise of placement, customers or sales;
 *   - «hentet» about the number «Med i AI-søk», never «anbefalt» or «vist»;
 *   - none of the words «MCP», «A2A», «protokoll», «agent-kort»;
 *   - every guide links to «Sjekk om du står oppført».
 * The test (produsentloftet-p5.test.ts) holds each rule, and holds the facts
 * the guides state against the code they describe.
 *
 * Norwegian only for now (the texts are not approved yet; English for the
 * Rett fra Bonden guides is Daniel's choice). The readers are Norwegian
 * producers. An English address (/en/<guide>) answers with a redirect to the
 * Norwegian one.
 */

import { isProdusentguiderEnabled } from "../services/produsent-ai-flater";
import { publishedDateText, PRODUSENTGUIDER_OPPDATERT_ENV } from "../services/produsentloftet";
import { PRODUSENT_GUIDE_UTM } from "../config/produsentguide-paths";
import { PRODUSENT_GUIDE_TEXTS } from "./produsentguider-tekster";

export type GuideSite = "rfb" | "opplevagent";

/** What a guide's text may point to. Built per request from the site's own addresses. */
export interface GuideLinks {
  /** «Sjekk om du står oppført», marked with the guide's key so the visit can be counted (AK6). */
  check: string;
  /** «For produsenter» / «For tilbydere». "" when that page is switched off. */
  about: string;
  /** The other guides on the same site, by key. */
  guide: Record<string, string>;
}

export interface GuideSection {
  heading: string;
  /** Trusted HTML written in the texts file; values from outside never reach it. */
  html: (links: GuideLinks) => string;
}

export interface ProdusentGuide {
  key: string;
  site: GuideSite;
  /** Site-relative path, one level, as /guide-mat-ai. */
  path: string;
  /** utm_campaign on the guide's links to the check page (config/produsentguide-paths.ts). */
  ref: string;
  /** T15, word for word. */
  title: string;
  metaDescription: string;
  /** The two sentences that answer the question in the title. Plain text. */
  lede: [string, string];
  sections: GuideSection[];
  /** Plain text; shown on the page and emitted as FAQPage structured data. */
  faq: Array<{ q: string; a: string }>;
  /** Label on the button to the check page. */
  checkLabel: string;
}

export const PRODUSENT_GUIDES: readonly ProdusentGuide[] = PRODUSENT_GUIDE_TEXTS;
/** The day the text of the guides was last changed. */
export const PRODUSENT_GUIDES_TEXT_DATE = "2026-12-16";
/** «Sist oppdatert»: the day the flag was turned on when PRODUSENTGUIDER_OPPDATERT says it, else the day the text was last changed. Same rule as «Slik rangerer vi». */
export function produsentGuidesLastUpdated(env: NodeJS.ProcessEnv = process.env): string {
  return publishedDateText(PRODUSENTGUIDER_OPPDATERT_ENV, PRODUSENT_GUIDES_TEXT_DATE, env).no;
}

export function guidesFor(site: GuideSite): ProdusentGuide[] {
  return PRODUSENT_GUIDES.filter((g) => g.site === site);
}

export function guideByPath(site: GuideSite, path: string): ProdusentGuide | undefined {
  return PRODUSENT_GUIDES.find((g) => g.site === site && g.path === path);
}

/** The guide paths of a site, for the router. Always the full list: the handler checks the switch. */
export function guidePaths(site: GuideSite): string[] {
  return guidesFor(site).map((g) => g.path);
}

/** The paths the sitemap lists: every guide while PRODUSENTGUIDER_ENABLED is on, none while it is off. */
export function guideSitemapPaths(site: GuideSite, env: NodeJS.ProcessEnv = process.env): string[] {
  return isProdusentguiderEnabled(env) ? guidePaths(site) : [];
}

function esc(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CHECK_PATH: Record<GuideSite, string> = {
  rfb: "/selger",
  opplevagent: "/for-tilbydere/finn",
};
const ABOUT_PATH: Record<GuideSite, string> = {
  rfb: "/for-produsenter",
  opplevagent: "/for-tilbydere",
};

/**
 * The check page, marked as reached from this guide:
 * /selger?utm_source=produsentguide&utm_medium=guide&utm_campaign=<key>#findSection
 * on Rett fra Bonden. The page-view log keeps the three utm values (and
 * nothing about who), so GET /admin/analytics/utm shows the visits per guide.
 * Already HTML-escaped: the value goes straight into an href.
 */
export function guideCheckHref(guide: ProdusentGuide): string {
  const q = `utm_source=${PRODUSENT_GUIDE_UTM.source}&amp;utm_medium=${PRODUSENT_GUIDE_UTM.medium}&amp;utm_campaign=${encodeURIComponent(guide.ref)}`;
  const base = `${CHECK_PATH[guide.site]}?${q}`;
  return guide.site === "rfb" ? `${base}#findSection` : base;
}

export function guideLinks(guide: ProdusentGuide, opts: { aboutPage: boolean }): GuideLinks {
  const others: Record<string, string> = {};
  for (const g of guidesFor(guide.site)) others[g.key] = g.path;
  return {
    check: guideCheckHref(guide),
    about: opts.aboutPage ? ABOUT_PATH[guide.site] : "",
    guide: others,
  };
}

/** FAQPage structured data: the guide's questions and answers, in order. */
export function guideFaqJsonLd(guide: ProdusentGuide, url: string): {
  "@context": string; "@type": string; "@id": string;
  mainEntity: Array<{ "@type": string; name: string; acceptedAnswer: { "@type": string; text: string } }>;
} {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "@id": `${url}#faq`,
    mainEntity: guide.faq.map(({ q, a }) => ({
      "@type": "Question",
      name: q,
      acceptedAnswer: { "@type": "Answer", text: a },
    })),
  };
}

/**
 * The page's content, between the site's header and footer. `layout` picks
 * the site's own page styles: "gma" on Rett fra Bonden (GUIDE_MAT_AI_CSS, as
 * /guide-mat-ai) and "ft" on Opplevagent (the «For tilbydere» page shell).
 */
export function renderGuideContent(
  guide: ProdusentGuide,
  opts: { layout: "gma" | "ft"; aboutPage: boolean },
): string {
  const { layout } = opts;
  const links = guideLinks(guide, { aboutPage: opts.aboutPage });
  // links.check is already escaped (guideCheckHref).
  const cta = `<p class="pg-cta"><a class="pg-btn" href="${links.check}">${esc(guide.checkLabel)}</a></p>`;
  const sections = guide.sections
    .map((s) => `
    <h2>${esc(s.heading)}</h2>
    ${s.html(links)}`)
    .join("");
  const faq = guide.faq
    .map((qa) => `<div class="pg-faq-item"><h3>${esc(qa.q)}</h3><p>${esc(qa.a)}</p></div>`)
    .join("");
  const others = guidesFor(guide.site).filter((g) => g.key !== guide.key);
  const more = others.length
    ? `
    <h2>Flere guider</h2>
    <ul class="pg-list">${others.map((g) => `<li><a href="${esc(g.path)}">${esc(g.title)}</a></li>`).join("")}</ul>`
    : "";
  const about = links.about
    ? `
    <p class="pg-about"><a href="${esc(links.about)}">${guide.site === "rfb" ? "Slik fungerer Rett fra Bonden for produsenter" : "For tilbydere på Opplevagent"}</a></p>`
    : "";
  const lede = `${esc(guide.lede[0])} ${esc(guide.lede[1])}`;
  const hero = layout === "gma"
    ? `
  <section class="gma-hero">
    <h1>${esc(guide.title)}</h1>
    <p>${lede}</p>
  </section>`
    : `
  <nav class="breadcrumb" aria-label="Brødsmulesti"><a href="/">Forsiden</a> · <a href="/for-tilbydere">For tilbydere</a> · Guide</nav>
  <header class="head ft-hero">
    <h1>${esc(guide.title)}</h1>
    <p class="lede">${lede}</p>
  </header>`;
  return `${hero}

  <section class="${layout === "gma" ? "gma-sec" : "ft-section"} pg-guide" data-guide="${esc(guide.key)}">
    ${cta}${sections}
    ${cta}

    <h2>Spørsmål og svar</h2>
    <div class="pg-faq">${faq}</div>${more}${about}
    <p class="pg-updated">Sist oppdatert ${produsentGuidesLastUpdated()}.</p>
  </section>`;
}

/** The few styles the guides add to the site's own page styles. */
export function guideCss(layout: "gma" | "ft"): string {
  const accent = layout === "gma" ? "var(--green-700)" : "var(--fjord-700, #0c7264)";
  const text = layout === "gma" ? "var(--g700)" : "var(--ink, #18130d)";
  return `
  .pg-guide h2 { margin-top: 30px; }
  .pg-guide ul, .pg-guide ol { margin: 0 0 16px 22px; color: ${text}; line-height: 1.7; }
  .pg-guide li { margin-bottom: 8px; font-size: 1rem; }
  .pg-guide .pg-list { list-style: disc; }
  .pg-cta { margin: 6px 0 4px; }
  .pg-btn { display: inline-block; padding: 12px 22px; background: ${accent}; color: #fff; border-radius: 10px; font-weight: 600; text-decoration: none; }
  .pg-btn:hover { opacity: .92; }
  .pg-btn:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
  .pg-faq { margin-top: 6px; }
  .pg-faq-item { margin-bottom: 18px; }
  .pg-faq-item h3 { font-size: 1rem; font-weight: 700; margin-bottom: 6px; }
  .pg-faq-item p { margin: 0; }
  .pg-updated { font-size: .85rem; margin-top: 28px; }
  @media (max-width: 480px) { .pg-btn { display: block; text-align: center; } }
`;
}

/**
 * The guides as lines for /llms.txt: one «- [title](address)» per guide. ""
 * while PRODUSENTGUIDER_ENABLED is off.
 */
export function guideLlmsLines(site: GuideSite, baseUrl: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isProdusentguiderEnabled(env)) return "";
  return guidesFor(site).map((g) => `- [${g.title}](${baseUrl}${g.path})`).join("\n");
}

/**
 * The guides as a block of links for «For produsenter» / «For tilbydere».
 * "" while PRODUSENTGUIDER_ENABLED is off, so the page is byte-identical.
 */
export function guideLinksBlock(
  site: GuideSite,
  opts: { headingTag?: "h2" | "h3"; lang?: "no" | "en"; className?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!isProdusentguiderEnabled(env)) return "";
  const tag = opts.headingTag || "h2";
  const en = opts.lang === "en";
  const items = guidesFor(site)
    .map((g) => `<li><a href="${esc(g.path)}"${en ? ' hreflang="nb" lang="nb"' : ""}>${esc(g.title)}</a></li>`)
    .join("");
  return `
    <aside class="${esc(opts.className || "pg-links")}" data-produsentguider="${site}" aria-labelledby="pg-links-h">
      <${tag} id="pg-links-h">${en ? "Guides (in Norwegian)" : "Guider"}</${tag}>
      <ul style="margin:0 0 24px 22px;padding:0;list-style:disc">${items}</ul>
    </aside>`;
}
