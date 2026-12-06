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
 *     pageHitsClaims).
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

// ── same-site link discovery ─────────────────────────────────────────────────

const PAGE_FILE_EXTENSION_RE = /\.(?:html?|php|aspx?|jsp)$/i;
const ANY_FILE_EXTENSION_RE = /\.[a-z0-9]{1,5}$/i;
const SYSTEM_OR_SIDE_EFFECT_SEGMENT_RE =
  /^(?:wp-(?:content|includes|json|admin|login\.php)|xmlrpc\.php|feed|cart|checkout|handlekurv|handlevogn|kasse|kassen|login|logg-inn|logout|logg-ut|my-account|min-konto|account|konto|cdn-cgi|search|sok|søk)$/i;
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
 * WordPress system / cart / checkout / login / search paths, and no query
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

/** Order candidate links so the ones whose path or anchor text mention a
 *  claim token come first (more distinct token hits first), the rest in
 *  discovery order. Stable. PURE. */
export function rankLinksByClaims(links: readonly SameSiteLink[], claims: readonly string[]): SameSiteLink[] {
  const tokens = [...new Set(claims.flatMap(claimTokens))];
  if (tokens.length === 0) return links.slice();
  const scored = links.map((l, i) => {
    let path = l.url;
    try {
      path = decodeURIComponent(new URL(l.url).pathname);
    } catch {
      /* keep raw */
    }
    const hay = `${path} ${l.text}`.toLowerCase().normalize("NFC");
    const score = tokens.filter((t) => hay.includes(t)).length;
    return { l, i, score };
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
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
