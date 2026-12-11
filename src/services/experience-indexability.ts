// ─── Experience indexability: one rule for robots meta, X-Robots-Tag, sitemap ─
// dev-request 2026-10-16-opplevagent-indekserbarhet-og-strukturdata, E1-S1.
//
// Measured live 2026-10-16: 145 of 556 published /opplevelse/<slug> pages had
// no description. They rendered the «Detaljert beskrivelse publiseres
// fortløpende» placeholder, yet carried a hardcoded `index, follow` and were
// listed in sitemap.xml. The page, its headers and the sitemap each decided
// on their own, so they could disagree.
//
// The rule that replaces that lives here, and all three read it:
//   - A page is indexable iff the detail page renders a real description —
//     non-blank and not isJunkDescription(). That is the detail page's own
//     render guard, so the placeholder shows exactly when the page is not
//     indexable. A faktalinje (the short generated-facts tier) is a real
//     description and counts.
//   - A non-indexable page answers 200 with `noindex, follow` in both the
//     robots meta and X-Robots-Tag, and is left out of sitemap.xml. It stays
//     published and linked (Daniel's scope choice 2026-09-18, alt. C: noindex
//     is not unpublishing). Once a description lands, the row's updated_at
//     moves and the page is indexable again — no state is kept here.
//   - Kill switch OPPLEVAGENT_PLACEHOLDER_NOINDEX, read per call like
//     isOpplevagentLangSwitcherEnabled(): anything but "false" = on. With
//     "false" every page is `index, follow` and listed, as before.
//
// Everything here is pure. The sitemap gets each row's description from
// listPublishedExperienceSlugs() (experience-store.ts), behind the publish gate.
// The aggregate pages below (combo, /kommune, /tilbyder) count their indexable
// rows with shouldNoindexExperience() in experience-store.ts, in memory, since
// isJunkDescription() has no SQL form.

import { isJunkDescription } from "./description-quality";

/** robots meta / X-Robots-Tag value for a page that must not be indexed. */
export const NOINDEX_FOLLOW = "noindex, follow";

/** Kill switch for the placeholder noindex. On unless the env says "false". */
export function isPlaceholderNoindexEnabled(): boolean {
  return process.env.OPPLEVAGENT_PLACEHOLDER_NOINDEX !== "false";
}

/**
 * The description the detail page may render, unchanged, or "" when it must
 * show the placeholder instead (missing, blank, or junk per
 * isJunkDescription()).
 */
export function renderableExperienceDescription(description: string | null | undefined): string {
  const text = description ? String(description) : "";
  if (!text.trim() || isJunkDescription(text)) return "";
  return text;
}

/** True when the experience has a real description to rank on. */
export function isExperienceIndexable(row: { description?: string | null }): boolean {
  return renderableExperienceDescription(row.description) !== "";
}

/**
 * The verdict the detail page, its X-Robots-Tag header and the sitemap all
 * use: true = `noindex, follow` and not listed. Combines the kill switch with
 * isExperienceIndexable().
 */
export function shouldNoindexExperience(row: { description?: string | null }): boolean {
  return isPlaceholderNoindexEnabled() && !isExperienceIndexable(row);
}

// ─── Combo pages: one gate for /kategori/:category/:kommune and the sitemap ──
// dev-request 2026-10-16-opplevagent-stedssider-kvalitet, E4-S1.
//
// Measured live 2026-10-16: the sitemap listed 345 combo pages, and 15 of a
// sample of 25 showed exactly one experience. The ≥2-real-facts rule counts
// total > 0 and providerCount > 0, which are nearly always both true, so one
// experience got through. The route and the sitemap also each carried their
// own copy of that rule.
//
// The rule that replaces both copies lives here:
//   - A cell is indexable iff it has at least produktByMinExperiences()
//     INDEXABLE experiences (shouldNoindexExperience() false) AND at least 2
//     real facts — the same three facts buildProduktByFaqJsonLd()/
//     buildProduktByAnswerFirstOpening() count (experiences, providers, a
//     stated price ≥ 0), so a cell that passes always gets its answer-first
//     opening and its FAQ. dev-request 2026-10-17-integrasjonstest-
//     oppfolging, IDX-1: the threshold used to count every published row,
//     so /kategori/mat_drikke/Bergen was listed and indexed with 3
//     experiences that were all noindex placeholders. The facts stay over
//     every published row, because the page lists and states all of them.
//   - The route serves an indexable cell. A cell with ≥1 experience that is
//     not indexable answers 301 to /kommune/<kommune> (same experiences,
//     richer page); an empty cell stays 404. The sitemap lists exactly the
//     indexable cells, and /kommune/<kommune> links exactly those.
//   - The threshold is PRODUKT_BY_MIN_EXPERIENCES unless
//     OPPLEVAGENT_COMBO_MIN_EXPERIENCES holds a whole number ≥ 1, read per
//     call (no restart). "1" gives back the pre-E4-S1 behaviour (the fact
//     rule alone), except that a cell still needs one indexable experience;
//     OPPLEVAGENT_PLACEHOLDER_NOINDEX="false" counts placeholders again
//     (IDX-1). Anything else falls back to the default. The route reads it
//     per request; the sitemap per build, so after the sitemap cache TTL.

