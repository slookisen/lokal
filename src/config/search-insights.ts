// ─── Search insights: Search Console per query and page ─────────────────────
// A2A dev-request 2026-12-24-sokeinnsikt-per-sok-og-side.
//
// search-consoles.ts says which totals we keep per week. This file holds the
// limits for the detailed picture services/search-insights.ts stores: which
// queries and pages the three sites show up for, and a small sample of
// addresses checked for indexing status.

/** The window ends on the last day of the target week and covers this many days. */
export const SEARCH_INSIGHTS_WINDOW_DAYS = 28;

/** Search Analytics' own maximum per request. Rows come sorted by clicks, so a lower limit
 *  would drop addresses with many impressions and no clicks, which are the ones we look for. */
export const SEARCH_INSIGHTS_ROW_LIMIT = 25_000;

export type SearchInsightKind = "query" | "page" | "query_page" | "ai_page";

export interface SearchInsightRequest {
  /** Search Analytics `dimensions`, in this order. */
  dimensions: readonly ("query" | "page")[];
  /** Search Analytics `scope`; left out = everything ("overall"). */
  scope?: "generativeAi";
}

/**
 * One Search Analytics request per kind. `ai_page` is how often each page was shown in Google's AI
 * answers (AI Overviews and AI Mode), in the API since 2026-12-09
 * (developers.google.com/search/blog/2026/12/search-console-api-ai-platforms). Google gives no
 * position and no queries for it, and the same impressions are also counted in `page`.
 */
export const SEARCH_INSIGHT_KINDS: Readonly<Record<SearchInsightKind, SearchInsightRequest>> = Object.freeze({
  query: { dimensions: ["query"] },
  page: { dimensions: ["page"] },
  query_page: { dimensions: ["query", "page"] },
  ai_page: { dimensions: ["page"], scope: "generativeAi" },
});

/** Rows stored per domain, window and kind: the top by impressions, plus the top by clicks. */
export const SEARCH_INSIGHTS_KEEP: Readonly<Record<SearchInsightKind, number>> = Object.freeze({
  query: 800,
  page: 1500,
  query_page: 1500,
  ai_page: 1500,
});

/** Windows kept per domain; older rows are deleted when a new window is stored. */
export const SEARCH_INSIGHTS_KEEP_WEEKS = 4;

/** Upper bounds of the position groups used in the summary and for the site's own click rate. */
export const POSITION_BUCKETS = [
  { key: "1-3", max: 3.5 },
  { key: "4-10", max: 10.5 },
  { key: "11-20", max: 20.5 },
  { key: "21+", max: Infinity },
] as const;
export type PositionBucketKey = (typeof POSITION_BUCKETS)[number]["key"];

/** Fewer impressions than this in a group: its click rate is not used for any estimate. */
export const POSITION_BUCKET_MIN_IMPRESSIONS = 500;

/** Addresses checked for indexing status per domain and week (Google allows 2 000 a day per site). */
export const INDEX_SAMPLE_PER_DOMAIN = 50;
/** Every group of addresses (e.g. /klinikk/) gets at least this many, when it has them. */
export const INDEX_SAMPLE_MIN_PER_GROUP = 4;
/** Stop checking a domain after this many failures in a row. */
export const INDEX_SAMPLE_MAX_FAILURES = 3;
/** Weeks of samples kept per domain. */
export const INDEX_SAMPLE_KEEP_WEEKS = 12;

/** Sitemap responses above this are not read (the largest is about 2 MB today). */
export const INDEX_SAMPLE_MAX_SITEMAP_BYTES = 20 * 1024 * 1024;
