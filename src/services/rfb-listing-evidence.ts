// rfb-listing-evidence.ts — the producer's own listing page at Bondens marked
// or Hanen as second-line evidence for an RFB profile WITHOUT its own website.
//
// dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-og-
// hanen, slice 3 (verification):
//   - the second-line judge gets the listing's content as evidence;
//   - the categories on the listing count as support for the profile's
//     categories (recorded as a field_provenance.categories record, read by
//     categoriesLackWebsiteCorroboration);
//   - existing listing-sourced profiles are re-run (listingRerunPendingSql in
//     lokal-agent-verifier.ts: first in pickBatchBiased / pickPendingVerifyBatch).
//
// Scope: only a profile whose agents.url is empty and whose tags carry a
// `listing_url:<url>` that parseListingUrl accepts. A profile with its own
// website never reaches anything in this file (AK6). Nothing here fetches a
// URL other than the canonical form parseListingUrl returns, and the fetch is
// rfb-listing-source's getListingFetch (fetchPage: SSRF guard, size cap,
// timeout; a redirect off the listing host is a failure).

import { normaliseCategoryList } from "./cross-source-validator";
import { persistenceOf, visibleTextOf, type FetchFailureReason } from "./fetch-page";
import {
  getListingFetch,
  LISTING_FORMAT_UNKNOWN,
  LISTING_SOURCE_TYPE,
  listingShowsProducer,
  parseListingUrl,
  type ListingFetch,
  type ListingKind,
  type ListingRef,
} from "./rfb-listing-source";

const LISTING_TAG_PREFIX = "listing_url:";

/** The two field_provenance source_types a listing writes. */
export const LISTING_SOURCE_TYPES: ReadonlySet<string> = new Set(Object.values(LISTING_SOURCE_TYPE));

/**
 * The listing this profile was registered from, or null. Null whenever the
 * profile has its own website (agents.url non-empty) or no tag passes
 * parseListingUrl — a tag with any other URL is ignored, never fetched.
 */
export function listingRefForAgent(agentUrl: string | null | undefined, tagsJson: unknown): ListingRef | null {
  if (String(agentUrl ?? "").trim() !== "") return null;
  let tags: unknown = tagsJson;
  if (typeof tagsJson === "string") {
    try {
      tags = JSON.parse(tagsJson);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(tags)) return null;
  for (const t of tags) {
    if (typeof t !== "string" || !t.startsWith(LISTING_TAG_PREFIX)) continue;
    const ref = parseListingUrl(t.slice(LISTING_TAG_PREFIX.length));
    if (ref) return ref;
  }
  return null;
}

/**
 * The listing's own content as visible text: the page's <main> element when
 * it has one (Bondens marked), and always without <header>, <nav> and
 * <footer> blocks (Hanen has no <main>; its umbrella contact block — address,
 * +47 22 05 46 40, post@hanen.no — sits in the <footer>). PURE.
 */
export function listingMainText(html: string): string {
  let body = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const main = body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (main) body = main[1]!;
  body = body
    .replace(/<header\b[\s\S]*?<\/header>/gi, " ")
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, " ");
  return scrubUmbrellaContacts(visibleTextOf(body));
}

// The HANEN umbrella's own contact data, scrubbed wherever it sits on the page
// (not only in <footer>): phone 22 05 46 40 in any common spacing, with or
// without +47/0047/(+47), and post@hanen.no (also «post [at] hanen.no» /
// «post(at)hanen.no»). Never the producer's.
const HANEN_PHONE_RE = /(?<![\d+])(?:(?:\(\s*(?:\+|00)\s*47\s*\)|(?:\+|00)\s*47)[\s.-]*)?22[\s.-]*05[\s.-]*46[\s.-]*40(?!\d)/g;
const HANEN_EMAIL_RE = /post\s*(?:@|\[\s*at\s*\]|\(\s*at\s*\))\s*hanen\.no/gi;

/** Removes the umbrella contact strings above from a text. PURE. */
export function scrubUmbrellaContacts(text: string): string {
  return text.replace(HANEN_PHONE_RE, " ").replace(HANEN_EMAIL_RE, " ").replace(/\s+/g, " ").trim();
}

const LISTING_SITE_LABEL: Record<ListingKind, string> = {
  bondensmarked: "Bondens marked",
  hanen: "HANEN",
  smakfravest: "Smak fra Vest (matarena.no)",
  osteloypa: "Osteløypa",
};

export type ListingEvidenceStatus = "ok" | "fetch_failed" | "producer_not_shown" | "empty";

export interface ListingEvidenceResult {
  status: ListingEvidenceStatus;
  /** The judge's evidence items: one on "ok", else none. */
  items: { source_url: string; content_excerpt: string }[];
  /** The listing's main text on "ok" (used for the category check). */
  text: string;
  /** fetch_failed only: the fetch's failure detail. */
  detail?: string;
  /** fetch_failed only: the failure is transient (timeout, 5xx, 429, …). */
  transient: boolean;
  /** fetch_failed only: the site refused deliberately (401/403, …: "blocked"), or answered with something else than its listings. */
  blocked?: boolean;
}

/**
 * Fetches the listing and builds the evidence item. Never throws. The item is
 * labelled as the producer's listing at Bondens marked/HANEN, not an own
 * website. A page that does not show the producer's name is a soft 404
 * (Bondens marked answers 200 for an unknown slug) and gives no evidence.
 */
