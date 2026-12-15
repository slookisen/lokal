// ─── slik-rangerer-vi.ts — the public page «Slik rangerer vi» ───────────────
// A2A dev-request 2026-12-15-produsentloftet-p1-loftet-og-tekstene (P1-2),
// text T7 in marketing-drafts/2026-12-15-produsentloftet-tekstutkast.md.
// GET /slik-rangerer-vi on rettfrabonden.com (+ /en/…, registered in seo.ts)
// and on opplevagent.no (registered in experiences-seo.ts), only while
// PRODUSENTLOFTET_ENABLED is on.
//
// The page is a public claim about how results are ordered, so every sentence
// must stay TRUE to what the code does:
//
//   Rett fra Bonden
//   - Every search surface (the /sok page, the REST search, MCP and A2A) calls
//     MarketplaceRegistry.discover(), so people and AI assistants get the same
//     order. What an owner hides from AI assistants is a visibility choice,
//     not an ordering one.
//   - discover() orders by calculateRelevance(): category 0.25, product 0.25,
//     tags 0.15, skills 0.10, distance 0.15 (only with a place), then
//     0.05 × trust score and 0.05 for «Verifisert av eier». The last two are
//     at most 0.10 of a score capped at 1.0: «inntil en tidel».
//   - A producer whose product list names the product asked for comes before
//     one that only carries the category. A name match comes first, the
//     nearest first when a place is given.
//   - Lists without a search (getActiveAgents) are ordered by trust_score,
//     then newest first. The trust score (trust-score-service.ts) is the
//     weighted sum TRUST_SCORE_WEIGHTS; the page prints those weights from the
//     constant itself.
//   - The shopping list and the offers search order by distance
//     (catalog-offers.ts), as /kjopsvilkar already says.
//
//   Opplevagent
//   - Experiences (queryDiscoverExperiences): the text match first (more of
//     the words, then a match in the title), then the data confidence, then
//     whether the row has a price and a booking link, then the title. With a
//     place: the nearest first. The category lists (CARD_ORDER): confidence,
//     then the title.
//   - Producers with farm sale (listGardssalgProviders /
//     searchGardssalgProviders): by name; an exact name first when searching;
//     the nearest first with a place. Whether the owner has taken over the
//     profile does not move it.
//
//   Both: no payment value is read by any of this code, and the platform sells
//   no advertising.
//
// slik-rangerer-vi.test.ts reads the ordering code and compares it with
// RANKING_CODE_DOCUMENTED below. A change in the ordering fails that test
// until this page (and the snapshot) is updated; changed wording needs
// Daniel's approval again.

import { localizedPath, Lang } from "../i18n/t";
import { TRUST_SCORE_WEIGHTS } from "../services/trust-score-service";
import { FOR_PRODUSENTER_PATH, isForProdusenterPageEnabled } from "./rfb-for-produsenter-anchors";

export { SLIK_RANGERER_VI_PATH } from "../services/produsentloftet";
export const SLIK_RANGERER_VI_LAST_UPDATED = { no: "15. desember 2026", en: "15 December 2026" } as const;