/** Default minimum number of indexable published experiences a combo page
 *  needs. */
export const PRODUKT_BY_MIN_EXPERIENCES = 2;

/** The three real facts of a combo cell, over every published row in it —
 *  what the page states and what the produkt×by FAQ builders gate on. */
export type ProduktByCellFacts = {
  total: number;
  providerCount: number;
  minPriceFrom: number | null;
};

/** What a combo cell is judged on — getProduktByStats() and
 *  listProduktByCombos() rows both carry it. `indexableTotal` is how many of
 *  the `total` published experiences are indexable (shouldNoindexExperience()
 *  false); the threshold applies to it. */
export type ProduktByCellStats = ProduktByCellFacts & { indexableTotal: number };

/** The combo threshold in force: OPPLEVAGENT_COMBO_MIN_EXPERIENCES when it is
 *  a whole number ≥ 1, else PRODUKT_BY_MIN_EXPERIENCES. Read per call. */
export function produktByMinExperiences(): number {
  const raw = (process.env.OPPLEVAGENT_COMBO_MIN_EXPERIENCES ?? "").trim();
  if (!/^\d+$/.test(raw)) return PRODUKT_BY_MIN_EXPERIENCES;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : PRODUKT_BY_MIN_EXPERIENCES;
}

/** How many of the three real facts (experiences, providers, a stated price
 *  ≥ 0) a combo cell has — the count the produkt×by FAQ builders gate on. */
export function countProduktByRealFacts(stats: ProduktByCellFacts): number {
  return (
    (stats.total > 0 ? 1 : 0) +
    (stats.providerCount > 0 ? 1 : 0) +
    (stats.minPriceFrom !== null && stats.minPriceFrom >= 0 ? 1 : 0)
  );
}

/**
 * The verdict the /kategori/:category/:kommune route, the sitemap and the
 * /kommune category chips all use: true = serve, list and link the combo
 * page; false = never list or link it (the route redirects or 404s).
 */
export function isProduktByCellIndexable(stats: ProduktByCellStats): boolean {
  return stats.indexableTotal >= produktByMinExperiences() && countProduktByRealFacts(stats) >= 2;
}

// ─── Aggregate pages: /kommune/:kommune and /tilbyder/:provider ─────────────
// dev-request 2026-10-17-integrasjonstest-oppfolging, IDX-2.
//
// Measured live 2026-10-17: /kommune/Flakstad, /kommune/Averøy and three
// /tilbyder/ pages answered `index, follow` and were in sitemap.xml although
// every experience they list is a noindex placeholder — 0 indexable
// experiences. The rule for such a page, in the spirit of E1-S1:
//   - It answers 200 with `noindex, follow` in the robots meta and the
//     X-Robots-Tag header, and is left out of sitemap.xml. It stays
//     published and linked, like the placeholder pages it lists.
//   - Once one of its experiences gets a real description it is indexable
//     again, with no state kept here.
//   - OPPLEVAGENT_PLACEHOLDER_NOINDEX="false" turns this off with the
//     placeholder noindex itself (the count then includes every row).

/**
 * The verdict a /kommune or /tilbyder page, its X-Robots-Tag header and the
 * sitemap use, from the number of indexable experiences the page lists:
 * true = `noindex, follow` and not listed.
 */
export function shouldNoindexAggregatePage(indexableCount: number): boolean {
  return isPlaceholderNoindexEnabled() && indexableCount < 1;
}

// ─── Translated (/en) detail pages: indexable only when really translated ────
// dev-request 2026-10-16-opplevagent-indekserbarhet-og-strukturdata, E3 slice
// S4. With OPPLEVAGENT_LANG_SWITCHER_ENABLED on, /en/opplevelse/<slug> and
// /en/kategori/gardssalg/produsent/<slug> exist for every row, but a row with
// no published translation would show Norwegian text under an English URL (a
// thin duplicate). The rule, read by the page, its hreflang block and the
// sitemap alike:
//   - experience: a published translated title AND description; the
//     translated description must also pass isExperienceIndexable().
//   - producer: the published translated about_text (the producer's name is
//     not translated); it must pass the same description rule.
// The completeness part is NOT behind OPPLEVAGENT_PLACEHOLDER_NOINDEX (that
// kill switch is for placeholders); only the description-quality part is.

/** Fields a translated experience page needs, all published. */
export const EN_EXPERIENCE_REQUIRED_FIELDS = ["title", "description"];
/** Fields a translated producer page needs, all published. */
export const EN_PRODUCER_REQUIRED_FIELDS = ["about_text"];

function hasText(v: string | null | undefined): boolean {
  return !!(v && String(v).trim());
}

/** True when the translated experience (published fields by name) may be indexed. */
export function isTranslatedExperienceIndexable(tr: Record<string, string>): boolean {
  return hasText(tr.title) && hasText(tr.description) && !shouldNoindexExperience({ description: tr.description });
}

/** True when the translated producer profile may be indexed. */
export function isTranslatedProducerIndexable(tr: Record<string, string>): boolean {
  return hasText(tr.about_text) && !shouldNoindexExperience({ description: tr.about_text });
}