export async function buildListingEvidence(
  input: { listing: ListingRef; producer_name: string | null },
  deps: { listingFetch?: ListingFetch } = {},
): Promise<ListingEvidenceResult> {
  const none = (status: ListingEvidenceStatus, extra: Partial<ListingEvidenceResult> = {}): ListingEvidenceResult => ({
    status,
    items: [],
    text: "",
    transient: false,
    ...extra,
  });
  try {
    const page = await (deps.listingFetch ?? getListingFetch())(input.listing.url);
    if (!page.ok) {
      let persistence: string | undefined;
      try {
        persistence = persistenceOf(page.detail as FetchFailureReason);
      } catch {
        persistence = undefined;
      }
      return none("fetch_failed", {
        detail: page.detail,
        transient: persistence === "transient",
        ...(persistence === "blocked" || page.detail === LISTING_FORMAT_UNKNOWN ? { blocked: true } : {}),
      });
    }
    if (!input.producer_name || !listingShowsProducer(page.html, input.producer_name, input.listing.kind)) return none("producer_not_shown");
    const text = listingMainText(page.html);
    if (!text) return none("empty");
    const site = LISTING_SITE_LABEL[input.listing.kind];
    return {
      status: "ok",
      items: [
        {
          source_url: `${input.listing.url} (produsentens egen oppføring på ${site} — ikke egen nettside)`,
          content_excerpt: text,
        },
      ],
      text,
      transient: false,
    };
  } catch {
    return none("fetch_failed", { detail: "unknown", transient: false });
  }
}

// ── Categories on the listing ────────────────────────────────────────────────

// Keywords too ambiguous to count on their own («and» is duck in Norwegian
// and a common English word).
const CATEGORY_KEYWORD_SKIP: ReadonlySet<string> = new Set(["and"]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textHasWord(text: string, word: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(word)}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/**
 * Splits the profile's categories (platform keys, e.g. "dairy") into those the
 * listing text supports — one of the category's search keywords
 * (PRODUCT_CATEGORY_KEYWORDS, the platform's own category vocabulary) occurs
 * as a whole word — and those it does not. A key the vocabulary does not know
 * is unsupported.
 */
export function listingCategorySupport(
  categories: readonly string[],
  listingText: string,
): { supported: string[]; unsupported: string[] } {
  // Lazy: marketplace-registry has a large import graph.
  const { PRODUCT_CATEGORY_KEYWORDS } = require("./marketplace-registry") as typeof import("./marketplace-registry");
  const supported: string[] = [];
  const unsupported: string[] = [];
  for (const raw of categories) {
    const key = String(raw ?? "").trim().toLowerCase();
    if (!key) continue;
    const words = [key, ...(PRODUCT_CATEGORY_KEYWORDS[key] ?? [])].filter((w) => !CATEGORY_KEYWORD_SKIP.has(w));
    const known = Object.prototype.hasOwnProperty.call(PRODUCT_CATEGORY_KEYWORDS, key);
    if (known && words.some((w) => textHasWord(listingText, w))) supported.push(String(raw));
    else unsupported.push(String(raw));
  }
  return { supported, unsupported };
}

/**
 * Records that the listing supports EVERY one of the profile's categories:
 * appends { value: <categories JSON>, source_type: <listing source_type>,
 * source_url: <listing url>, fetched_at } to field_provenance.categories,
 * unless an identical (source_url + value) record is already there. Reads and
 * writes the row in one transaction so a concurrent enrichment write is not
 * lost. Returns true when a record was written. Never throws.
 */
export function recordListingCategoryProvenance(
  db: any,
  agentId: string,
  input: { listing: ListingRef; categoriesJson: string; fetchedAt: string },
): boolean {
  try {
    const tx = db.transaction(() => {
      const row = db.prepare(`SELECT field_provenance FROM agent_knowledge WHERE agent_id = ?`).get(agentId) as
        | { field_provenance: string | null }
        | undefined;
      if (!row) return false;
      let prov: Record<string, unknown> = {};
      try {
        const parsed = row.field_provenance ? JSON.parse(row.field_provenance) : {};
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prov = parsed as Record<string, unknown>;
      } catch {
        return false; // never overwrite a provenance blob we cannot read
      }
      const cur = prov.categories;
      const list: unknown[] = Array.isArray(cur) ? [...cur] : cur && typeof cur === "object" ? [cur] : [];
      const want = normaliseCategoryList(input.categoriesJson);
      const dup = list.some(
        (r) =>
          !!r &&
          typeof r === "object" &&
          (r as any).source_url === input.listing.url &&
          LISTING_SOURCE_TYPES.has(String((r as any).source_type)) &&
          normaliseCategoryList((r as any).value) === want,
      );
      if (dup) return false;
      list.push({
        value: input.categoriesJson,
        source_type: LISTING_SOURCE_TYPE[input.listing.kind],
        source_url: input.listing.url,
        fetched_at: input.fetchedAt,
      });
      prov.categories = list;
      db.prepare(`UPDATE agent_knowledge SET field_provenance = ? WHERE agent_id = ?`).run(JSON.stringify(prov), agentId);
      return true;
    });
    return tx() === true;
  } catch {
    return false;
  }
}