function esc(text: string | number): string {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const pct = (w: number): string => `${Math.round(w * 100)}`;

/** Title and meta description, per site and language. */
export function slikRangererViMeta(site: "rfb" | "opplevagent", lang: Lang): { title: string; description: string } {
  if (site === "opplevagent") {
    return {
      title: "Slik rangerer vi",
      description: "Slik sorterer Opplevagent treffene: etter hva du søker på og hvor du er. Ingen kan betale for plass, og vi selger ikke annonser.",
    };
  }
  return lang === "en"
    ? {
        title: "How we rank | Rett fra Bonden",
        description: "How Rett fra Bonden orders results: by how well they match your search and how near they are. Nobody can pay for a place, and we sell no advertising.",
      }
    : {
        title: "Slik rangerer vi | Rett fra Bonden",
        description: "Slik sorterer Rett fra Bonden treffene: etter hvor godt de passer til søket ditt og hvor nær de er. Ingen kan betale for plass, og vi selger ikke annonser.",
      };
}

/** The trust-score weights as list items, printed from TRUST_SCORE_WEIGHTS so the page cannot drift from the formula. */
function trustWeightItems(lang: "no" | "en"): string {
  const w = TRUST_SCORE_WEIGHTS;
  const rows: Array<[number, string]> = lang === "en"
    ? [
        [w.verification, "the owner has taken over the profile"],
        [w.completeness, "the profile is filled in, among other things address, opening hours, products, contact details and a description"],
        [w.freshness, "something has happened on the profile recently"],
        [w.interaction, "how often the profile is found, contacted and chosen, and orders that have been picked up"],
        [w.community, "the same value for everyone today (reserved for our own reviews, which we do not collect yet)"],
      ]
    : [
        [w.verification, "eieren har tatt over profilen"],
        [w.completeness, "profilen er fylt ut, blant annet med adresse, åpningstider, varer, kontaktinfo og beskrivelse"],
        [w.freshness, "det har skjedd noe på profilen nylig"],
        [w.interaction, "hvor ofte profilen blir funnet, kontaktet og valgt, og bestillinger som er hentet"],
        [w.community, "samme verdi for alle i dag (satt av til egne omtaler, som vi ikke samler inn ennå)"],
      ];
  return rows.map(([weight, text]) => `<li data-trust-weight="${pct(weight)}"><strong>${pct(weight)}&nbsp;%</strong>: ${esc(text)}</li>`).join("\n      ");
}

/** Rett fra Bonden's page body (inside seo.ts's shell(), PERSONVERN_CSS classes). */
export function renderSlikRangererViRfb(lang: Lang, env: NodeJS.ProcessEnv = process.env): string {
  const en = lang === "en";
  const terms = localizedPath("/kjopsvilkar", lang);
  const producers = isForProdusenterPageEnabled(env)
    ? localizedPath(FOR_PRODUSENTER_PATH, lang)
    : "/selger";
  if (en) {
    return `
  <section class="pv-hero">
    <h1>How we rank</h1>
    <p>Nobody can pay for a place. We sell no advertising, and we do not charge for being listed.</p>
  </section>

  <section class="pv-sec" data-page="slik-rangerer-vi">
    <h2 id="search">When you search</h2>
    <p>Results are ordered by how well they match what you wrote: category, products and keywords. If you give a place, distance counts.</p>
    <p>Producers who have listed the product you ask for come before those who are only in the right category. If you search for a producer by name, that producer comes first.</p>
    <p>A small part of the order, up to one tenth, comes from the profile itself: whether the owner has taken it over, and how complete and active it is.</p>

    <h2 id="lists">In lists without a search</h2>
    <p>Profiles that the owner has taken over, filled in and keeps up to date come first. It also counts how often the profile is found, contacted and chosen, and whether orders have been picked up. If two profiles are otherwise equal, the newest comes first.</p>
    <p>This is how the order in the lists is weighted:</p>
    <ul>
      ${trustWeightItems("en")}
    </ul>

    <h2 id="offers">Shopping list and offers</h2>
    <p>In the shopping list and the offers search, offers are ordered by distance from the place you give. See the <a href="${terms}">terms of purchase</a>.</p>

    <h2 id="ai">AI assistants</h2>
    <p>AI assistants get the results ordered in the same way as the website. What the assistant chooses to show you, it decides itself.</p>

    <h2 id="equal">The same for everyone</h2>
    <p>All producers get the same tools, whatever their size. We try new tools with a few producers first, before everyone gets them. Taking over your profile is free. <a href="${producers}">For producers</a>.</p>

    <p class="pv-updated">Last updated: ${SLIK_RANGERER_VI_LAST_UPDATED.en}</p>
  </section>`;
  }
  return `
  <section class="pv-hero">
    <h1>Slik rangerer vi</h1>
    <p>Ingen kan betale for plass. Vi selger ikke annonser, og vi tar ikke betalt for å stå oppført.</p>
  </section>

  <section class="pv-sec" data-page="slik-rangerer-vi">
    <h2 id="sok">Når du søker</h2>
    <p>Treffene sorteres etter hvor godt de passer til det du skrev: kategori, varer og stikkord. Oppgir du et sted, teller avstanden.</p>
    <p>Produsenter som har lagt inn varen du spør om, kommer foran dem som bare står i riktig kategori. Søker du på navnet til en produsent, kommer den først.</p>
    <p>En liten del av rekkefølgen, inntil en tidel, kommer fra profilen selv: om eieren har tatt den over, og hvor utfylt og aktiv den er.</p>

    <h2 id="lister">I lister uten søk</h2>
    <p>Profiler som eieren har tatt over, fylt ut og holder oppdatert, kommer først. Det teller også hvor ofte profilen blir funnet, kontaktet og valgt, og om bestillinger er hentet. Er to profiler ellers like, kommer den nyeste først.</p>
    <p>Slik er rekkefølgen i listene vektet:</p>
    <ul>
      ${trustWeightItems("no")}
    </ul>

    <h2 id="tilbud">Handleliste og tilbud</h2>
    <p>I handlelisten og tilbudssøket sorteres tilbudene etter avstand fra stedet du oppgir. Se <a href="${terms}">kjøpsvilkårene</a>.</p>

    <h2 id="ai">AI-assistenter</h2>
    <p>AI-assistenter får treffene sortert på samme måte som nettsiden. Hva assistenten velger å vise deg, bestemmer den selv.</p>

    <h2 id="likt">Likt for alle</h2>
    <p>Alle produsenter får de samme verktøyene, uansett størrelse. Nye verktøy prøver vi først ut med noen få produsenter, før alle får dem. Det er gratis å ta over profilen. <a href="${producers}">For produsenter</a>.</p>

    <p class="pv-updated">Sist oppdatert: ${SLIK_RANGERER_VI_LAST_UPDATED.no}</p>
  </section>`;
}

/** Opplevagent's page body (inside experiences-seo.ts's legalPage()). Norwegian only, like /for-tilbydere. */
export function renderSlikRangererViOpplevagent(): string {
  return `<div data-page="slik-rangerer-vi">
<h1>Slik rangerer vi</h1>
<p>Ingen kan betale for plass. Vi selger ikke annonser, og vi tar ikke betalt for å stå oppført.</p>
<h2 id="sok">Når du søker etter opplevelser</h2>
<p>Treffene sorteres etter hvor godt de passer til det du skrev, og treff i tittelen kommer først. Oppgir du et sted, kommer de nærmeste først.</p>
<p>Er treffene ellers like, kommer de vi er sikrest på opplysningene til, først, og deretter de som har både pris og lenke til bestilling. Til slutt sorteres de alfabetisk.</p>
<h2 id="lister">I lister uten søk</h2>
<p>Opplevelsene vi er sikrest på opplysningene til, kommer først. Deretter sorteres de alfabetisk.</p>
<h2 id="gardssalg">Gårdssalg og besøk hos produsenter</h2>
<p>Lista er alfabetisk. Søker du på et navn, kommer den som heter akkurat det, først. Oppgir du et sted, kommer de nærmeste først.</p>
<h2 id="ai">AI-assistenter</h2>
<p>AI-assistenter får treffene sortert på samme måte som nettsiden. Hva assistenten velger å vise deg, bestemmer den selv.</p>
<h2 id="likt">Likt for alle</h2>
<p>Produsenter med gårdssalg og besøk kan ta over profilen sin gratis, og de får de samme verktøyene uansett størrelse. <a href="/for-tilbydere">For tilbydere</a>.</p>
<p><strong>Sist oppdatert:</strong> ${SLIK_RANGERER_VI_LAST_UPDATED.no}</p>
</div>`;
}

// ─── The ordering code this page describes ──────────────────────────────────
// slik-rangerer-vi.test.ts extracts these statements from the source files and
// compares them with this snapshot, whitespace-normalised. When the test
// fails, the ordering has changed: read the new code, correct the text above
// where it no longer holds (new wording goes to Daniel), and only then update
// the snapshot.

export const RANKING_CODE_DOCUMENTED = {
  /** services/marketplace-registry.ts calculateRelevance(): every `score +=`. */
  rfbRelevanceTerms: [
    "score += 0.25 * (matches.length / query.categories.length);",
    "score += 0.1;",
    "score += 0.25 * productScore;",
    "score += 0.15 * (matches.length / query.tags.length);",
    "score += 0.1 * (matches.length / query.skills.length);",
    "score += 0.15 * distScore;",
    "score += 0.05 * agent.trustScore;",
    "score += 0.05;",
  ],
  /** services/marketplace-registry.ts discover(): every sort (a multi-line comparator by its first line). */
  rfbDiscoverSorts: [
    "fuzzyRows.sort((a, b) => {",
    "results.sort((a, b) => b.relevanceScore - a.relevanceScore);",
    "results.sort((a, b) => documented(b) - documented(a));",
    "results.sort((a, b) => Number(m(b).listed) - Number(m(a).listed) || m(b).terms - m(a).terms || m(b).best - m(a).best);",
    "results.sort((a, b) => (createdMs.get(b.agent.id) ?? 0) - (createdMs.get(a.agent.id) ?? 0));",
  ],
  /** services/marketplace-registry.ts buildNameMatchResults(): the comparator for name matches (score, then nearest). */
  rfbNameMatchSort: [
    "results.sort((a, b) => {",
    "if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;",
    "const da = rankDistance.get(a.agent.id) ?? Infinity;",
    "const db = rankDistance.get(b.agent.id) ?? Infinity;",
    "return da - db;",
    "});",
  ],
  /** services/marketplace-registry.ts getActiveAgents(): the ORDER BY of every list query. */
  rfbListOrderBy: [
    "ORDER BY trust_score DESC, created_at DESC, rowid ASC",
    "ORDER BY trust_score DESC, created_at DESC, rowid ASC",
    "ORDER BY trust_score DESC, created_at DESC, rowid ASC",
  ],
  /** services/catalog-offers.ts: every sort (offers by distance; the product index by name). */
  rfbOfferSorts: [
    "const offerRows = [...bestOffer.values()].sort(byDistance).slice(0, limit);",
    ".sort(byDistance)",
    ".sort((a, b) => a.product_name.trim().localeCompare(b.product_name.trim(), \"nb\") || a.product_id.localeCompare(b.product_id))",
  ],
  /** services/trust-score-service.ts WEIGHTS. */
  trustWeights: { verification: 0.30, completeness: 0.20, freshness: 0.20, interaction: 0.20, community: 0.10 },
  /**
   * services/marketplace-registry.ts recalculateTrustScore(): an older writer
   * of the same trust_score column, still called when a conversation is
   * completed (conversation-service.ts). Verification, completed contacts,
   * volume and repeat buyers: the same kinds of signal as the page names.
   */
  rfbLegacyTrustTerms: [
    "score += 0.15;",
    "score += 0.15 * completionRate;",
    "score += 0.10 * volumeScore;",
    "score += 0.10 * loyaltyScore;",
  ],
  /** services/experience-store.ts: the ordering constants and the discover query's ORDER BY. */
  oaOrder: {
    cardOrder: "ORDER BY CASE e.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, e.title ASC",
    dataCompleteOrder: "((e.price_from IS NOT NULL) + (NULLIF(TRIM(e.booking_url), '') IS NOT NULL)) DESC",
    discoverOrderBy: "ORDER BY ${textOrderSql}CASE e.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, ${DISCOVER_DATA_COMPLETE_ORDER}, e.title ASC",
  },
  /** services/experience-store.ts queryDiscoverExperiences(): the sorts after the SQL. */
  oaDiscoverSorts: [
    "results.sort((a, b) => a.distance_km - b.distance_km);",
    "results.sort((a, b) => (createdDay.get(b.id) ?? 0) - (createdDay.get(a.id) ?? 0));",
  ],
  /** services/experience-store.ts listGardssalgProviders() + searchGardssalgProviders(): ORDER BY and sorts. */
  oaGardssalgOrder: [
    "ORDER BY navn",
    "ORDER BY navn",
    ".sort((a, b) => a.rank - b.rank || a.i - b.i);",
    "withDistance.sort((a, b) => a.distance_km - b.distance_km);",
  ],
} as const;
