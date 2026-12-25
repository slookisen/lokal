/**
 * field-spot-check-site-search.ts — pure helpers for the READ-ONLY field
 * spot-check's "measure right" pass (POST /admin/field-spot-check,
 * src/routes/admin-field-spot-check.ts; A2A dev-request
 * 2026-11-30-stikkproeve-leser-kildesiden-og-pause-paa-ferske-skrivinger,
 * del A).
 *
 * W49: two of five spot-check "mismatches" were measurement errors. The
 * check read only the homepage and the om/kontakt-type subpages, while
 * Korslund Gård's `about` was written from (and is on) /welcome — the page
 * recorded as the field's source — and PlanBi's phone number is on a blog
 * post on the producer's own domain. These helpers let the route:
 *   - pick the field's latest recorded source URL from field_provenance
 *     (latestFieldSourceUrl),
 *   - decide whether a URL is on the producer's own site (sameSiteHostKey /
 *     isSameSiteUrl — host equality with a leading "www." ignored),
 *   - discover further same-site page links on the pages already fetched
 *     (discoverSameSiteLinks), with side-effect / file / system links left out,
 *   - rank and filter those pages by the distinctive words of the claims the
 *     about judge found unsupported (claimTokens, rankLinksByClaims,
 *     pageHitsClaims),
 *   - rank them by page type so the capped search reaches contact / job /
 *     about / blog pages before shop and catalogue pages
 *     (contactSearchTier, rankLinksForContactSearch) — for about: the pages
 *     that present the business and its people first (aboutSearchTier).
 *
 * Every function here is PURE (no network, no DB). Fetching stays in the
 * route, through fetchPage (SSRF guard, timeouts, size handling unchanged).
 *
 * Same-site rule: the dev-request says "same registrable domain (www./apex
 * the same)". This module deliberately uses the STRICTER host equality
 * (www. stripped, port kept): this codebase's registrableDomain() is a
 * last-two-labels heuristic with no public-suffix list, so it would treat
 * two tenants of a shared host (a.wixsite.com / b.wixsite.com, *.mystore.no)
 * as one site — fetching and matching a stranger's page. A source on a
 * sibling subdomain (shop.gard.no for gard.no) is therefore treated as
 * off-site, i.e. not fetched.
 */

/** Hard cap on extra same-site pages fetched when a field is about to be a
 *  mismatch (claims/phone search). Counted per spot-check call. */
export const FIELD_SPOT_CHECK_MAX_EXTRA_PAGES = 8;

function withScheme(u: string): string {
  return /^https?:\/\//i.test(u) ? u : `https://${u}`;
}

/** Host key used for the same-site test: lowercase hostname without a
 *  leading "www." and without a trailing root dot, plus ":port" when a
 *  non-default port is given. null for an unparseable / non-http(s) URL or
 *  one carrying credentials. PURE. */
export function sameSiteHostKey(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  let u: URL;
  try {
    u = new URL(withScheme(raw.trim()));
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  if (!host) return null;
  return u.port ? `${host}:${u.port}` : host;
}

/** Is `url` on one of the site's own hosts (`siteKeys`, from
 *  sameSiteHostKey)? PURE. */
export function isSameSiteUrl(url: string | null | undefined, siteKeys: ReadonlySet<string>): boolean {
  const key = sameSiteHostKey(url);
  return key !== null && siteKeys.has(key);
}

/** URL identity for "already fetched?" — hash dropped, trailing slash of the
 *  path ignored, host www-insensitive. PURE. */
export function urlIdentity(raw: string): string {
  try {
    const u = new URL(withScheme(raw));
    u.hash = "";
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${sameSiteHostKey(u.toString())}${path}${u.search}`;
  } catch {
    return raw;
  }
}

// ── field_provenance: the field's latest recorded source ────────────────────

interface ProvRecordLike {
  value?: unknown;
  source_url?: unknown;
  fetched_at?: unknown;
  source_type?: unknown;
}

function recordsOf(entry: unknown): ProvRecordLike[] {
  if (Array.isArray(entry)) return entry.filter((r) => r && typeof r === "object") as ProvRecordLike[];
  if (entry && typeof entry === "object") {
    const sources = (entry as { sources?: unknown }).sources;
    if (Array.isArray(sources)) return sources.filter((r) => r && typeof r === "object") as ProvRecordLike[];
    return [entry as ProvRecordLike];
  }
  return [];
}

/**
 * The field's latest recorded source URL, from a parsed field_provenance
 * object. Accepts the three on-disk shapes this codebase writes per field:
 * an array of records, a legacy single record, or `{ sources: [...] }`
 * (dental). `keys` are the provenance keys to read, in order (RFB "about";
 * dental "om_oss" then "about"). Only records with a non-blank source_url
 * count. When `storedValue` is given, records whose value equals it
 * (trimmed, case-insensitive) win over records for other values; within a
 * group the latest fetched_at wins (later array position breaks ties).
 * Returns null when no record carries a source URL. PURE.
 */
export function latestFieldSourceUrl(
  provenance: Record<string, unknown> | null | undefined,
  keys: readonly string[],
  storedValue?: string | null,
): string | null {
  return latestFieldSourceRecord(provenance, keys, storedValue)?.source_url ?? null;
}

/** The record latestFieldSourceRecord picks: its source URL (null only when
 *  `requireSourceUrl` is false and the record has none), its fetched_at as
 *  stored (null when missing/unparseable), and whether its value equals the
 *  stored value. */
export interface FieldSourceRecord {
  source_url: string | null;
  fetched_at: string | null;
  value_match: boolean;
}

/**
 * The record behind latestFieldSourceUrl, with its date. Same selection rule:
 * records for the stored value win over records for other values; within a
 * group the latest fetched_at wins (later array position breaks ties). With
 * `requireSourceUrl` (default true, = latestFieldSourceUrl) only records with
 * a non-blank source_url count; with false every record counts (used by the
 * spot-check sample's fresh/stock marking, where a dated write without a URL
 * is still a write). Returns null when no record counts. PURE.
 */
export function latestFieldSourceRecord(
  provenance: Record<string, unknown> | null | undefined,
  keys: readonly string[],
  storedValue?: string | null,
  options: { requireSourceUrl?: boolean } = {},
): FieldSourceRecord | null {
  if (!provenance || typeof provenance !== "object") return null;
  const requireSourceUrl = options.requireSourceUrl !== false;
  const target = (storedValue ?? "").trim().toLowerCase();
  let best: { url: string | null; fetchedAt: string | null; valueMatch: boolean; at: number; idx: number } | null = null;
  let idx = 0;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(provenance, key)) continue;
    for (const rec of recordsOf(provenance[key])) {
      idx++;
      const hasUrl = typeof rec.source_url === "string" && rec.source_url.trim() !== "";
      if (requireSourceUrl && !hasUrl) continue;
      const valueMatch = !!target && typeof rec.value === "string" && rec.value.trim().toLowerCase() === target;
      const parsed = typeof rec.fetched_at === "string" ? Date.parse(rec.fetched_at) : NaN;
      const at = Number.isFinite(parsed) ? parsed : -Infinity;
      const cand = {
        url: hasUrl ? (rec.source_url as string).trim() : null,
        fetchedAt: Number.isFinite(parsed) ? (rec.fetched_at as string) : null,
        valueMatch,
        at,
        idx,
      };
      if (
        !best ||
        (cand.valueMatch && !best.valueMatch) ||
        (cand.valueMatch === best.valueMatch && (cand.at > best.at || (cand.at === best.at && cand.idx > best.idx)))
      ) {
        best = cand;
      }
    }
  }
  return best ? { source_url: best.url, fetched_at: best.fetchedAt, value_match: best.valueMatch } : null;
}

/**
 * The non-blank source_type of every record under `keys` (any value), in
 * order, from the same three on-disk shapes latestFieldSourceRecord reads.
 * Records without a source_type are left out. PURE.
 */
export function fieldSourceTypes(
  provenance: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): string[] {
  if (!provenance || typeof provenance !== "object") return [];
  const out: string[] = [];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(provenance, key)) continue;
    for (const rec of recordsOf(provenance[key])) {
      if (typeof rec.source_type === "string" && rec.source_type.trim()) out.push(rec.source_type.trim());
    }
  }
  return out;
}

/** The value of every record under `keys` (null when a record has none), from
 *  the same three on-disk shapes. Empty = no record for the field. PURE. */
export function fieldSourceValues(
  provenance: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): Array<string | null> {
  if (!provenance || typeof provenance !== "object") return [];
  return keys
    .filter((key) => Object.prototype.hasOwnProperty.call(provenance, key))
    .flatMap((key) => recordsOf(provenance[key]))
    .map((rec) => (typeof rec.value === "string" ? rec.value : null));
}

// ── same-site link discovery ─────────────────────────────────────────────────

const PAGE_FILE_EXTENSION_RE = /\.(?:html?|php|aspx?|jsp)$/i;
const ANY_FILE_EXTENSION_RE = /\.[a-z0-9]{1,5}$/i;
const SYSTEM_OR_SIDE_EFFECT_SEGMENT_RE =
  /^(?:\.well-known|wp-(?:content|includes|json|admin|login\.php)|xmlrpc\.php|feed|cart|checkout|handlekurv|handlevogn|kasse|kassen|login|logg-inn|logout|logg-ut|my-account|min-konto|account|konto|cdn-cgi|search|sok|søk)$/i;
// Only an empty query or a WordPress plain permalink (?page_id=12 / ?p=34)
// is followed: query strings are where add-to-cart / logout / search
// actions live on shop sites.
const ALLOWED_QUERY_RE = /^(?:\?(?:page_id|p)=\d+)?$/;

export interface SameSiteLink {
  url: string;
  /** Anchor text (tags stripped, whitespace collapsed), for ranking. */
  text: string;
}

/**
 * Same-site page links found on `pages` (in page order, then document
 * order), excluding every URL in `exclude` (urlIdentity form). Only http(s)
 * links on one of `siteKeys`' hosts; no in-page anchors, no credentials, no
 * file links (.pdf/.jpg/…; page extensions like .html are fine), no
 * /.well-known/ paths, no WordPress system / cart / checkout / login / search paths, and no query
 * strings except a plain WordPress permalink. Duplicates collapsed. PURE.
 */
export function discoverSameSiteLinks(
  pages: ReadonlyArray<{ url: string; html: string }>,
  siteKeys: ReadonlySet<string>,
  exclude: ReadonlySet<string>,
): SameSiteLink[] {
  const out: SameSiteLink[] = [];
  const seen = new Set<string>(exclude);
  for (const page of pages) {
    let base: URL;
    try {
      base = new URL(withScheme(page.url));
    } catch {
      continue;
    }
    for (const m of page.html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi)) {
      const raw = m[1]!.trim();
      if (!raw || raw.startsWith("#")) continue;
      let abs: URL;
      try {
        abs = new URL(raw, base);
      } catch {
        continue;
      }
      if (abs.protocol !== "http:" && abs.protocol !== "https:") continue;
      if (abs.username || abs.password) continue;
      if (!isSameSiteUrl(abs.toString(), siteKeys)) continue;
      abs.hash = "";
      if (!ALLOWED_QUERY_RE.test(abs.search)) continue;
      const segments = abs.pathname.split("/").filter(Boolean);
      let skip = false;
      for (const rawSeg of segments) {
        let seg = rawSeg;
        try {
          seg = decodeURIComponent(rawSeg);
        } catch {
          /* keep raw */
        }
        if (SYSTEM_OR_SIDE_EFFECT_SEGMENT_RE.test(seg)) skip = true;
      }
      const last = segments[segments.length - 1] ?? "";
      if (ANY_FILE_EXTENSION_RE.test(last) && !PAGE_FILE_EXTENSION_RE.test(last)) skip = true;
      if (skip) continue;
      const id = urlIdentity(abs.toString());
      if (seen.has(id)) continue;
      seen.add(id);
      const text = m[2]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
      out.push({ url: abs.toString(), text });
    }
  }
  return out;
}

// ── page-type ranking for the capped same-site search ───────────────────────
//
// The extra-page search fetches at most FIELD_SPOT_CHECK_MAX_EXTRA_PAGES
// links. In plain discovery order a shop homepage spends that cap on product
// and collection cards (PlanBi, W49/AK6: the number is only on a blog post —
// a job ad — linked far down the homepage, after ~30 product links, language
// variants and ~20 /pages/ links). These helpers order the links by page type
// instead; discovery order is kept within a tier.

/** Path/anchor words that hint at contact / job / about / visit pages.
 *  Matched as substrings of the lowercased, accent-kept path + anchor text,
 *  so Norwegian compounds hit ("produksjonsmedarbeider", "ledige-stillinger"). */
const CONTACT_HINT_SUBSTRINGS = [
  "kontakt", "contact", "jobb", "ledig", "stilling", "medarbeider", "rekrutter", "karriere", "career",
  "about", "besøk", "besok", "åpningstid", "apningstid", "opening-hours", "finn-oss", "finn oss",
  "hvor-er-vi", "hvor er vi", "om-oss", "om oss", "omoss", "om-meg", "om meg",
];
/** Path segments that are a blog / news section; a deeper path under one is
 *  a single post. */
const EDITORIAL_SEGMENTS = new Set([
  "blogs", "blog", "blogg", "nyheter", "news", "aktuelt", "artikler", "artikkel", "innlegg", "posts", "post",
]);
/** Path segments of shop / catalogue pages. */
const SHOP_SEGMENTS = new Set([
  "products", "product", "produkt", "produkter", "collections", "collection", "kategori", "kategorier",
  "category", "categories", "product-category", "shop", "butikk", "nettbutikk", "vare", "varer", "tag", "tags",
  "product-tag",
]);
/** A language-variant root: "/en", "/de/", "/nb-no" — one segment only. */
const LANGUAGE_ROOT_RE = /^(?:en|de|fr|nl|sv|da|nb|nn|no|fi|is|es|it|pl|pt|ru|zh|ja|se)(?:-[a-z]{2})?$/i;

/**
 * Page-type tier of one same-site link for the capped contact search (phone):
 *   0 — path or anchor text hints at contact / jobs / about / visit,
 *   1 — a single blog / news post (deeper path under a blog segment) or a
 *       WordPress ?p= post permalink,
 *   2 — other info pages: Shopify /pages/…, a blog / news index,
 *       WordPress ?page_id= permalink,
 *   3 — everything else,
 *   4 — shop / catalogue pages (products, collections, categories, tags …)
 *       and pure language-variant roots (/en, /de, …).
 * A shop / language-root link is tier 4 whatever its anchor text says. PURE.
 */
export function contactSearchTier(link: SameSiteLink): number {
  let u: URL;
  try {
    u = new URL(withScheme(link.url));
  } catch {
    return 3;
  }
  const segments = u.pathname
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s).toLowerCase();
      } catch {
        return s.toLowerCase();
      }
    });
  if (segments.some((s) => SHOP_SEGMENTS.has(s))) return 4;
  if (segments.length === 1 && LANGUAGE_ROOT_RE.test(segments[0]!) && !u.search) return 4;
  const hay = `${segments.join("/")} ${link.text}`.toLowerCase().normalize("NFC");
  if (CONTACT_HINT_SUBSTRINGS.some((h) => hay.includes(h))) return 0;
  const blogAt = segments.findIndex((s) => EDITORIAL_SEGMENTS.has(s));
  // "/blogs/<blog>/<post>" (Shopify) or "/blogg/<post>": a post is at least
  // one segment below the section; Shopify's "/blogs/<blog>" is still the index.
  if (blogAt >= 0) {
    const below = segments.length - blogAt - 1;
    const isShopifyBlogs = segments[blogAt] === "blogs";
    if (below >= (isShopifyBlogs ? 2 : 1)) return 1;
    return 2;
  }
  if (/^\?p=\d+$/.test(u.search)) return 1;
  if (/^\?page_id=\d+$/.test(u.search)) return 2;
  if (segments[0] === "pages") return 2;
  return 3;
}

/** Order links by contactSearchTier (lower first), discovery order kept
 *  within a tier. Stable. PURE. */
export function rankLinksForContactSearch(links: readonly SameSiteLink[]): SameSiteLink[] {
  return links
    .map((l, i) => ({ l, i, tier: contactSearchTier(l) }))
    .sort((a, b) => a.tier - b.tier || a.i - b.i)
    .map((s) => s.l);
}

// ── claims: distinctive tokens, ranking, page hits ───────────────────────────

// Common Norwegian (bokmål + nynorsk) and English function words of 4+
// letters, which say nothing about which page a claim lives on.
const STOPWORDS = new Set([
  "også", "ogso", "eller", "etter", "fra", "frå", "har", "hadde", "have", "here", "ikke", "ikkje", "inn",
  "mellom", "med", "mens", "noen", "nokre", "nokon", "over", "samme", "same", "seg", "sine", "sitt", "sin",
  "skal", "slik", "som", "til", "under", "uten", "utan", "vårt", "vår", "våre", "vert", "blir", "vart",
  "være", "vere", "vært", "vore", "this", "that", "with", "from", "they", "their", "også", "gjennom",
  "denne", "dette", "disse", "desse", "hvor", "kor", "hvordan", "korleis", "andre", "annen", "anna",
  "mange", "mykje", "mye", "eget", "eige", "egen", "eigen", "egne", "eigne", "blant", "annet", "mellom",
  "rundt", "ligger", "ligg", "gården", "garden", "gård", "gard", "tilbyr", "lager", "lagar",
]);

/** Distinctive lowercase tokens of one claim: words of 4+ letters that are
 *  not stopwords, and numbers of 3+ digits. Deduplicated, in order. PURE. */
export function claimTokens(claim: string): string[] {
  const out: string[] = [];
  for (const m of (claim || "").toLowerCase().normalize("NFC").matchAll(/[\p{L}\p{N}]+/gu)) {
    const t = m[0];
    const isNumber = /^\p{N}+$/u.test(t);
    if (isNumber ? t.length < 3 : t.length < 4 || STOPWORDS.has(t)) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

/** Names (letters only, å/ø/æ folded) of a page that presents the business or
 *  its people: "/hvemervi", "/omoss", "/om-oss-2", "/våre-ansatte". */
const ABOUT_PAGE_NAMES = new Set([
  "om", "omoss", "ommeg", "omklinikken", "omgarden", "omgaarden", "ombedriften", "about", "aboutus",
  "hvemervi", "hvemvier", "hvemerjeg", "kvenervi", "motoss", "historie", "historien", "varhistorie",
  "ansatte", "vareansatte", "tilsette", "medarbeidere", "varemedarbeidere", "personalet", "team", "teamet",
  "vartteam", "varteam", "motteamet", "ourteam", "staff", "folkene", "folkenebak", "folka", "menneskene",
  "tannleger", "tannlegene", "varetannleger", "omtannklinikken",
  "visomjobberher", "visomjobberhososs", "desomjobberher", "folkenesomjobberher", "hvemjobberher", "hvemjobberhososs",
  "behandlere", "varebehandlere",
]);
/** Word starts of pages that say nothing about who the business is. "jobber"
 *  is left out: "/vi-som-jobber-her" is a staff page. */
const ABOUT_SIDE_PAGE_WORD_RE =
  /^(?:cookie|informasjonskaps|personvern|privacy|gdpr|jobb(?!er)|ledig|stilling|karriere|career|kurs)/;

/** Lowercase, with å/ø/æ written a/o/ae. PURE. */
export const foldLetters = (s: string): string =>
  s.toLowerCase().normalize("NFC").replace(/å/g, "a").replace(/ø/g, "o").replace(/æ/g, "ae");

/**
 * Tier of one link for the ABOUT search: 0 — a page about the business or its
 * people, 2 — cookie, privacy, job and course pages, 1 — everything else.
 * Reads the last path segment (a single staff profile "/ansatte/kari" is not
 * tier 0, so 30 of them cannot spend the page cap) and short anchor texts.
 * The phone search does not use this: there a job page can be what carries
 * the number (contactSearchTier). PURE.
 */
export function aboutSearchTier(link: SameSiteLink): 0 | 1 | 2 {
  let segments: string[] = [];
  try {
    segments = decodeURIComponent(new URL(withScheme(link.url)).pathname).split("/").filter(Boolean);
  } catch {
    /* unparseable: judged on its anchor text */
  }
  const labels = segments.map((s) => foldLetters(s.replace(PAGE_FILE_EXTENSION_RE, "")));
  const anchor = link.text.length <= 40 ? foldLetters(link.text) : "";
  const wordsOf = (s: string): string[] => s.split(/[^a-z]+/).filter(Boolean);
  if ([...labels, anchor].some((s) => wordsOf(s).some((w) => ABOUT_SIDE_PAGE_WORD_RE.test(w)))) return 2;
  const isAboutName = (s: string): boolean => ABOUT_PAGE_NAMES.has(s.replace(/[^a-z]/g, ""));
  return isAboutName(labels[labels.length - 1] ?? "") || isAboutName(anchor) ? 0 : 1;
}

/** Order candidate links for the about search: pages about the business and
 *  its people first and cookie / privacy / job / course pages last
 *  (aboutSearchTier); in between, the links whose path or anchor text
 *  mention a claim token (more distinct token hits first), then
 *  contactSearchTier (shop / catalogue pages and language roots last), then
 *  discovery order. A side page that a claim names (a claim about courses,
 *  a link to /kurs) is ranked as an ordinary page. Stable. PURE. */
export function rankLinksByClaims(links: readonly SameSiteLink[], claims: readonly string[]): SameSiteLink[] {
  const tokens = [...new Set(claims.flatMap(claimTokens))];
  const scored = links.map((l, i) => {
    let path = l.url;
    try {
      path = decodeURIComponent(new URL(l.url).pathname);
    } catch {
      /* keep raw */
    }
    const hay = `${path} ${l.text}`.toLowerCase().normalize("NFC");
    const score = tokens.filter((t) => hay.includes(t)).length;
    const aboutTier = aboutSearchTier(l);
    // "ystekurs" in a claim names a /kurs page too.
    const named = score > 0 || (hay.includes("kurs") && tokens.some((t) => t.includes("kurs")));
    return { l, i, score, about: aboutTier === 2 && named ? 1 : aboutTier, tier: contactSearchTier(l) };
  });
  scored.sort((a, b) => a.about - b.about || b.score - a.score || a.tier - b.tier || a.i - b.i);
  return scored.map((s) => s.l);
}

/** Does the page text carry at least one claim's distinctive tokens — at
 *  least half of them (min 1)? A claim without distinctive tokens never
 *  hits. Cheap lexical gate deciding which extra pages go to the judge's
 *  second (and last) look. PURE. */
export function pageHitsClaims(pageText: string, claims: readonly string[]): boolean {
  const hay = (pageText || "").toLowerCase().normalize("NFC");
  for (const claim of claims) {
    const tokens = claimTokens(claim);
    if (tokens.length === 0) continue;
    const need = Math.max(1, Math.ceil(tokens.length / 2));
    const hits = tokens.filter((t) => hay.includes(t)).length;
    if (hits >= need) return true;
  }
  return false;
}
