// ─── search-enrich.ts — per-producer web-search → crawl → confirm → email ────
//
// Anti-contamination enrichment for producers (agents) missing an email.
//
// Pipeline (driven by POST /admin/search-enrich, see routes/admin-search-enrich.ts):
//   1. Brave web SEARCH for the producer's name (+ city/kommune).
//   2. rank candidate result URLs by name-stem overlap.
//   3. crawl the top candidate page(s) → PageEvidence (title, emails, phones).
//   4. confirmProducerPage(): is this page REALLY this producer's? Requires a
//      hard key match (phone or orgnr = STRONG) or ≥2 soft signals (MEDIUM).
//   5. pickProducerEmail(): from a CONFIRMED page, choose the producer's own
//      contact email, rejecting directory/coordinator addresses (post@hanen.no
//      and friends) and refusing to guess when ambiguous.
//
// The decision logic (everything except braveSearch's network call) is PURE and
// unit-tested in search-enrich.test.ts. The route is a dry-run by default and
// only writes when the page is producer-confirmed by a key match AND the email
// passes pickProducerEmail.
//
// We deliberately reuse the directory/free-mail knowledge from
// cross-source-validator (single source of truth for what counts as an
// aggregator host) and extend it with a small extra hub denylist for families
// that show up as embedded coordinator emails on producer sub-pages.

import {
  isKnownDirectoryHost,
  FREE_MAIL_DOMAINS,
  DISTINCTIVE_SPECIALIST_TOKENS,
  BENIGN_BUSINESS_TOKENS,
} from "./cross-source-validator";
import { fetchPage, discoverContentLinks, type FetchPageResult } from "./fetch-page";
import { looksLikeThemeSpam, countThemeSpamStrongHits, isPrivateUse, TEXT_NAMED_ENTITIES } from "./description-quality";

// ─── name stemming ───────────────────────────────────────────────────────────

// Stopword tokens dropped from a producer name before stemming. These are the
// generic "gård / gårdsbutikk / AS / SA" words that carry no entity identity and
// would otherwise produce useless stems that match half of rural Norway.
const NAME_STOPWORDS: ReadonlySet<string> = new Set([
  "gard",
  "gaard",
  "gardsbutikk",
  "gaardsbutikk",
  "as",
  "sa",
  "og",
  "the",
  "ad",
  "da",
]);

// Strip Norwegian accents / diacritics to their ASCII base so "Nalums" and
// "Nålums" stem identically and so email local-parts (always ASCII) can be
// compared against name stems. Exported for the homepage refresh's
// product-name check (routes/admin-knowledge.ts), which must fold names and
// page text exactly like this module's own matchers do.
export function stripNorwegianAccents(s: string): string {
  return s
    .replace(/å/g, "a")
    .replace(/æ/g, "ae")
    .replace(/ø/g, "o")
    .replace(/Å/g, "a")
    .replace(/Æ/g, "ae")
    .replace(/Ø/g, "o")
    // generic combining-diacritic removal for any other accented latin chars
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

/**
 * Produce the distinct identity stems of a producer name.
 *
 * lowercase → strip Norwegian accents → split on non-alphanumeric → drop
 * stopwords → keep tokens with length ≥ 4. For each kept token we also emit a
 * trailing-'s'-stripped variant (so possessive "nalums" also yields "nalum").
 *
 * "Nalums Gårdsbutikk" → ["nalums", "nalum"]
 */
export function nameStems(name: string): string[] {
  if (!name) return [];
  const lowered = stripNorwegianAccents(name.toLowerCase());
  // Note: stopwords are compared AFTER accent-stripping, so "gård" → "gard".
  const rawTokens = lowered.split(/[^a-z0-9]+/).filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of rawTokens) {
    if (NAME_STOPWORDS.has(tok)) continue;
    if (tok.length < 4) continue;
    if (!seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
    // trailing-'s'-stripped variant (possessive / genitive form)
    if (tok.endsWith("s")) {
      const stripped = tok.slice(0, -1);
      // keep even if stripped drops to length 3 (e.g. "nalum") — it's an
      // intentional variant of an already-accepted ≥4 token.
      if (stripped.length >= 3 && !seen.has(stripped)) {
        seen.add(stripped);
        out.push(stripped);
      }
    }
  }
  return out;
}

// ─── phone normalisation ─────────────────────────────────────────────────────

/**
 * Normalise a phone string to its last 8 significant digits (Norwegian
 * subscriber number). Keeps digits only, drops a leading "47" country code when
 * the digit run is longer than 8, then returns the last 8 digits. Returns "" if
 * there are no digits.
 */
export function normalizePhone(s: string | null | undefined): string {
  if (!s) return "";
  let digits = String(s).replace(/\D/g, "");
  if (!digits) return "";
  // Drop a leading "47" country code only when it leaves a plausible number.
  if (digits.length > 8 && digits.startsWith("47")) {
    digits = digits.slice(2);
  }
  if (digits.length <= 8) return digits;
  return digits.slice(-8);
}

// ─── page-confirmation ───────────────────────────────────────────────────────

export interface PageEvidence {
  url: string;
  title: string;
  html: string;
  emails: string[];
  phones: string[];
  /**
   * Visible page text (script/style/tags stripped, whitespace collapsed, capped
   * ~20k chars), extracted by extractVisibleText() from the SAME already-fetched
   * html. Populated by buildPageEvidence(); used downstream to extract CONTENT
   * (business-type / product / about) from a CONFIRMED producer homepage so
   * profile content comes from the producer's own site rather than google_places.
   */
  contentText?: string;
}

export interface StoredProducer {
  name: string;
  phone?: string | null;
  postcode?: string | null;
  street?: string | null;
  orgnr?: string | null;
  siteRoot?: string | null;
}

export interface ConfirmResult {
  confirmed: boolean;
  strength: "strong" | "medium" | "none";
  signals: string[];
}

/**
 * Decide whether `page` really belongs to `stored` (the producer we are
 * enriching). PURE.
 *
 * STRONG (any one is sufficient):
 *   - a phone on the page normalises-equal to the stored phone
 *     → signal `phone_match:<8-digit>`
 *   - stored.orgnr is present and its digits appear (digits-only) in page.html
 *     → signal `orgnr_match`
 *
 * MEDIUM (counted distinct):
 *   - a name stem of stored.name appears in page.title → `name_in_title`
 *   - stored.postcode (4-digit) appears in page.html → `postcode_on_page`
 *   - stored.street (≥4 chars, case-insensitive) appears in page.html
 *     → `street_on_page`
 *
 * confirmed = (any STRONG) OR (mediumCount ≥ 2).
 * strength  = 'strong' if any strong, else 'medium' if confirmed, else 'none'.
 */
export function confirmProducerPage(
  stored: StoredProducer,
  page: PageEvidence,
): ConfirmResult {
  const signals: string[] = [];
  let strong = false;

  // ── STRONG: phone match ──
  const storedPhone = normalizePhone(stored.phone);
  if (storedPhone) {
    for (const p of page.phones) {
      if (normalizePhone(p) === storedPhone) {
        strong = true;
        signals.push(`phone_match:${storedPhone}`);
        break;
      }
    }
  }

  // ── STRONG: orgnr match ──
  const html = page.html || "";
  const htmlDigits = html.replace(/\D/g, "");
  if (stored.orgnr) {
    const orgDigits = String(stored.orgnr).replace(/\D/g, "");
    if (orgDigits.length >= 8 && htmlDigits.includes(orgDigits)) {
      strong = true;
      signals.push("orgnr_match");
    }
  }

  // ── MEDIUM signals (counted distinct) ──
  let mediumCount = 0;

  const titleLower = stripNorwegianAccents((page.title || "").toLowerCase());
  const stems = nameStems(stored.name);
  if (stems.some((st) => titleLower.includes(st))) {
    signals.push("name_in_title");
    mediumCount++;
  }

  if (stored.postcode) {
    const pc = String(stored.postcode).replace(/\D/g, "");
    if (pc.length === 4 && new RegExp(`\\b${pc}\\b`).test(html)) {
      signals.push("postcode_on_page");
      mediumCount++;
    }
  }

  if (stored.street && stored.street.trim().length >= 4) {
    const needle = stripNorwegianAccents(stored.street.trim().toLowerCase());
    const haystack = stripNorwegianAccents(html.toLowerCase());
    if (haystack.includes(needle)) {
      signals.push("street_on_page");
      mediumCount++;
    }
  }

  const confirmed = strong || mediumCount >= 2;
  const strength: ConfirmResult["strength"] = strong
    ? "strong"
    : confirmed
      ? "medium"
      : "none";

  return { confirmed, strength, signals };
}

// ─── producer-email selection ────────────────────────────────────────────────

export interface EmailPick {
  email: string | null;
  reason: string;
}

// Extra hub/coordinator families to reject by HOST substring, beyond the
// canonical KNOWN_DIRECTORY_HOSTS set in cross-source-validator. These catch
// coordinator addresses (e.g. post@hanen.no) that are commonly embedded on a
// producer's own sub-page within an umbrella/marketplace site. Substring match
// on the full host so regional variants (e.g. bondensmarkedtroms.no) are caught.
const EXTRA_HUB_HOST_SUBSTRINGS: readonly string[] = [
  "hanen.no",
  "bondensmarked",
  "rekonorge",
  "matrike",
  "smakav",
  "matriket",
];

// Registrable domain = host's last two labels (sufficient for .no/.com/.net).
// Kept local + tiny on purpose (mirrors the prune-endpoint helper); the
// cross-source-validator's own registrableDomain is not exported.
function registrableDomainOf(host: string): string {
  const labels = host.toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (labels.length < 2) return host.toLowerCase();
  return labels.slice(-2).join(".");
}

function hostOfEmail(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 0) return null;
  const host = email.slice(at + 1).trim().toLowerCase();
  return host || null;
}

function isHubEmailHost(host: string): boolean {
  return EXTRA_HUB_HOST_SUBSTRINGS.some((sub) => host.includes(sub));
}

/**
 * Choose the producer's own contact email from the candidate emails found on a
 * CONFIRMED page. PURE.
 *
 * Process:
 *   - lowercase + dedupe.
 *   - REJECT any email whose registrable domain is a known directory host
 *     (isKnownDirectoryHost) or whose host matches a hub family substring
 *     (hanen.no, bondensmarked, rekonorge, matrike, smakav, matriket).
 *   - From the survivors, ACCEPT in priority order, returning the FIRST tier
 *     that yields a single unambiguous address:
 *       (a) registrable domain == storedSiteRoot         → reason `site_domain_match`
 *       (b) local-part contains a nameStems(name) entry   → reason `name_stem_match:<stem>`
 *       (c) registrable domain ∈ FREE_MAIL_DOMAINS        → reason `free_mail`
 *       (d) any other non-directory own-looking domain    → reason `own_domain`
 *   - If a tier has >1 DISTINCT address → `{null, 'ambiguous_multiple'}` (we
 *     only auto-pick when unambiguous within the highest-priority populated tier).
 *   - If no survivors at all → `{null, 'no_acceptable_email'}`.
 */
export function pickProducerEmail(
  emails: string[],
  producerName: string,
  storedSiteRoot?: string | null,
): EmailPick {
  // lowercase + dedupe (preserve first-seen order)
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const raw of emails) {
    if (!raw || !raw.includes("@")) continue;
    const e = raw.trim().toLowerCase();
    if (!e || seen.has(e)) continue;
    seen.add(e);
    deduped.push(e);
  }

  // reject directory/coordinator/hub addresses
  const survivors = deduped.filter((e) => {
    const host = hostOfEmail(e);
    if (!host) return false;
    const root = registrableDomainOf(host);
    if (isKnownDirectoryHost(root)) return false;
    if (isHubEmailHost(host)) return false;
    return true;
  });

  if (survivors.length === 0) {
    return { email: null, reason: "no_acceptable_email" };
  }

  const siteRoot = storedSiteRoot
    ? registrableDomainOf(hostOfEmail(`x@${storedSiteRoot}`) ?? storedSiteRoot)
    : null;
  const stems = nameStems(producerName);

  // Helper: given a predicate, gather distinct matching addresses. Return a
  // resolved pick (single match), an ambiguity sentinel (>1 distinct), or null
  // (no match in this tier).
  type TierOutcome =
    | { kind: "pick"; email: string; matchedStem?: string }
    | { kind: "ambiguous" }
    | { kind: "none" };

  function tier(
    pred: (e: string, host: string, root: string) => boolean,
    stemAware = false,
  ): TierOutcome {
    const matched: string[] = [];
    let matchedStem: string | undefined;
    for (const e of survivors) {
      const host = hostOfEmail(e)!;
      const root = registrableDomainOf(host);
      if (pred(e, host, root)) {
        if (!matched.includes(e)) matched.push(e);
        if (stemAware && matchedStem === undefined) {
          const local = e.slice(0, e.lastIndexOf("@"));
          matchedStem = stems.find((st) => local.includes(st));
        }
      }
    }
    if (matched.length === 0) return { kind: "none" };
    if (matched.length > 1) return { kind: "ambiguous" };
    return { kind: "pick", email: matched[0]!, matchedStem };
  }

  // (a) own site domain
  if (siteRoot) {
    const t = tier((_e, _h, root) => root === siteRoot);
    if (t.kind === "pick") return { email: t.email, reason: "site_domain_match" };
    if (t.kind === "ambiguous") return { email: null, reason: "ambiguous_multiple" };
  }

  // (b) local-part contains a name stem
  if (stems.length > 0) {
    const t = tier((e) => {
      const local = e.slice(0, e.lastIndexOf("@"));
      return stems.some((st) => local.includes(st));
    }, true);
    if (t.kind === "pick") {
      return {
        email: t.email,
        reason: t.matchedStem ? `name_stem_match:${t.matchedStem}` : "name_stem_match",
      };
    }
    if (t.kind === "ambiguous") return { email: null, reason: "ambiguous_multiple" };
  }

  // (c) free-mail / ISP mailbox
  {
    const t = tier((_e, _h, root) => FREE_MAIL_DOMAINS.includes(root));
    if (t.kind === "pick") return { email: t.email, reason: "free_mail" };
    if (t.kind === "ambiguous") return { email: null, reason: "ambiguous_multiple" };
  }

  // (d) any other own-looking (non-directory) domain
  {
    const t = tier(() => true);
    if (t.kind === "pick") return { email: t.email, reason: "own_domain" };
    if (t.kind === "ambiguous") return { email: null, reason: "ambiguous_multiple" };
  }

  return { email: null, reason: "no_acceptable_email" };
}

// ─── Brave search ────────────────────────────────────────────────────────────

export interface BraveResult {
  title: string;
  url: string;
  description: string;
}

/**
 * Call the Brave Web Search API. Network — NOT covered by unit tests.
 * GET https://api.search.brave.com/res/v1/web/search?q=...&count=...&country=NO
 * Headers: Accept: application/json, X-Subscription-Token: <key>.
 * Parses web.results[] → {title, url, description}. Throws on non-200.
 * (Free tier is ~1 req/sec — the caller paces.)
 */
export async function braveSearch(
  query: string,
  key: string,
  count = 5,
): Promise<BraveResult[]> {
  const url =
    "https://api.search.brave.com/res/v1/web/search" +
    `?q=${encodeURIComponent(query)}` +
    `&count=${encodeURIComponent(String(count))}` +
    "&country=NO";

  const resp = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": key,
    },
    signal: AbortSignal.timeout(10_000),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(
      `Brave search failed: HTTP ${resp.status}${body ? ` ${body.slice(0, 200)}` : ""}`,
    );
  }

  const data = (await resp.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };
  const results = data?.web?.results ?? [];
  return results
    .filter((r) => r && typeof r.url === "string" && r.url.length > 0)
    .map((r) => ({
      title: String(r.title ?? ""),
      url: String(r.url),
      description: String(r.description ?? ""),
    }));
}

// ─── candidate ranking ───────────────────────────────────────────────────────

/**
 * Rank Brave results by how many distinct name stems appear in
 * (title + description + url), keep score > 0, sort descending, return the top 2
 * URLs. PURE.
 *
 * Hub/aggregator domains are intentionally NOT excluded here — a hub sub-page
 * that is genuinely about the producer is a fine candidate; the confirm + email
 * steps enforce safety downstream.
 */
export function rankCandidates(
  results: BraveResult[],
  producerName: string,
): string[] {
  const stems = nameStems(producerName);
  if (stems.length === 0) return [];

  const scored = results
    .map((r) => {
      const hay = stripNorwegianAccents(
        `${r.title ?? ""} ${r.description ?? ""} ${r.url ?? ""}`.toLowerCase(),
      );
      let score = 0;
      for (const st of stems) {
        if (hay.includes(st)) score++;
      }
      return { url: r.url, score };
    })
    .filter((s) => s.score > 0 && s.url);

  // stable sort: score desc, original order preserved for ties
  scored.sort((a, b) => b.score - a.score);

  return scored.slice(0, 2).map((s) => s.url);
}

// ─── Crawl layer (orchestrator-pr-12) ───────────────────────────────────────
//
// MOVED here from routes/admin-search-enrich.ts so the same crawl path can be
// the default `crawl` dependency for BOTH the inline route and the background
// sweep. The SSRF guard + same-host /kontakt + /om-oss behaviour are preserved
// EXACTLY as in the route (do not weaken them).

const FETCH_TIMEOUT_MS = 8_000;
const UA = "Lokal-RFB-Scraper/1.0 (+https://rettfrabonden.com)";

// Bug fix (2026-08-17, dev-request search-enrich-css-favicon-extraction-
// guards-parallel-gap): known image/icon file extensions that show up as the
// final segment of a `<link rel="icon" href="favicon@2x.png">`-style
// filename. The bare-email regex fallback below is TLD-shape-only ("2+
// letters"), so "png"/"ico"/etc. satisfy it; this guard rejects those
// specifically because they are icon filenames, not real domains. Same set
// as marketplace.extractEmail's PR #629 fix.
const EMAIL_ICON_EXTENSIONS = new Set([
  "png", "ico", "jpg", "jpeg", "svg", "gif", "webp", "bmp",
]);

/** Collect ALL candidate emails from HTML (mailto: links first, then bare). */
export function extractEmails(html: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (e: string) => {
    const lc = e.toLowerCase();
    if (!seen.has(lc)) {
      seen.add(lc);
      out.push(lc);
    }
  };
  const mailtoRe = /mailto:([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/gi;
  let m: RegExpExecArray | null;
  while ((m = mailtoRe.exec(html)) !== null) push(m[1]!);
  const bareRe = /\b([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})\b/g;
  while ((m = bareRe.exec(html)) !== null) {
    const candidate = m[1]!.toLowerCase();
    // Reject a bare-fallback candidate whose domain's final segment (the
    // TLD position) is a known image/icon file extension — e.g.
    // "favicon@2x.png" from an <link rel="icon" href="..."> attribute. This
    // guard applies ONLY to the bare-regex fallback path (mailto: candidates
    // are already pushed above, unaffected).
    const domain = candidate.split("@")[1] ?? "";
    const tld = domain.split(".").pop() ?? "";
    if (EMAIL_ICON_EXTENSIONS.has(tld)) continue;
    push(candidate);
  }
  return out;
}

/** Normalise a Norwegian phone to 8 digits (mirrors marketplace.normalisePhone). */
function normalisePhoneHtml(raw: string): string {
  return raw
    .replace(/^\+47/, "")
    .replace(/^0047/, "")
    .replace(/^\+/, "")
    .replace(/[\s\-().]/g, "")
    .replace(/\D/g, "");
}

/**
 * Context gate for an 8-digit phone candidate (dev-request 2026-09-22-telefon-
 * css-js-identifikator-falske-positiver): REJECT a candidate whose only
 * occurrence is embedded in a longer alphanumeric token — i.e. the digit
 * run is NOT bounded by a non-alphanumeric character on both sides. This
 * catches two live incident shapes that reached agent_knowledge.phone
 * unrejected:
 *   - Bjørke Gård (bjorkegard.no): "35267336" was actually the tail of a
 *     Facebook SDK config blob's `"facebookAppId":"314192535267336"` — an
 *     8-digit SLICE of a longer 15-digit run, so a digit sits immediately
 *     before the captured group.
 *   - Drivhuset Bageri & Gårdsutsalg (drivhusetbageri.no): "45352419" was
 *     the tail of a Wix-generated CSS class name `StylableButton2545352419`
 *     — again an 8-digit slice of a longer digit run welded directly onto
 *     letters, no separator anywhere.
 * A single "is either neighbour alphanumeric" check covers BOTH shapes (a
 * longer-than-8 digit run and a run welded onto a CSS/JS identifier) without
 * needing two separate rules — a genuine Norwegian phone number, however
 * it's written (with/without +47, with/without internal separators), is
 * never directly glued to a surrounding letter or digit with zero
 * separating punctuation/whitespace.
 *
 * `matchStart` is the start of the WHOLE regex match (which may include an
 * optional "+47"/"0047"/"47 " prefix) — not the start of the captured
 * 8-digit group — so a legitimate "+4791234567" (prefix glued directly to
 * the digits, no separator) is judged by what precedes the "+"/"0047"/"47",
 * not by the prefix's own last digit. `groupEnd` IS the end of the captured
 * digit group, since nothing legitimate ever follows it inside the match.
 */
function phoneCandidateHasAlnumNeighbour(
  text: string,
  matchStart: number,
  groupEnd: number,
): boolean {
  const ALNUM = /[A-Za-z0-9]/;
  const before = matchStart > 0 ? text[matchStart - 1] : "";
  const after = groupEnd < text.length ? text[groupEnd] : "";
  return ALNUM.test(before) || ALNUM.test(after);
}

/** Collect ALL candidate phone numbers from HTML (mirrors marketplace.extractPhone). */
export function extractPhones(html: string): string[] {
  // Bug fix (2026-08-17, dev-request search-enrich-css-favicon-extraction-
  // guards-parallel-gap): drop <script>/<style> block CONTENT before the
  // generic tag-strip below — the tag-strip alone removes tags but not the
  // CSS/JS text between them, so a Tailwind arbitrary-value hex-alpha class
  // living inside a <style> block (e.g.
  // `.bg-\[\#79656569\]{background-color:#79656569}`) survives as 8 bare
  // digits and can pass the phone regex below. Same guard, same order, as
  // marketplace.extractPhone's PR #629 fix (this function was the second,
  // independent implementation PR #629 did not touch).
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ");
  const text = stripped.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  const re = /(?:\+47|0047|47[\s\-])?(\d{2}[\s\-]?\d{2}[\s\-]?\d{2}[\s\-]?\d{2})\b/g;
  const out: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const digits = normalisePhoneHtml(m[0]);
    if (digits.length !== 8 || /^(\d)\1{7}$/.test(digits)) continue;
    // dev-request 2026-09-22-telefon-css-js-identifikator-falske-positiver:
    // reject a candidate embedded in a longer alphanumeric token (a digit
    // run > 8 digits, or a run welded onto CSS/JS identifier letters) — see
    // phoneCandidateHasAlnumNeighbour() above for the two live incidents
    // this closes.
    const groupStart = m.index + (m[0].length - m[1].length);
    const groupEnd = groupStart + m[1].length;
    if (phoneCandidateHasAlnumNeighbour(text, m.index, groupEnd)) continue;
    if (seen.has(digits)) continue;
    seen.add(digits);
    out.push(digits);
  }
  return out;
}

/** Extract a page title from <title> or og:title. */
export function extractTitle(html: string): string {
  const og = html.match(
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
  );
  if (og && og[1]) return og[1].trim();
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (t && t[1]) return t[1].replace(/\s+/g, " ").trim();
  return "";
}

// ─── homepage CONTENT extraction (PR-A, 2026-06-16) ──────────────────────────
//
// PURE functions that extract the producer's OWN content from the confirmed
// homepage HTML the crawler already fetched. Today's customer complaints are
// because profile content (about / products / categories / business-type) is
// taken from google_places, not the producer's homepage — so Ingunnshage shows
// as "hagekonsulent" not a "besøkshage", Grette as a meat producer not an
// andelslandbruk (vegetables), Fløy Bakeri lists "lefser" it does not make, and
// Bomstad shows shrimp not goat. These extractors give the writer a HOMEPAGE
// source for content so it can be PREFERRED over google_places. No LLM, no new
// network — they read the same `html`/`contentText` the crawler already has, and
// only run on a CONFIRMED producer page (provenance guaranteed by the caller).

// ── HTML entity decoding (shared) ────────────────────────────────────────────
// dev-request 2026-08-19-vcard-tooltip-entity-decode-oppfolging, goal 3:
// extractVisibleText(), extractProseText() and summarizeAbout() each carried
// their OWN hand-rolled `.replace()` chain over a partial, and slowly
// DIVERGING, entity list — so a producer page written with `&#8211;` or
// `&ndash;` (both extremely common in CMS copy) landed the raw entity text in
// about_text/description. One decoder, three call sites, so the list can never
// drift again.
const HTML_NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: "&",
  // NB: a plain SPACE, not U+00A0 — every call site collapses whitespace right
  // after decoding, and the pre-existing chains all mapped &nbsp; to " ".
  nbsp: " ",
  quot: '"',
  apos: "'",
  // Letters and punctuation: the list the display decoder uses too, so a name
  // this one lacks can no longer be stored as a code («Caf&eacute;»).
  ...TEXT_NAMED_ENTITIES,
});

// One alternation covering hex-numeric, decimal-numeric and named references.
// The length bounds are anti-pathology guards, not correctness limits: a valid
// code point never needs more than 6 hex / 7 decimal digits, and no named
// entity is 32+ chars.
const HTML_ENTITY_RE = /&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{0,31}));/g;

/**
 * Decode the HTML character references that show up in real producer-homepage
 * copy: decimal (`&#8211;`), hex (`&#x2013;`), and the named set above. PURE.
 *
 * SINGLE PASS, deliberately. `String.replace` never rescans what a replacement
 * produced, which is what makes `&amp;` safe here: `&amp;#8211;` matches the
 * `&amp;` at index 0, emits `&`, and resumes AFTER the `;` — so the trailing
 * `#8211;` is never re-examined and the result is the literal text `&#8211;`,
 * exactly as an HTML parser would render it. A chained-replace decoder that
 * expands `&amp;` first (as all three call sites used to) double-decodes that
 * input into a dash. The mirror case `&#38;amp;` → `&amp;` works for the same
 * reason.
 *
 * Unknown named entities (`&copy;`, `&lt;`, …) are left verbatim rather than
 * dropped — same as the chains this replaced.
 */
export function decodeHtmlEntities(input: string): string {
  if (!input) return "";
  if (!input.includes("&")) return input;
  return input.replace(HTML_ENTITY_RE, (match, hex?: string, dec?: string, name?: string): string => {
    if (hex !== undefined || dec !== undefined) {
      const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec as string, 10);
      // Out-of-range / NUL / lone-surrogate references are left as-is instead
      // of throwing (String.fromCodePoint would) or emitting an unpaired
      // surrogate that later JSON/DB writes would mangle.
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return match;
      if (cp >= 0xd800 && cp <= 0xdfff) return match;
      // Control characters get the SAME treatment (left verbatim, never
      // emitted). `&#8;` (BACKSPACE), `&#1;` and `&#127;` (DEL) are not
      // whitespace, so every call site's `\s+`-collapse steps straight over
      // them and they land in about_text/description and the DB. C0 minus
      // TAB/LF/CR, plus DEL and the C1 block — none of those are page copy
      // under any encoding.
      if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) return match;
      if (cp >= 0x7f && cp <= 0x9f) return match;
      // Icon-font glyphs («&#xE145;» in front of a phone number) are not text:
      // in any other font they are an empty box. Every call site collapses
      // whitespace afterwards.
      if (isPrivateUse(cp)) return " ";
      // NBSP: the numeric spellings (`&#160;` / `&#xA0;`) must decode
      // byte-identically to the named one (`&nbsp;`), which
      // HTML_NAMED_ENTITIES deliberately maps to a PLAIN space — every in-repo
      // call site collapses whitespace right after decoding, and this helper is
      // EXPORTED, so two spellings of the same character must not give a future
      // caller two different results.
      if (cp === 0xa0) return HTML_NAMED_ENTITIES.nbsp;
      // `&lt;`/`&gt;` are deliberately NOT in HTML_NAMED_ENTITIES; the numeric
      // spellings must agree, or `&#60;/script&#62;` becomes a real `</script>`.
      // Same inconsistency class as the NBSP guard above, but this one has a
      // live public sink: about_text flows through admin-knowledge into the
      // JSON-LD "description" that seo.ts emits inside a
      // <script type="application/ld+json"> element, so a decoded `</script>`
      // terminates that element early. Fixing it HERE, at the source, keeps the
      // two spellings byte-identical for every caller of this exported helper.
      if (cp === 0x3c || cp === 0x3e) return match;
      try {
        return String.fromCodePoint(cp);
      } catch {
        return match;
      }
    }
    const n = name as string;
    // Exact match first so the case-DISTINGUISHING Norwegian entities resolve
    // correctly (&AElig; → Æ, &aelig; → æ); lowercase fallback preserves the
    // case-insensitive tolerance the old /gi chains had for &NBSP; / &AMP;.
    if (Object.prototype.hasOwnProperty.call(HTML_NAMED_ENTITIES, n)) return HTML_NAMED_ENTITIES[n];
    const lower = n.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HTML_NAMED_ENTITIES, lower)) return HTML_NAMED_ENTITIES[lower];
    return match;
  });
}

/**
 * Strip a page to its visible text: drop <script>/<style>/<noscript>/<template>
 * blocks, remove all remaining tags, decode HTML entities (decodeHtmlEntities),
 * collapse whitespace, and cap at ~20k chars so a huge page can't blow up
 * downstream token scans. PURE.
 */
export function extractVisibleText(html: string): string {
  if (!html) return "";
  let h = html;
  // Drop non-visible blocks entirely (content inside them is never page copy).
  h = h
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template[\s\S]*?<\/template>/gi, " ");
  // Strip remaining tags, decode entities, collapse whitespace.
  const text = decodeHtmlEntities(h.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, 20_000);
}

/**
 * Depth-aware block remover: finds TOP-LEVEL (properly nested) `<tagA>...
 * </tagA>` / `<tagB>...</tagB>` regions for the given tag names — treating
 * all of them as ONE shared nesting family, so `<header><nav>...</nav>
 * </header>` (or a `<nav>` accidentally nested inside another `<nav>`) is
 * still recognized as a single region bounded by the outermost open/close —
 * and either removes each region outright (no `predicate`) or removes it
 * only when `predicate(blockHtmlIncludingTags)` returns true. A block that
 * never closes (malformed HTML) is treated as running to the end of the
 * string, which is the conservative choice: better to over-exclude possible
 * chrome than to leak it into prose. Self-closing tags (`<nav/>`) carry no
 * content and are ignored. PURE, no network/IO.
 */
function stripBlocksByTagNames(
  html: string,
  tagNames: readonly string[],
  predicate?: (blockHtml: string) => boolean,
): string {
  const namesPattern = tagNames.join("|");
  // NOTE: the tag-name alternation is followed by `(?![\w-])` rather than a
  // plain `\b` — `\b` treats `-` as a non-word-boundary character, so a bare
  // `\b` after e.g. `nav` would ALSO match the start of a hyphenated custom
  // element like `<nav-carousel>` or `<header-widget>`, silently swallowing
  // that element's real content as if it were chrome. The lookahead requires
  // the next character to be neither a word char nor `-`, so it still matches
  // `<nav>`, `<nav >`, `<nav class="x">`, `<NAV>`, `</nav>` etc. but rejects
  // `<nav-carousel>`/`<header-widget>`.
  const tagRe = new RegExp(`<(/?)(?:${namesPattern})(?![\\w-])[^>]*?(/?)>`, "gi");
  let depth = 0;
  let blockStart = -1;
  const ranges: Array<[number, number]> = [];
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html))) {
    const isClosing = m[1] === "/";
    const isSelfClosing = m[2] === "/";
    if (isSelfClosing) continue; // empty element, nothing to exclude
    if (!isClosing) {
      if (depth === 0) blockStart = m.index;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && blockStart !== -1) {
        ranges.push([blockStart, m.index + m[0].length]);
        blockStart = -1;
      }
    }
  }
  if (depth > 0 && blockStart !== -1) ranges.push([blockStart, html.length]);
  if (ranges.length === 0) return html;

  let out = "";
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (!predicate || predicate(html.slice(start, end))) {
      out += html.slice(cursor, start) + " ";
      cursor = end;
    }
  }
  out += html.slice(cursor);
  return out;
}

/**
 * True if a `<ul>`/`<ol>` block (HTML including its own tags) is a rendered
 * NAV MENU disguised as a list rather than a real content list: at least 3
 * `<a>` tags, the total text living inside those anchors is ≥60% of all the
 * block's visible text, AND none of the individual anchors reads like a full
 * sentence (as opposed to a nav label). This is the classic "nav-menu-glued-
 * to-a-real-sentence" shape (a horizontal/vertical link list with almost no
 * non-link words, each link a one-or-two-word label like "Hjem" / "Om oss" /
 * "Kontakt oss" / "Åpningstider") — as opposed to a genuine product/
 * ingredient list where every `<li>` links to its own detail page but wraps
 * a full descriptive sentence (e.g. "Poteter fra egen åker, høstet i går").
 * Anchor count and link-density ratio alone can't tell those two shapes
 * apart — a 3-item "shop our products" list with a real sentence per anchor
 * trips both thresholds just like a nav menu does — so per-anchor text
 * length is a third, required signal.
 *
 * This is a per-anchor MAX/count check, not an average: an average is
 * trivially defeated by a realistic mixed shape where each product row pairs
 * a long descriptive title-link with a separate short call-to-action link
 * ("Kjøp" / "Se her") — e.g. anchors of length [49, 53, 4, 6] average 28,
 * under a naive "<30" mean threshold, even though half the anchors are full
 * product sentences. A genuine nav menu essentially never has even ONE
 * anchor whose text reaches sentence length, let alone two, so requiring
 * that FEWER THAN 2 anchors meet/exceed LONG_ANCHOR_LEN is robust both to
 * that minority-of-short-CTAs shape (a mean or median — median of
 * [4,6,49,53] is 27.5 — is defeated by the same repro) AND to a nav menu
 * that glues on a single genuinely long "view all products"-style link
 * alongside its short chrome labels (e.g. "Hjem"/"Om oss"/"Kontakt" plus one
 * ~35-char link): one long anchor alone isn't enough to call it a product
 * list — it takes at least two. PURE.
 */
function isHighLinkDensityBlock(blockHtml: string): boolean {
  const anchors = blockHtml.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) || [];
  if (anchors.length < 3) return false;
  const stripTags = (s: string): string => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const anchorTextLens: number[] = [];
  let anchorTextLen = 0;
  for (const a of anchors) {
    const len = stripTags(a.replace(/^<a\b[^>]*>/i, "").replace(/<\/a>\s*$/i, "")).length;
    anchorTextLens.push(len);
    anchorTextLen += len;
  }
  const totalTextLen = stripTags(blockHtml).length;
  if (totalTextLen < 15) return false;
  if (anchorTextLen / totalTextLen < 0.6) return false;
  // Nav-label-short check: genuine nav items ("Om oss", "Kontakt oss",
  // "Åpningstider") are all well under this; a real product-sentence anchor
  // (e.g. "Poteter fra egen åker, høstet i går") is well over it. At least
  // TWO anchors at/above this length is decisive: real nav menus don't mix
  // in multiple full-sentence links, so their presence means this is a
  // product list, not a nav menu — even if most OTHER anchors in the same
  // block are short CTA links like "Kjøp"/"Se her". A single long anchor is
  // NOT enough on its own: a nav menu can glue on one "view all products"-
  // style link alongside its short chrome labels without ceasing to be nav.
  const LONG_ANCHOR_LEN = 20;
  const longAnchorCount = anchorTextLens.filter((len) => len >= LONG_ANCHOR_LEN).length;
  return longAnchorCount < 2;
}

/**
 * Structure-aware sibling of extractVisibleText(), used ONLY as the body-
 * prose fallback inside summarizeAbout()/summarizeVisit() (NOT a replacement
 * for extractVisibleText() itself, which stays exactly as-is for its other
 * callers — opening-hours/business-type/product extraction — where footer
 * text is often genuinely relevant, e.g. opening hours living in a
 * `<footer>`). Same drop-script/style/noscript/template + entity-decode +
 * whitespace-collapse + ~20k-char-cap contract as extractVisibleText(), but
 * ADDITIONALLY, before flattening tags to text:
 *   1. drops `<nav>`/`<header>`/`<footer>`/`<aside>` blocks entirely
 *      (nesting-aware — see stripBlocksByTagNames), and
 *   2. drops `<ul>`/`<ol>` blocks that are themselves a disguised nav menu
 *      (high link-density — see isHighLinkDensityBlock).
 *
 * This targets the Draopar production bug directly: a homepage whose nav
 * menu (rendered as a `<nav>` OR as a bare link-heavy `<ul>` outside any
 * semantic landmark) sat right next to the one real prose sentence, and the
 * old blind extractVisibleText() + the "one real-prose-signal-word ⇒ trust
 * the whole block" quality-gate loophole let the glued-together nav junk
 * through as the producer's about_text. PURE, no network/IO.
 */
// Perf safety cap: stripBlocksByTagNames()'s tag scanner and
// isHighLinkDensityBlock()'s anchor-counting regex are both applied to the
// RAW (pre-flatten) HTML, before the ~20k-char final-output cap below ever
// kicks in. A malformed/adversarial homepage full of unclosed `<a>` tags
// inside a `<ul>`/`<ol>` makes the anchor regex's backtracking search for a
// matching `</a>` scale quadratically with the unclosed-tag count (measured:
// 2k/4k/8k/16k unclosed anchors → 14ms/56ms/208ms/801ms, a clean 4x-per-
// doubling curve) — cheap for a normal page, but potentially seconds-long
// for one bad fetch in a per-provider content-refresh sweep with no size cap
// upstream. Bounding the slice BEFORE any tag-stripping/link-density scan
// keeps worst-case scan cost flat regardless of how large/broken the input
// HTML is.
export const MAX_PROSE_SCAN_LEN = 25_000;

export function extractProseText(html: string): string {
  if (!html) return "";
  const text = flattenHtmlToText(proseHtmlOf(html));
  return text.slice(0, 20_000);
}

/**
 * extractProseText's HTML stage, before tags are flattened to text: the
 * scan-length cap, the script/style/noscript/template drop, the
 * nav/header/footer/aside drop and the disguised-nav-menu <ul>/<ol> drop.
 * Shared by extractProseText and extractProseParagraphs so both read the
 * page with the same chrome removed. PURE.
 */
function proseHtmlOf(html: string): string {
  let h = html.slice(0, MAX_PROSE_SCAN_LEN);
  h = h
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template[\s\S]*?<\/template>/gi, " ");
  h = stripBlocksByTagNames(h, ["nav", "header", "footer", "aside"]);
  h = stripBlocksByTagNames(h, ["ul", "ol"], isHighLinkDensityBlock);
  return h;
}

/** Tags → spaces, entities decoded, whitespace collapsed (extractProseText's last step). PURE. */
function flattenHtmlToText(h: string): string {
  return decodeHtmlEntities(h.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

// Block-level boundaries for extractProseParagraphs. Inline markup (<a>,
// <strong>, <span>, <br>, …) is NOT a boundary: it is flattened to a space
// inside its paragraph, exactly as extractProseText does.
const PROSE_BLOCK_BOUNDARY_RE =
  /<\/?(?:p|div|h[1-6]|li|dd|dt|section|article|main|blockquote|figure|figcaption|table|tr|td|th|hr)(?![\w-])[^>]*>/gi;

/**
 * extractProseText split into its block-level pieces (paragraphs, headings,
 * list items, …), each flattened the same way, in page order, empty pieces
 * dropped. Same chrome removal as extractProseText (proseHtmlOf). PURE.
 *
 * dev-request 2026-10-27-rfb-berikelse-om-oss-sider-til-beskrivelse, spec 2:
 * extractProseText collapses the whole page into one line, so «the first 2–3
 * substantial paragraphs of the about page» cannot be read from it.
 */
export function extractProseParagraphs(html: string): string[] {
  if (!html) return [];
  return proseHtmlOf(html)
    .split(PROSE_BLOCK_BOUNDARY_RE)
    .map(flattenHtmlToText)
    .filter((s) => s.length > 0);
}

/** summarizeAboutPageProse's default cap (spec 2: «tak på for eksempel 500 tegn»). */
export const ABOUT_PAGE_PROSE_MAX_CHARS = 500;
/** A paragraph shorter than this is a heading/caption/CTA, not prose. */
export const ABOUT_PAGE_PROSE_MIN_PARAGRAPH_CHARS = 60;
/** At most this many paragraphs are joined. */
export const ABOUT_PAGE_PROSE_MAX_PARAGRAPHS = 3;

/**
 * DETERMINISTIC, extractive about-text candidate from an «Om oss»/«Om gården»/
 * «Historie»/«About» sub-page (dev-request 2026-10-27-rfb-berikelse-om-oss-
 * sider-til-beskrivelse, spec 2). PURE, no generative text.
 *
 * Unlike summarizeAbout it ignores og:description/meta description — on most
 * CMS sites those are the same site-wide text as the homepage, which is the
 * thing this candidate is meant to improve on. Instead it takes the first
 * ABOUT_PAGE_PROSE_MAX_PARAGRAPHS substantial prose paragraphs of the page
 * (extractProseParagraphs — nav/header/footer/aside and nav-menu lists
 * removed), in page order. A paragraph counts when it is at least
 * ABOUT_PAGE_PROSE_MIN_PARAGRAPH_CHARS long, has a sentence ending and clears
 * classifyAboutCheapBar at that length (not boilerplate/cookie text, not
 * mangled, Norwegian); exact repeats are skipped. The joined text is cut to
 * `maxChars`: at the last sentence end when that keeps at least 40% of it,
 * else at the last word boundary. "" when no paragraph qualifies. The
 * caller's quality/substantiation/code/spam guards still apply.
 */
export function summarizeAboutPageProse(html: string, maxChars: number = ABOUT_PAGE_PROSE_MAX_CHARS): string {
  if (!html) return "";
  const picked: string[] = [];
  const seen = new Set<string>();
  for (const p of extractProseParagraphs(html)) {
    if (picked.length >= ABOUT_PAGE_PROSE_MAX_PARAGRAPHS) break;
    if (p.length < ABOUT_PAGE_PROSE_MIN_PARAGRAPH_CHARS) continue;
    if (!/[.!?…](?:["»”)]*)(?:\s|$)/.test(p)) continue;
    if (classifyAboutCheapBar(p, ABOUT_PAGE_PROSE_MIN_PARAGRAPH_CHARS) !== "ok") continue;
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(p);
  }
  if (picked.length === 0) return "";
  const joined = picked.join(" ");
  if (joined.length <= maxChars) return joined;
  const slice = joined.slice(0, maxChars);
  let sentenceEnd = -1;
  for (const m of slice.matchAll(/[.!?…](?:["»”)]*)(?=\s|$)/g)) sentenceEnd = m.index! + m[0].length;
  if (sentenceEnd >= Math.floor(maxChars * 0.4)) return slice.slice(0, sentenceEnd).trim();
  const lastSpace = slice.lastIndexOf(" ");
  return (lastSpace > Math.floor(maxChars * 0.4) ? slice.slice(0, lastSpace) : slice).trim();
}

// Norwegian → category vocabulary, mirroring the platform's canonical map in
// services/marketplace-registry.ts (categoryMap) and routes/seo.ts
// (CATEGORY_MAP). Kept local (dependency-free) so this module stays a leaf
// importer of cross-source-validator only. The 11 category keys MUST map onto
// the platform set (PRODUCT_KEY_TO_PLATFORM below): vegetables, fruit,
// berries, dairy, eggs, meat, fish, bread, honey, herbs, beverages.
//
// Keywords may be written in normal Norwegian spelling: the list is folded at
// load (CONTENT_CATEGORY_LEXICON below) through the SAME lowercase +
// stripNorwegianAccents the page text gets in extractProductMentions, so both
// sides always compare in one form. dev-request 2026-10-15-kategori-
// nokkelord-ae-og-drikke: the berry/pear words used to be written "bar",
// "jordbar", "pare" — but the folding turns æ into "ae" ("bær" → "baer"), so
// they never matched Norwegian text, and the bare "bar" only ever matched the
// English/Norwegian "bar" (kaffebar, bar). The accent-less compounds stay as
// a fallback where they mean nothing else ("bringebar"); "bar", "pare" and
// "parer" (also the verb "pare", to mate) are gone.
const CONTENT_CATEGORY_LEXICON_SOURCE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["vegetables", [
    "gronnsaker", "gronnsak", "gront", "vegetables", "poteter", "potet",
    "gulrotter", "gulrot", "lok", "kal", "tomat", "tomater", "agurk",
    "brokkoli", "blomkal", "squash", "paprika", "selleri", "purre", "spinat",
    "salat", "reddik", "gresskar", "mais", "erter", "bonner", "rodbeter",
    "nepe", "pastinakk", "andelslandbruk",
  ]],
  ["fruit", [
    "frukt", "fruit", "epler", "eple", "pærer", "pære", "plommer", "plomme",
    "kirsebær", "kirsebar", "moreller", "rips", "stikkelsbær", "stikkelsbar", "druer",
  ]],
  ["berries", [
    "bær", "berries", "jordbær", "blåbær", "bringebær", "tyttebær", "solbær",
    "markjordbær", "multe", "multer",
    // accent-less spellings (no other meaning)
    "jordbar", "blabar", "bringebar", "tyttebar", "solbar", "markjordbar",
  ]],
  ["dairy", [
    "meieri", "dairy", "melk", "ost", "smor", "yoghurt", "flote", "romme",
    "brunost", "hvitost", "geitost", "pultost", "gamalost", "smoreost",
    "ysteri", "ysteriet",
  ]],
  ["eggs", ["egg", "eggs", "frittgaende"]],
  ["meat", [
    "kjott", "meat", "lam", "lammekjott", "svin", "svinekjott", "storfe",
    "storfekjott", "kylling", "vilt", "elg", "hjort", "rein", "reinsdyr",
    "polser", "spekemat", "fenalar", "ribbe", "pinnekjott", "geitekjott",
  ]],
  ["fish", [
    "fisk", "fish", "sjomat", "laks", "torsk", "reker", "krabbe", "blaskjell",
    "orret", "roye", "sei", "hyse", "kveite", "steinbit", "torrfisk",
    "klippfisk", "lutefisk", "rakfisk", "gravlaks",
  ]],
  ["bread", [
    "brod", "bread", "bakervarer", "bakeri", "lefse", "lefser", "flatbrod",
    "rundstykker", "boller", "kanelboller", "surdeig", "grovbrod",
  ]],
  ["honey", ["honning", "honey", "birokt"]],
  ["herbs", ["urter", "herbs", "krydder", "dill", "persille", "basilikum", "timian"]],
  // Drinks a farm sells. Only words that mean nothing else: NOT the bare
  // "sider" (also the plural of "side", a web page — the WordPress "Sider"
  // widget, "andre sider"), NOT the bare "most" (English "most": "is most
  // famous", "what we love most", "most visitors" — the refresh also reads
  // English /about pages) and NOT the bare "saft" (café noise: "kaffe og saft
  // i kafeen"). The cidery itself ("sideri") and the Norwegian compounds
  // carry it.
  ["beverages", [
    "sideri", "eplesider", "pæresider", "cider", "eplecider",
    "eplemost", "pæremost", "juice", "eplejuice",
    "eplesaft", "bringebærsaft", "solbærsaft", "rabarbrasaft", "hyllebærsaft", "hylleblomstsaft",
  ]],
];

/** Same fold as the page text in extractProductMentions. */
function foldContentKeyword(kw: string): string {
  return stripNorwegianAccents(kw.toLowerCase());
}

const CONTENT_CATEGORY_LEXICON: ReadonlyArray<readonly [string, readonly string[]]> = CONTENT_CATEGORY_LEXICON_SOURCE.map(
  ([category, keywords]) => [category, Array.from(new Set(keywords.map(foldContentKeyword)))] as const,
);

/** Whole-word pattern per (folded) keyword, built once. */
const CONTENT_KEYWORD_PATTERNS: ReadonlyMap<string, RegExp> = new Map(
  CONTENT_CATEGORY_LEXICON.flatMap(([, keywords]) =>
    keywords.map((kw): [string, RegExp] => [kw, new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`)]),
  ),
);

/**
 * Detect distinctive Norwegian BUSINESS-TYPE tokens that appear in the page
 * text. Reuses the curated lexicon from cross-source-validator
 * (DISTINCTIVE_SPECIALIST_TOKENS plus the gård-family BENIGN_BUSINESS_TOKENS),
 * matched on accent-stripped, word-boundary terms. Returns the distinct tokens
 * found, in lexicon order. Small curated lexicon — NO LLM. PURE.
 *
 * This is the signal that fixes the wrong-business-type complaints: a page that
 * says "besøkshage" / "andelslandbruk" / "ysteri" tells the writer the real
 * business type so it can override a wrong google_places category.
 */
export function extractBusinessTypeTokens(text: string): string[] {
  if (!text) return [];
  const hay = stripNorwegianAccents(text.toLowerCase());
  const out: string[] = [];
  const seen = new Set<string>();
  // DISTINCTIVE first (high-signal), then BENIGN gård-family (low-signal but
  // still useful provenance that the page is a farm's own site).
  for (const set of [DISTINCTIVE_SPECIALIST_TOKENS, BENIGN_BUSINESS_TOKENS]) {
    for (const tok of set) {
      if (seen.has(tok)) continue;
      // Whole-word match (tokens are already accent-stripped/lowercase).
      const re = new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      if (re.test(hay)) {
        seen.add(tok);
        out.push(tok);
      }
    }
  }
  return out;
}

/**
 * Match product/category nouns in the page text against the platform's category
 * vocabulary and return the NORMALIZED category hits (e.g. "vegetables",
 * "meat"), in canonical order, deduped. Word-boundary, accent-stripped matching
 * mirrors marketplace-registry's category detection. PURE.
 *
 * "vi dyrker grønnsaker i vårt andelslandbruk" → ["vegetables"]
 * "ferskt geitekjøtt fra egen gård"            → ["meat"]
 */
export function extractProductMentions(text: string): string[] {
  if (!text) return [];
  const hay = stripNorwegianAccents(text.toLowerCase());
  const out: string[] = [];
  for (const [category, keywords] of CONTENT_CATEGORY_LEXICON) {
    for (const kw of keywords) {
      if (CONTENT_KEYWORD_PATTERNS.get(kw)!.test(hay)) {
        if (!out.includes(category)) out.push(category);
        break; // one hit is enough to include the category
      }
    }
  }
  return out;
}

/**
 * Extract the page's meta-level descriptions — og:description and
 * <meta name="description"> — decoded, whitespace-collapsed, in priority
 * order (og first, matching summarizeAbout's long-standing preference),
 * deduped, empty entries dropped. Returns [] when the page carries neither.
 * Uncapped: callers apply their own length policy (summarizeAbout caps at
 * ~300 chars; the wrong_content_rate judge feeds it into a 4000-char
 * combined-text cap). PURE.
 *
 * Pulled out of summarizeAbout (dev-request 2026-06-23-experiences-richer-
 * profiles, slice F2) so the wrong_content_rate holdout judge can see the
 * SAME meta content the description writer's primary extraction path reads —
 * a description faithfully derived from a page's meta description used to
 * score MISMATCH because the judged text was body-only (visibleTextOf) and
 * the meta content lives in an HTML attribute, invisible to it.
 */
export function extractMetaDescriptions(html: string): string[] {
  if (!html) return [];
  // Shared decoder (see decodeHtmlEntities): covers everything the previous
  // local chain in summarizeAbout used to — &quot; and &#39; included, the
  // latter via the generic numeric-reference branch.
  const decode = decodeHtmlEntities;
  const clean = (raw: string | undefined): string =>
    raw ? decode(raw).replace(/\s+/g, " ").trim() : "";

  // og:description (property OR name, attribute order tolerant).
  const ogContentFirst = html.match(
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:description["']/i,
  );
  const ogPropFirst = html.match(
    /<meta[^>]+(?:property|name)=["']og:description["'][^>]+content=["']([^"']+)["']/i,
  );
  const og = clean(ogPropFirst?.[1] ?? ogContentFirst?.[1]);

  // <meta name="description">.
  const mdPropFirst = html.match(
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i,
  );
  const mdContentFirst = html.match(
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i,
  );
  const md = clean(mdPropFirst?.[1] ?? mdContentFirst?.[1]);

  const out: string[] = [];
  if (og) out.push(og);
  if (md && md !== og) out.push(md);
  return out;
}

/**
 * Produce a DETERMINISTIC extractive "about" summary from the page HTML:
 *   1. prefer og:description, else <meta name="description">
 *      (via extractMetaDescriptions above),
 *   2. else the first meaningful visible paragraph (≥40 chars) of body text.
 * Whitespace-collapsed, decoded, capped at ~300 chars (cut on a word boundary).
 * No generative text — purely extractive. PURE.
 */
export function summarizeAbout(html: string): string {
  if (!html) return "";
  const cap = (s: string): string => {
    const t = s.replace(/\s+/g, " ").trim();
    if (t.length <= 300) return t;
    const slice = t.slice(0, 300);
    const lastSpace = slice.lastIndexOf(" ");
    return (lastSpace > 200 ? slice.slice(0, lastSpace) : slice).trim();
  };

  // (1)+(2) og:description, else <meta name="description"> — the shared
  // extractor returns them in exactly that priority order.
  const metas = extractMetaDescriptions(html);
  if (metas.length > 0) return cap(metas[0]!);

  // (3) first meaningful visible paragraph of body text (structure-aware:
  // nav/header/footer/aside chrome and disguised nav-menu <ul>/<ol> blocks
  // excluded — see extractProseText doc comment).
  const visible = extractProseText(html);
  if (!visible) return "";
  // Split into sentence-ish chunks and take the first that is substantive.
  for (const chunk of visible.split(/(?<=[.!?])\s+/)) {
    const c = chunk.trim();
    if (c.length >= 40) return cap(c);
  }
  // Fallback: the leading slice of visible text.
  return cap(visible);
}

// ─── Parked/for-sale-domain page detector (dev-request 2026-06-23-
// experiences-richer-profiles, faithfulness-inflow slice, 2026-08-25) ────────
//
// A provider domain that has LAPSED and been re-registered by a parking
// service still fetches with HTTP 200 and often carries a meta description —
// so summarizeAbout() happily extracts registrar/marketplace boilerplate and
// the content-refresh writer stores it as a per-experience description.
// Live incident: sirdal.com is a parked domain and its parking text became
// an experience's description. The dental vertical's classifyHjemmeside()
// (dental-hjemmeside-classifier.ts) only catches the rare case where the
// URL's own HOSTNAME is a parking service; its own doc comment names the
// common case — a normal-looking domain that RESOLVES to a parking page —
// as needing a live fetch, which is exactly the position this content-level
// detector sits in (the page is already fetched).
//
// CONSERVATIVE by design (a false positive costs a real provider its
// enrichment fetch): flags only when BOTH hold —
//   1. the page's visible text is TINY (< PARKED_PAGE_MAX_VISIBLE_CHARS) —
//      parking lander pages are one headline + one sales CTA, while a real
//      producer homepage practically always carries nav + footer + prose
//      well past this bound; and
//   2. that text contains a telltale domain-parking/for-sale phrase
//      (English + Norwegian registrar boilerplate).
// A large page mentioning "domain is for sale" in e.g. a blog post about
// domains is NOT flagged (fails 1); a small-but-real "under construction"
// producer page without sales boilerplate is NOT flagged (fails 2).
const PARKED_PAGE_MAX_VISIBLE_CHARS = 1500;
const PARKED_PAGE_PHRASES: readonly string[] = [
  // English registrar/marketplace boilerplate
  "domain is for sale",
  "this domain is for sale",
  "buy this domain",
  "purchase this domain",
  "domain may be for sale",
  "the domain owner is offering it for sale",
  "domain parking",
  "parked domain",
  "this web page is parked",
  "parked free",
  // Norwegian registrar boilerplate
  "domenet er til salgs",
  "dette domenet er til salgs",
  "kjop dette domenet", // accents pre-stripped below — matches "kjøp dette domenet"
  "domenet kan vaere til salgs",
  "domenet er parkert",
  "dette domenet er parkert",
  "domenet er registrert av",
];

/**
 * True when a fetched page looks like a parked/for-sale domain lander rather
 * than the provider's real site — see the block comment above for the exact
 * two-signal rule and its safety posture. Callers must treat a parked page
 * as a FAILED fetch (extract nothing, write nothing): parking text is
 * content about the DOMAIN MARKET, never about the provider. PURE.
 */
export function looksLikeParkedDomainPage(html: string): boolean {
  if (!html) return false;
  const visible = extractVisibleText(html);
  if (visible.length >= PARKED_PAGE_MAX_VISIBLE_CHARS) return false;
  const hay = stripNorwegianAccents(visible.toLowerCase());
  return PARKED_PAGE_PHRASES.some((phrase) => hay.includes(phrase));
}

// ─── Theme-spam (hijacked-domain) page detector ─────────────────────────────
// dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-beskrivelser.
// Sibling of looksLikeParkedDomainPage above, for the OTHER thing a lapsed
// producer domain turns into: an online-casino affiliate site. Live
// 2026-09-16: mollerensylvia.no, mosboengaard.no, valdresvilt.com and
// halaas-gardsutsalg.com all answer HTTP 200 with titles like «Beste casino
// på nett i 2026» and 64–270 gambling words on the front page. Such a page
// passes every liveness check, and its meta description is exactly what
// summarizeAbout() extracts — which is how the copy reached
// agent_knowledge.about and, from there, every public surface.
//
// Rule (PURE, conservative — a false positive costs a real producer its
// enrichment fetch, a false negative puts gambling copy on a food profile):
//   1. the <title> or a meta description trips looksLikeThemeSpam(), OR
//   2. the opening visible text (first THEME_SPAM_PAGE_TEXT_CHARS chars)
//      carries >= THEME_SPAM_PAGE_MIN_STRONG_HITS STRONG gambling phrases.
// A real producer page that mentions "casino" once in a blog post fails
// both. Callers treat a spam page exactly like a FAILED fetch: extract
// nothing, write nothing.
export const THEME_SPAM_PAGE_TEXT_CHARS = 5000;
export const THEME_SPAM_PAGE_MIN_STRONG_HITS = 3;

export function pageLooksLikeThemeSpam(html: string): boolean {
  if (!html) return false;
  const title = extractTitle(html);
  if (title && looksLikeThemeSpam(title)) return true;
  for (const meta of extractMetaDescriptions(html)) {
    if (looksLikeThemeSpam(meta)) return true;
  }
  const visible = extractVisibleText(html).slice(0, THEME_SPAM_PAGE_TEXT_CHARS);
  return countThemeSpamStrongHits(visible) >= THEME_SPAM_PAGE_MIN_STRONG_HITS;
}

// Norwegian visit/tasting keywords used by summarizeVisit() below — a page
// sentence/paragraph mentioning any of these is a reasonable signal that it
// describes what a gårdssalg visit actually includes (as opposed to generic
// "about us" prose picked up by summarizeAbout()).
const VISIT_KEYWORDS: readonly string[] = [
  "omvisning", "smaking", "besøk", "degustasjon", "tasting",
  "åpent gårdsutsalg", "gårdsbutikk",
  // dev-request 2026-09-07-drikke-berikelse-besokstekst-uttrekk-og-no-yield-
  // backoff, Del A1: drink-specific visit signals (taproom/utsalg/smaking-
  // adjacent vocabulary a drink producer's own site actually uses). NO
  // generic words ("velkommen", "bar" alone) — see the dev-request's own
  // false-positive warning; every entry here is drink-visit-specific.
  "taproom", "tap room", "gårdspub", "bryggeripub", "utsalg", "gårdsutsalg",
  "vinsmaking", "ølsmaking", "sidersmaking", "smaksprøve", "omvisninger",
  "besøkssenter", "besøk oss", "kom innom", "drop-in", "åpen gård",
];

/**
 * Produce a DETERMINISTIC extractive "visit" summary from the page HTML: scan
 * the visible body text for the first sentence/paragraph (≥40 chars) that
 * mentions a visit/tasting keyword (omvisning, smaking, besøk, degustasjon,
 * tasting, åpent gårdsutsalg, gårdsbutikk). Same shape as summarizeAbout() —
 * whitespace-collapsed, capped at ~300 chars on a word boundary — but scans
 * for visit-specific signal instead of og/meta description + first paragraph.
 * Returns "" if nothing found (same empty-string contract as summarizeAbout,
 * deliberately with NO leading-slice fallback — an unrelated first paragraph
 * is worse than no visit copy at all). No generative text — purely
 * extractive. PURE.
 */
export function summarizeVisit(html: string): string {
  if (!html) return "";
  const cap = (s: string): string => {
    const t = s.replace(/\s+/g, " ").trim();
    if (t.length <= 300) return t;
    const slice = t.slice(0, 300);
    const lastSpace = slice.lastIndexOf(" ");
    return (lastSpace > 200 ? slice.slice(0, lastSpace) : slice).trim();
  };
  // Structure-aware: nav/header/footer/aside chrome and disguised nav-menu
  // <ul>/<ol> blocks excluded — see extractProseText doc comment.
  const visible = extractProseText(html);
  if (!visible) return "";
  for (const chunk of visible.split(/(?<=[.!?])\s+/)) {
    const c = chunk.trim();
    if (c.length < 40) continue;
    const lower = c.toLowerCase();
    if (VISIT_KEYWORDS.some((kw) => lower.includes(kw))) return cap(c);
  }
  return "";
}

// Norwegian weekday names + a small set of 3-letter abbreviations (used only
// in an abbreviation-range like "man-fre") for extractOpeningHours() below.
// Plain substring/word matches — ASCII edges only (no \b immediately before
// an æ/ø/å character, which JS's \w-based \b treats as a non-word char and
// would silently fail to match after a preceding space).
const OPENING_HOURS_WEEKDAY_RE = /mandag|tirsdag|onsdag|torsdag|fredag|lørdag|søndag/gi;
const OPENING_HOURS_WEEKDAY_ABBR_RANGE_RE =
  /\b(?:man|tir|ons|tor|fre|lør|søn)\s?[-–]\s?(?:man|tir|ons|tor|fre|lør|søn)\b/gi;
const OPENING_HOURS_TIME_RE = /\d{1,2}[:.]\d{2}|\d{1,2}\s?[-–]\s?\d{1,2}/;
// Global variant of the same pattern, needed only where a caller must walk
// EVERY match position in the text (matchAll) rather than a single .test()
// — used by hasVisitLlmTrigger()'s proximity check below. Kept as a
// separate const (not a `.global`-flag mutation of OPENING_HOURS_TIME_RE)
// so the non-global regex's callers never trip over shared `g`-flag
// lastIndex state.
const OPENING_HOURS_TIME_RE_G = /\d{1,2}[:.]\d{2}|\d{1,2}\s?[-–]\s?\d{1,2}/g;
const OPENING_HOURS_WORDS_RE = /åpningstider|åpent/gi;

/**
 * Scan plain visible text (the caller passes the already-computed
 * extractVisibleText() output — this function does NOT fetch or parse HTML)
 * for a short snippet describing opening hours: a Norwegian weekday name (or
 * a "man-fre"-style abbreviation range) co-located with either a time pattern
 * (`\d{1,2}[:.]\d{2}` or `\d{1,2}-\d{1,2}`) or the literal words
 * "åpningstider"/"åpent" — or, failing that, "åpningstider"/"åpent"
 * co-located with a time pattern on its own (covers pages that state hours
 * without naming a weekday, e.g. "Åpningstider: 10-18 alle dager"). Returns a
 * trimmed, whitespace-collapsed snippet (capped ~200 chars) centered on the
 * first qualifying match, or null if nothing matches. PURE — no network, no
 * HTML parsing.
 */
export function extractOpeningHours(text: string): string | null {
  if (!text) return null;
  const WINDOW = 80;
  const CAP = 200;

  const buildSnippet = (idx: number, matchLen: number): string => {
    const start = Math.max(0, idx - WINDOW);
    const end = Math.min(text.length, idx + matchLen + WINDOW);
    let snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
    if (snippet.length > CAP) {
      const slice = snippet.slice(0, CAP);
      const lastSpace = slice.lastIndexOf(" ");
      snippet = (lastSpace > CAP - 50 ? slice.slice(0, lastSpace) : slice).trim();
    }
    return snippet;
  };
  const nearby = (re: RegExp, idx: number, len: number): boolean => {
    const start = Math.max(0, idx - WINDOW);
    const end = Math.min(text.length, idx + len + WINDOW);
    return re.test(text.slice(start, end));
  };

  // Trigger A: a weekday name/abbreviation-range co-located with a time
  // pattern OR the literal words "åpningstider"/"åpent".
  const weekdayMatches = [
    ...text.matchAll(OPENING_HOURS_WEEKDAY_RE),
    ...text.matchAll(OPENING_HOURS_WEEKDAY_ABBR_RANGE_RE),
  ].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  for (const m of weekdayMatches) {
    if (m.index === undefined) continue;
    if (nearby(OPENING_HOURS_TIME_RE, m.index, m[0].length) || nearby(/åpningstider|åpent/i, m.index, m[0].length)) {
      return buildSnippet(m.index, m[0].length);
    }
  }

  // Trigger B: "åpningstider"/"åpent" co-located with a time pattern (covers
  // pages with no explicit weekday name).
  for (const m of text.matchAll(OPENING_HOURS_WORDS_RE)) {
    if (m.index === undefined) continue;
    if (nearby(OPENING_HOURS_TIME_RE, m.index, m[0].length)) {
      return buildSnippet(m.index, m[0].length);
    }
  }

  return null;
}

// ─── hasVisitLlmTrigger (dev-request 2026-09-07-drikke-berikelse-besokstekst-
//     uttrekk-og-no-yield-backoff, Del A3) ─────────────────────────────────
// Free, deterministic yes/no gate for whether a page's crawled visible text
// is worth an LLM call for a GENERATED visit_text at all — mirrors
// extractOpeningHours()'s own role as "a free trigger, never the written
// value" (see that function's doc comment / spec C above), but for the
// visit-text generator (routes/opplevelser.ts's generateGardssalgVisit
// FromSource) rather than the opening-hours one. Fires on either:
//   - a VISIT_KEYWORDS hit (the A1 list above — drink-visit-specific, no
//     generic false-positive-prone words), OR
//   - a bare Norwegian weekday name (no time needed — a raw weekday mention
//     alone is a reasonable signal the page discusses when the place is
//     open/visitable), OR
//   - a clock-time-like token (e.g. "10:00" or "10-18") CO-LOCATED (within
//     the same 80-char proximity window extractOpeningHours() itself uses)
//     with "åpent"/"åpningstider" or a weekday name — NOT a bare clock-time
//     token anywhere on the page. A standalone `\d{1,2}[:.]\d{2}|\d{1,2}-
//     \d{1,2}` match is near-universal noise on a commercial producer page
//     (prices "49.90 kr", volumes "0.75 liter", aging times "6-8 måneder",
//     group sizes "5-10 personer" all match it) and fired the LLM path on
//     most real pages with zero actual visit/hours signal — see PR #829
//     review finding. Requiring co-location mirrors extractOpeningHours()'s
//     own nearby()-window discipline instead of re-testing the bare regex
//     as an independent OR-branch.
// Any ONE of the three is enough — this is a narrower, cheaper gate than
// extractOpeningHours()'s own snippet-building logic (which requires two
// signals CO-LOCATED within an 80-char window to build a value, and demands
// BOTH a weekday/time AND the literal "åpningstider"/"åpent" words in some
// combination); here we only need a single yes/no answer to "is an LLM call
// worth trying", so a lone VISIT_KEYWORDS/weekday signal anywhere in the
// page is sufficient, but the clock-time signal alone is NOT (see above).
// PURE — no network, no state (a plain, non-global regex is used for the
// weekday check specifically so repeated calls never trip over
// OPENING_HOURS_WEEKDAY_RE's own shared `g`-flag lastIndex state).
const VISIT_LLM_WEEKDAY_RE = /mandag|tirsdag|onsdag|torsdag|fredag|lørdag|søndag/i;
const VISIT_LLM_TIME_CONTEXT_RE = /åpningstider|åpent|mandag|tirsdag|onsdag|torsdag|fredag|lørdag|søndag/i;
const VISIT_LLM_TIME_CONTEXT_WINDOW = 80; // mirrors extractOpeningHours()'s own WINDOW
export function hasVisitLlmTrigger(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  if (VISIT_KEYWORDS.some((kw) => lower.includes(kw))) return true;
  if (VISIT_LLM_WEEKDAY_RE.test(text)) return true;
  for (const m of text.matchAll(OPENING_HOURS_TIME_RE_G)) {
    if (m.index === undefined) continue;
    const start = Math.max(0, m.index - VISIT_LLM_TIME_CONTEXT_WINDOW);
    const end = Math.min(text.length, m.index + m[0].length + VISIT_LLM_TIME_CONTEXT_WINDOW);
    if (VISIT_LLM_TIME_CONTEXT_RE.test(text.slice(start, end))) return true;
  }
  return false;
}

// ─── extractJsonLdOpeningHours (dev-request 2026-09-07-drikke-berikelse-
//     besokstekst-uttrekk-og-no-yield-backoff, Del A4) ─────────────────────
// Deterministic, zero-LLM-cost extraction of schema.org opening-hours markup
// from a page's <script type="application/ld+json"> blocks, tried BEFORE
// the LLM trigger in the caller (routes/opplevelser.ts's processOne) — a hit
// here means generateGardssalgOpeningHoursFromSource is never called at all.
// Normalizes into the SAME short-Norwegian-sentence shape that function's
// own LLM output already takes (e.g. "Mandag–fredag 09:00–17:00"), so the
// downstream judge/gate/write path treats a JSON-LD hit identically to an
// LLM-produced value — the caller's field_diagnostic still reports it as
// the ordinary "filled" outcome (deterministic), never "llm_generated"
// (reserved for the visit_text LLM path only).
//
// Two JSON-LD shapes are recognized, per schema.org's own two documented
// forms for LocalBusiness.openingHours(Specification):
//   - `openingHours`: a Google/schema.org shorthand string or string array,
//     e.g. "Mo-Fr 09:00-17:00" or ["Mo-Fr 09:00-17:00", "Sa 10:00-14:00"].
//   - `openingHoursSpecification`: an array of OpeningHoursSpecification
//     objects, e.g. {"@type":"OpeningHoursSpecification","dayOfWeek":
//     ["Monday","Tuesday"],"opens":"09:00","closes":"17:00"} — dayOfWeek may
//     be a bare token ("Monday"), a full schema.org URL
//     ("http://schema.org/Monday"), or an array of either.
// Fails OPEN (returns null) on anything malformed/ambiguous/unparseable —
// same never-guess discipline as parseOpeningHoursText (gardssalg-opening-
// hours.ts): a page with malformed JSON-LD simply falls through to the
// existing regex-trigger/LLM path, never a wrong deterministic write. PURE
// — no network; the caller passes already-fetched HTML.

const SCHEMA_DAY_TO_NORSK: Record<string, string> = {
  Monday: "Mandag", Tuesday: "Tirsdag", Wednesday: "Onsdag", Thursday: "Torsdag",
  Friday: "Fredag", Saturday: "Lørdag", Sunday: "Søndag",
  Mo: "Mandag", Tu: "Tirsdag", We: "Onsdag", Th: "Torsdag",
  Fr: "Fredag", Sa: "Lørdag", Su: "Søndag",
};

/** schema.org day token → Norwegian day name, accepting a bare token
 *  ("Monday"/"Mo") or a full "http(s)://schema.org/Monday" URL. Returns null
 *  on anything else — never guessed. PURE. */
function schemaDayToNorsk(day: string): string | null {
  const trimmed = (day || "").trim();
  const urlMatch = /schema\.org\/(\w+)\s*$/i.exec(trimmed);
  const token = urlMatch ? urlMatch[1]! : trimmed;
  return SCHEMA_DAY_TO_NORSK[token] ?? null;
}

/**
 * Parses ONE `openingHours` shorthand string (e.g. "Mo-Fr 09:00-17:00" or
 * "Mo,Tu,We 09:00-17:00") into a Norwegian snippet (e.g.
 * "Mandag–fredag 09:00–17:00"). Returns null on anything it cannot
 * confidently parse (multiple time ranges, an unrecognized day token, a
 * malformed time) — fail-open, never guessed. PURE.
 */
export function parseSchemaOpeningHoursString(spec: string): string | null {
  const m = /^\s*([A-Za-z,\-]+)\s+(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/.exec((spec || "").trim());
  if (!m) return null;
  const [, daysPart, open, close] = m as unknown as [string, string, string, string];
  const dayTokens = daysPart.split(",").map((d) => d.trim()).filter(Boolean);
  if (dayTokens.length === 0) return null;
  const norskParts: string[] = [];
  for (const token of dayTokens) {
    const rangeMatch = /^(\w{2,8})-(\w{2,8})$/.exec(token);
    if (rangeMatch) {
      const start = schemaDayToNorsk(rangeMatch[1]!);
      const end = schemaDayToNorsk(rangeMatch[2]!);
      if (!start || !end) return null;
      norskParts.push(start === end ? start : `${start}–${end}`);
    } else {
      const single = schemaDayToNorsk(token);
      if (!single) return null;
      norskParts.push(single);
    }
  }
  return `${norskParts.join(", ")} ${open}–${close}`;
}

/** One entry of a schema.org `openingHoursSpecification` array. */
export interface SchemaOpeningHoursSpecEntry {
  dayOfWeek?: string | string[];
  opens?: string;
  closes?: string;
}

/**
 * Parses a schema.org `openingHoursSpecification` array into a Norwegian
 * snippet (multiple distinct time ranges joined with "; "). Entries missing
 * opens/closes/dayOfWeek, or naming a day token this module doesn't
 * recognize, are silently skipped (not guessed) — an empty result after
 * skipping returns null, never an empty-but-truthy string. PURE.
 */
export function parseSchemaOpeningHoursSpecification(
  specs: readonly SchemaOpeningHoursSpecEntry[]
): string | null {
  const parts: string[] = [];
  for (const s of specs) {
    if (!s || typeof s !== "object") continue;
    const opens = typeof s.opens === "string" ? s.opens.trim().slice(0, 5) : null;
    const closes = typeof s.closes === "string" ? s.closes.trim().slice(0, 5) : null;
    if (!opens || !closes || !/^\d{1,2}:\d{2}$/.test(opens) || !/^\d{1,2}:\d{2}$/.test(closes)) continue;
    const daysRaw = Array.isArray(s.dayOfWeek) ? s.dayOfWeek : s.dayOfWeek ? [s.dayOfWeek] : [];
    const daysNo = daysRaw
      .map((d) => (typeof d === "string" ? schemaDayToNorsk(d) : null))
      .filter((d): d is string => !!d);
    if (daysNo.length === 0) continue;
    parts.push(`${daysNo.join(", ")} ${opens}–${closes}`);
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

const JSON_LD_SCRIPT_RE = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

/**
 * Scans a page's HTML for `<script type="application/ld+json">` blocks and
 * returns the first successfully-parsed opening-hours value, checking
 * `openingHoursSpecification` before the shorthand `openingHours` on each
 * JSON-LD node (the specification form is more structured/less ambiguous).
 * Handles a top-level array of nodes and a `@graph` wrapper, in addition to
 * a single bare node. A malformed/absent block, or a block with neither
 * property, is simply skipped — returns null only once every block has been
 * tried and none yielded anything. PURE — no network.
 */
export function extractJsonLdOpeningHours(html: string): string | null {
  if (!html) return null;
  JSON_LD_SCRIPT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_LD_SCRIPT_RE.exec(html))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]!);
    } catch {
      continue; // malformed JSON-LD block — skip, never guess
    }
    const nodes: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as any)["@graph"])
        ? (parsed as any)["@graph"]
        : [parsed];
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const n = node as Record<string, unknown>;
      if (n.openingHoursSpecification) {
        const specs = Array.isArray(n.openingHoursSpecification)
          ? (n.openingHoursSpecification as SchemaOpeningHoursSpecEntry[])
          : [n.openingHoursSpecification as SchemaOpeningHoursSpecEntry];
        const fromSpec = parseSchemaOpeningHoursSpecification(specs);
        if (fromSpec) return fromSpec;
      }
      if (n.openingHours) {
        const raws = Array.isArray(n.openingHours) ? (n.openingHours as string[]) : [n.openingHours as string];
        const results = raws
          .map((r) => (typeof r === "string" ? parseSchemaOpeningHoursString(r) : null))
          .filter((r): r is string => !!r);
        if (results.length > 0) return results.join(", ");
      }
    }
  }
  return null;
}

// ─── homepage CONTENT → platform write helpers (PR-24a, 2026-06-16) ──────────
//
// PURE helpers that turn the raw extractor output (extractProductMentions /
// extractBusinessTypeTokens / summarizeAbout) into something the writer can
// safely PUT as website_homepage-sourced content over a wrong google_places
// value. Two concerns:
//   1. mapToPlatformCategories — collapse the extractor's category keys + the
//      distinctive business-type tokens onto the PLATFORM's category vocabulary
//      (the 12-key set the `agents.categories` column + /sok filter use), so the
//      categories we write match what discovery understands.
//   2. meetsAboutQualityBar — the gate the writer applies before writing an
//      about/description: only a substantive, Norwegian, non-boilerplate summary
//      is good enough to overwrite a value (a thin/cookie-banner/English snippet
//      is worse than the existing one, so we keep the old one and skip).
// Both are exported and unit-tested in search-enrich.test.ts. NO LLM, NO I/O.

/**
 * The platform's category vocabulary — the canonical keys the `agents.categories`
 * column stores and the /sok category filter understands. MUST stay aligned with
 * routes/seo.ts CATEGORY_LABELS_NO + services/marketplace-registry.ts categoryMap.
 * Integration test 2026-10-17, slice I-W: the search's keys (marketplace-
 * registry.ts PRODUCT_CATEGORY_KEYWORDS) are these keys, and a test pins it
 * (src/routes/rfb-sok-ukjente-ord-bakeri-sted.test.ts); the search's
 * «bread» left out every «bakery» producer. Its one other key is «berries»,
 * which the platform sells under fruit (PRODUCT_KEY_TO_PLATFORM below).
 * `other` is the catch-all when a producer is clearly a food producer but no
 * specific category matched (kept last; only used as a fallback, never mixed in).
 */
export const PLATFORM_CATEGORIES: readonly string[] = [
  "meat", "dairy", "vegetables", "fruit", "bakery", "beverages",
  "honey", "eggs", "fish", "preserves", "herbs", "other",
];

// extractProductMentions() returns the search-enrich lexicon's own category
// keys (which include "bread" and "berries"); map those onto the platform
// vocabulary above. "bread" → "bakery"; "berries" → "fruit" (the platform set
// has no separate berries key — berries are sold under fruit). Everything else
// is already a platform key and passes through unchanged. Exported for the
// offers' short-term category check (catalog-offers.ts, slice I-V), whose
// keyword map (marketplace-registry.ts) has the same keys.
export const PRODUCT_KEY_TO_PLATFORM: Readonly<Record<string, string>> = {
  vegetables: "vegetables",
  fruit: "fruit",
  berries: "fruit",
  dairy: "dairy",
  eggs: "eggs",
  meat: "meat",
  fish: "fish",
  bread: "bakery",
  honey: "honey",
  herbs: "herbs",
  beverages: "beverages",
};

// Distinctive business-type tokens (from extractBusinessTypeTokens) → the
// platform category they imply. This is what fixes the wrong-business-type
// complaints: a page that says "andelslandbruk" is a VEGETABLE producer (not
// meat), a "ysteri"/"meieri" is dairy, a "bakeri" is bakery, a "bryggeri"/
// "brenneri"/"vingård" is beverages, a "slakteri" is meat, a "gartneri" is
// vegetables. Tokens that carry no clean food category (besøkshage,
// hagekonsulent, kafe, kro, the gård-family benign tokens, generic "mat"/"bruk")
// are intentionally absent — they contribute no category. "frukt"/"fisk"/"kjøtt"
// as business-type words map to the obvious category too.
const BUSINESS_TOKEN_TO_PLATFORM: Readonly<Record<string, string>> = {
  ysteri: "dairy", ysteriet: "dairy", meieri: "dairy", meieriet: "dairy",
  bakeri: "bakery", bakeriet: "bakery",
  bryggeri: "beverages", bryggeriet: "beverages",
  brenneri: "beverages", brenneriet: "beverages",
  vingard: "beverages", vingaard: "beverages",
  slakteri: "meat", kjott: "meat",
  gartneri: "vegetables", andelslandbruk: "vegetables",
  fisk: "fish",
  frukt: "fruit",
};

/**
 * Map raw extractor output to the PLATFORM category vocabulary. PURE.
 *
 * Combines the product-mention category hits (extractProductMentions) and the
 * distinctive business-type tokens (extractBusinessTypeTokens) into a deduped,
 * canonical-order list of platform categories. Returns [] when nothing maps
 * (the writer then leaves `categories` untouched — never writes a guess).
 *
 * Order is PLATFORM_CATEGORIES order so the result is deterministic regardless
 * of input order. "other" is NEVER auto-added here (it is a human/catch-all
 * value, not something we infer from a homepage).
 *
 * Examples (the live complaints):
 *   Grette : products=[vegetables], tokens=[andelslandbruk] → ["vegetables"]
 *   Fløy   : products=[bread],      tokens=[bakeri]         → ["bakery"]
 *   Bomstad: products=[meat,dairy], tokens=[]               → ["meat","dairy"]
 */
export function mapToPlatformCategories(
  productMentions: readonly string[],
  businessTypeTokens: readonly string[] = [],
): string[] {
  const hits = new Set<string>();
  for (const p of productMentions) {
    const mapped = PRODUCT_KEY_TO_PLATFORM[p];
    if (mapped) hits.add(mapped);
  }
  for (const t of businessTypeTokens) {
    const mapped = BUSINESS_TOKEN_TO_PLATFORM[t];
    if (mapped) hits.add(mapped);
  }
  // Emit in canonical platform order (drop the "other" catch-all — never inferred).
  return PLATFORM_CATEGORIES.filter((c) => c !== "other" && hits.has(c));
}

// Generic boilerplate that is NOT a real "about" — cookie/consent banners,
// navigation chrome, placeholder copy. If the candidate summary is dominated by
// one of these, it is worse than whatever we already have, so we skip the write.
// Accent-stripped, lowercase substrings.
const GENERIC_ABOUT_MARKERS: readonly string[] = [
  "cookie", "informasjonskapsler", "samtykke", "personvern",
  "lorem ipsum", "javascript", "aktiver javascript",
  "siden er under", "under construction", "kommer snart", "coming soon",
  "all rights reserved", "alle rettigheter",
];

// Literal chrome/boilerplate markers that show up when a page's NAVIGATION MENU
// (not its body prose) gets scraped as the candidate summary — skip-links,
// breadcrumb "back to top" anchors, etc. Accent-stripped, lowercase substrings,
// same convention as GENERIC_ABOUT_MARKERS above.
//
// "hopp til innhold" is kept as an exact literal phrase (not generalized into
// a "hopp til …" pattern) deliberately: unlike the English "skip to"/"jump
// to" bigram below, "hopp til" also occurs in ordinary, unrelated Norwegian
// prose (e.g. "et hopp til neste nivå" — a figurative "leap to the next
// level"), so loosening it risks real false-positive rejections.
const NAV_BOILERPLATE_MARKERS: readonly string[] = [
  "top of page", "hopp til innhold", "til toppen",
];

// Normalizing pattern for the English skip-link family: a flat list of
// literal substrings (the old "skip to content" entry above) kept missing
// real-world wording/word-order variants one at a time — "skip to the
// content" (an extra "the"), "skip to main content", "skip to navigation",
// and "jump to …" (a different verb entirely, e.g. "Jump to header",
// "Jump to Menu", "Jump to footer widgets") all slipped through the old
// literal list. "skip to"/"jump to" as a bare English bigram essentially
// never appears in genuine Norwegian producer prose (which is what the
// Norwegian-language check just above this in meetsAboutCheapBar already
// requires be present alongside it), so matching the bigram alone — with no
// constraint on what follows — is safe and covers every wording variant in
// one pattern instead of enumerating them.
const NAV_SKIP_OR_JUMP_LINK_RE = /\b(?:skip to|jump to)\b/;

// Phrases a producer's OWN about/visit text would never use about itself — they
// only show up when the candidate text was actually scraped from a REGIONAL
// TOURISM-ASSOCIATION / UMBRELLA-PORTAL page describing its many member
// businesses collectively ("våre medlemmer" = "our members"). This is a
// wrong-ENTITY bug, not a formatting one: the prose can be perfectly
// grammatical, punctuated, on-topic Norwegian and still be about the wrong
// business. round-2 (2026-07-11): found via a live production dry-run
// resample (an "Opplev Norge"-style regional portal's "our members offer
// everything from farm shops to cosy lodging..." copy was about to overwrite a
// specific farm-sales producer's visit_text). Accent-stripped, lowercase
// substrings, same convention as GENERIC_ABOUT_MARKERS above.
const UMBRELLA_MEMBERSHIP_MARKERS: readonly string[] = [
  "vare medlemmer", "medlemsbedrift", "medlemmene", "medlemsvirksomhetene",
];

// Small, curated set of words that show up in genuine descriptive SENTENCES
// (finite verbs + first/second-person pronouns) but essentially never in a
// flat scraped <nav>/category list, which is just proper/common nouns strung
// together (optionally glued with "og"). Accent-stripped, lowercase, whole
// tokens (not substrings — "vaare" must not match inside an unrelated longer
// word). Used by isLikelyNavMenuLeakage's flat-menu-density signal below.
//
// round-2 fix-up (2026-07-11, review CHANGES-REQUESTED): the original list was
// all ACTIVE-voice verbs/pronouns ("selger" but not "selges"), so it silently
// over-rejected genuine single-sentence Norwegian producer copy that (a) opens
// with a Title-Case list of branded regional products — common for Norwegian
// farm/dairy marketing, e.g. "Nordfjord Ost Sunnmøre Smør ... produseres her på
// garden hver eneste dag" — and (b) uses PASSIVE voice, which Norwegian
// marketing/product copy uses constantly ("X produseres/lages/selges her").
// Added the common passive-voice verb forms plus a few prepositions that are
// near-universal in real sentences but don't independently glue a flat noun
// list the way "og" does (deliberately still NOT adding "og" itself — nav
// lists routinely use it exactly as a glue word, see comment above; and
// deliberately not adding "til"/"i" for the same over-broad-glue-word reason).
const REAL_PROSE_SIGNAL_WORDS: ReadonlySet<string> = new Set([
  "vi", "du", "deg", "var", "vare", "er", "har", "tilbyr", "finner",
  "ligger", "kan", "selger", "byr", "velkommen",
  // passive-voice verb forms (round-2 fix-up)
  "produseres", "lages", "selges", "dyrkes", "hostes", "serveres", "finnes",
  // NOTE (round-2 fix-up-2, 2026-07-11): "på"/"fra"/"med" were added here in
  // fix-up-1 as a "common prepositions are near-universal in real sentences"
  // signal, but that's exactly backwards for THIS check — these 3 short
  // prepositions are just as near-ubiquitous in scraped Norwegian nav/footer
  // CHROME ("Følg Oss På Facebook", "Levering Fra 49", "Betal Med Vipps") as
  // in real prose, so they silently defeated signal 3 for genuine nav-menu
  // leakage. Deliberately NOT re-added — the passive-voice verbs above are
  // sufficient (verified: the round-1 "produseres" example still passes on
  // that verb alone; nothing else in the suite depended on the prepositions).
]);

/**
 * Detects candidate text that is actually leaked NAVIGATION-MENU markup rather
 * than real venue prose. Four independent signals, any one is disqualifying:
 *
 *   1. A "numbered menu list" pattern — several short items each led by a 1-2
 *      digit index immediately followed by a capitalized word, e.g.
 *      "01 Hjem 02 Vingård 03 Sideri 04 Tjenester" (a rendered `<nav>` list) —
 *      but ONLY when sentence-ending punctuation is scarce relative to how
 *      many numbered items were found (fewer than one '.'/'!'/'?' per two
 *      numbered items). A rendered `<nav>` list has essentially no sentence
 *      structure of its own — even a single trailing sentence a scraper glued
 *      on afterwards won't clear this bar. Real prose can legitimately contain
 *      an inline listing that *does* clear the ≥3 numbered-item threshold —
 *      e.g. an opening-hours line like "Man 10 Åpent, Tir 10 Åpent, Ons 10
 *      Åpent" — but that prose is written as actual sentences and carries a
 *      proportionate number of sentence-ending marks, so the ratio guard
 *      spares it.
 *   2. Pipe/arrow-separated menu tokens with NO sentence-ending punctuation at
 *      all, e.g. "--> HEIM | Lofthus sideri ... HEIM JUICE SIDER OM OSS". Real
 *      prose — even prose that mentions a "meny" (menu) of food items — is
 *      written in sentences and will contain at least one '.', '!' or '?'.
 *   3. A "flat menu list" that doesn't use numbers OR pipes/arrows at all —
 *      just a run of short Title-Case nouns space-separated (a rendered
 *      horizontal/e-commerce nav bar, e.g. "Harstad Bryggeri Cart Bryggeriet
 *      Ølet Omvisning Nyheter Kontakt Merch") or interrupted only by a stray
 *      language-switcher token ("no en"). Structural signal: at least half the
 *      alphabetic tokens are Title-Case, at most one sentence-ending mark, AND
 *      none of REAL_PROSE_SIGNAL_WORDS (a finite/passive verb or personal
 *      pronoun — deliberately NOT bare prepositions like "på"/"fra"/"med",
 *      which are just as common in nav/footer chrome as in real prose, see
 *      round-2 fix-up-2) is present — genuine prose almost always has at
 *      least one, a flat noun list never does. This deliberately covers
 *      passive-voice product copy too (round-2 fix-up, 2026-07-11): a single
 *      grammatical sentence that opens with a Title-Case list of branded
 *      regional products — common Norwegian farm/dairy marketing, e.g.
 *      "Nordfjord Ost Sunnmøre Smør ... produseres her på garden hver eneste
 *      dag" — is real prose, not nav-menu leakage, even though most of its
 *      tokens are proper nouns (it's caught by "produseres", not "på").
 *      Requires ≥8 alphabetic tokens so short strings can't trip it.
 *   4. A literal repeated phrase — a ≥24-char chunk of the text that recurs
 *      verbatim later in the same string, e.g. a breadcrumb/tagline the
 *      scraper duplicated ("besøk | Ekeby Gårdsbryggeri besøk | Ekeby
 *      Gårdsbryggeri ...") or a repeated tagline around a language-switcher
 *      token. Real venue prose doesn't repeat a 24+ character clause
 *      verbatim; duplicated breadcrumbs/taglines are a known scraper artifact.
 *
 * PURE, no network/IO.
 */
function isLikelyNavMenuLeakage(trimmed: string): boolean {
  const sentenceEnders = trimmed.match(/[.!?]/g) || [];

  const numberedItemMatches = trimmed.match(/\b\d{1,2}\s*[A-ZÆØÅ][a-zæøå]*/g) || [];
  if (numberedItemMatches.length >= 3 && sentenceEnders.length < numberedItemMatches.length / 2) {
    return true;
  }

  const separatorMatches = trimmed.match(/-->|->|\|/g) || [];
  if (separatorMatches.length >= 3 && sentenceEnders.length === 0) return true;

  // Signal 3: flat, unpunctuated run of short Title-Case tokens with no
  // finite-verb/pronoun signal of real sentence structure.
  const alphaTokens = trimmed
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ""))
    .filter((t) => t.length >= 2 && /\p{L}/u.test(t));
  if (alphaTokens.length >= 8) {
    const capTokenCount = alphaTokens.filter((t) => /^[A-ZÆØÅ]/.test(t)).length;
    const capRatio = capTokenCount / alphaTokens.length;
    const hasRealProseSignal = alphaTokens.some((t) =>
      REAL_PROSE_SIGNAL_WORDS.has(stripNorwegianAccents(t.toLowerCase()))
    );
    if (capRatio >= 0.5 && sentenceEnders.length <= 1 && !hasRealProseSignal) return true;
  }

  // Signal 4: a ≥24-char chunk of the text repeated verbatim later on.
  if (hasVerbatimRepeatedPhrase(trimmed)) return true;

  return false;
}

/**
 * True if some ≥minLen-character chunk of `trimmed` (accent/case-normalized)
 * occurs again later in the same string — a duplicated breadcrumb/tagline
 * scrapers sometimes glue in twice, e.g. "besøk | Ekeby Gårdsbryggeri besøk |
 * Ekeby Gårdsbryggeri An immersive digital experience...". 24 chars is roughly
 * one short clause — long enough that ordinary Norwegian prose (which doesn't
 * repeat a whole clause verbatim) won't collide by chance, short enough to
 * catch a repeated short breadcrumb/tagline. O(n²) but candidate texts here
 * are homepage-summary length (well under 1000 chars), so this is cheap.
 * PURE, no network/IO.
 */
function hasVerbatimRepeatedPhrase(trimmed: string, minLen = 24): boolean {
  const normalized = stripNorwegianAccents(trimmed.toLowerCase());
  if (normalized.length < minLen * 2) return false;
  for (let i = 0; i + minLen <= normalized.length; i++) {
    const chunk = normalized.slice(i, i + minLen);
    if (!/[a-z]/.test(chunk)) continue; // skip windows with no letters at all
    if (normalized.indexOf(chunk, i + minLen) !== -1) return true;
  }
  return false;
}

// Letters that signal the text is Norwegian (or at least Scandinavian) prose
// rather than an English/other-language snippet: the æ/ø/å family plus a small
// set of very common Norwegian function words. The homepage content we want to
// surface is Norwegian; an English cookie/marketing blurb should NOT overwrite a
// producer's about. PURE check, no network, no language library.
const NORWEGIAN_WORD_MARKERS: readonly string[] = [
  " og ", " er ", " på ", " vi ", " med ", " for ", " til ", " som ",
  " av ", " har ", " vår ", " våre ", " gård", " fra ",
];

/**
 * Which single reason (if any) meetsAboutCheapBar's four independent checks
 * would reject `text` for — "ok" if it clears all four. Reason precedence
 * (mangled > boilerplate > foreign > too_short) is arbitrary among the first
 * three (a real string never trips more than one of those in practice) but
 * DELIBERATELY checks length LAST: this is what lets a caller (e.g.
 * rfbRetroScanShouldNull, dev-request 2026-07-25-rfb-kvalitetsgate-og-
 * retroskann kriterium 7) distinguish "genuinely deterministic garbage"
 * (mangled/boilerplate/foreign — reject outright, no judgment call needed)
 * from "merely thin" (too_short — short is not evidence of being WRONG, only
 * of being incomplete; that's a judgment call, not a deterministic one).
 */
export type AboutCheapBarFailure = "ok" | "mangled" | "boilerplate" | "foreign" | "too_short";

export function classifyAboutCheapBar(text: string | null | undefined, minLen = 80): AboutCheapBarFailure {
  if (!text) return "too_short";
  const trimmed = String(text).replace(/\s+/g, " ").trim();

  // Reject text carrying the Unicode replacement character — a sign of a
  // mangled/mid-character truncation somewhere upstream (see meetsAboutCheapBar
  // doc comment).
  if (trimmed.includes("�")) return "mangled";

  const lower = trimmed.toLowerCase();
  const lowerAscii = stripNorwegianAccents(lower);

  // Reject boilerplate (cookie/consent/placeholder dominates the snippet).
  for (const marker of GENERIC_ABOUT_MARKERS) {
    if (lowerAscii.includes(marker)) return "boilerplate";
  }

  // Must look Norwegian: an æ/ø/å letter, OR a common Norwegian function word.
  // (Pad with spaces so word-markers match at the string edges too.)
  const hasNordicLetter = /[æøåÆØÅ]/.test(trimmed);
  const padded = ` ${lower} `;
  const hasNorwegianWord = NORWEGIAN_WORD_MARKERS.some((w) => padded.includes(w));
  if (!hasNordicLetter && !hasNorwegianWord) return "foreign";

  if (trimmed.length < minLen) return "too_short";

  return "ok";
}

/**
 * The CHEAP, deterministic, universal quality prefilter — the part of the
 * about/description quality gate that needs no semantic judgment: length,
 * mangled-Unicode rejection, generic boilerplate/cookie/consent rejection,
 * and the Norwegian-language check. PURE, no network/IO.
 *
 * Extracted out of meetsAboutQualityBar (dev-request 2026-07-20-gardssalg-
 * kvalitetsgate-redesign, slice 2/3/4) so it can be SHARED by two callers
 * without duplicating logic:
 *   1. meetsAboutQualityBar below — unchanged behavior/signature, still the
 *      gate admin-knowledge.ts's homepage-refresh (a different vertical/
 *      purpose, not gårdssalg) uses, keeping its existing nav-menu-leakage/
 *      umbrella-membership regex heuristic layer.
 *   2. The gårdssalg-specific quality gate (meetsGardssalgAboutQualityBar,
 *      routes/opplevelser.ts) — runs THIS cheap prefilter first, then an LLM
 *      judge in place of the nav-heuristic layer (see that function's doc
 *      comment for why gårdssalg's about_text/visit_text candidates no
 *      longer use the regex nav-menu-leakage heuristic below).
 *
 * Requires ALL of:
 *   - length ≥ minLen chars (a real description, not a tagline/fragment),
 *   - does NOT contain the Unicode replacement character (U+FFFD, "�") — a
 *     candidate with a "�" was mangled upstream (most likely a byte-level cut
 *     through a multi-byte UTF-8 character, e.g. mid æ/ø/å) and must never be
 *     written as a producer's public description (customer-reported bug:
 *     Olestølen Mikroysteri's meta description ended "...opplevelser p�"),
 *   - is NOT dominated by generic boilerplate (cookie/consent/placeholder),
 *   - looks Norwegian — contains an æ/ø/å letter OR a common Norwegian function
 *     word (rejects an English cookie/marketing snippet).
 *
 * Returns false for empty/short/mangled/boilerplate/foreign text. minLen is
 * overridable for tests. Delegates to classifyAboutCheapBar above (same
 * checks, unchanged order-independent result) so the two never drift apart.
 */
export function meetsAboutCheapBar(text: string | null | undefined, minLen = 80): boolean {
  return classifyAboutCheapBar(text, minLen) === "ok";
}

/**
 * Literal nav-chrome markers for looksLikeNavBoilerplate below — a SEPARATE
 * list from NAV_BOILERPLATE_MARKERS (which meetsAboutQualityBar keeps using,
 * unchanged). That list's bare "til toppen" is fine for producer about-text
 * (where it is a "back to top" anchor), but in the experience catalogue
 * "til toppen" is ordinary summit-hike prose ("Vi tar deg med til toppen av
 * fjellet."), so here only the full anchor phrase "tilbake til toppen" counts
 * (PR #1488 review B1). Lowercase, æøå-folded.
 */
const EXPERIENCE_NAV_BOILERPLATE_MARKERS: readonly string[] = [
  "top of page", "hopp til innhold", "tilbake til toppen",
];

/**
 * Site-navigation / social-link vocabulary for hasNavWordRun below (lowercase,
 * æøå-folded via stripNorwegianAccents; multi-word entries are matched as one
 * unit, so "Kontakt oss" counts once, not as "kontakt" + something). Only used
 * by the experience-description path (looksLikeNavBoilerplate) — never by
 * meetsAboutQualityBar / isLikelyNavMenuLeakage.
 */
const SITE_NAV_RUN_TERMS: readonly string[] = [
  // Norwegian
  "hjem", "heim", "forside", "hovedside", "meny", "kontakt", "kontakt oss", "om oss",
  "booking", "bestill", "takeaway", "aktiviteter", "historie", "bilder", "galleri",
  "linker", "lenker", "nyheter", "arrangementer", "priser", "nettbutikk", "blogg",
  "velg en side",
  // English
  "home", "menu", "contact", "contact us", "about", "about us", "gallery", "news",
  "shop", "blog", "events",
  // social links
  "facebook", "instagram", "x", "twitter", "youtube", "tiktok", "linkedin", "rss",
];

/** SITE_NAV_RUN_TERMS split into token arrays, longest phrase first. */
const SITE_NAV_RUN_PHRASES: readonly string[][] = SITE_NAV_RUN_TERMS
  .map((t) => t.split(" "))
  .sort((a, b) => b.length - a.length);

/** Window (in units: a nav phrase or any other word) and distinct-term floor. */
const NAV_RUN_WINDOW = 6;
const NAV_RUN_MIN_DISTINCT = 3;

/**
 * True if `text` contains a RUN of site-navigation words — leaked menu/social
 * chrome such as "Hjem Meny Booking Kontakt Bestill Takeaway" or "Facebook X
 * Instagram RSS". HTML entities are decoded first (`&#8211;`, `&amp;`,
 * `&nbsp;`). The text is cut into segments at sentence punctuation
 * (. , ! ? : ;) — punctuation between tokens always breaks a run, so prose
 * listings like "historie, aktiviteter for barn, bilder" never match. Within a
 * segment, a nav term only counts when it is written Capitalized (menu labels
 * are; mid-sentence prose words are not). Flags when any window of
 * NAV_RUN_WINDOW consecutive units holds ≥ NAV_RUN_MIN_DISTINCT DISTINCT nav
 * terms. PURE, no network/IO.
 */
export function hasNavWordRun(text: string | null | undefined): boolean {
  if (!text) return false;
  const decoded = decodeHtmlEntities(String(text));
  for (const segment of decoded.split(/[.,!?:;]+/)) {
    const raw = segment
      .split(/[\s|]+/)
      .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
      .filter((t) => t !== "");
    if (raw.length < NAV_RUN_MIN_DISTINCT) continue;
    const folded = raw.map((t) => stripNorwegianAccents(t.toLowerCase()));
    // Collapse the segment into units: a matched nav phrase (term) or null.
    const units: (string | null)[] = [];
    let i = 0;
    while (i < raw.length) {
      let matched: string[] | null = null;
      if (/^\p{Lu}/u.test(raw[i])) {
        for (const phrase of SITE_NAV_RUN_PHRASES) {
          if (i + phrase.length > folded.length) continue;
          if (phrase.every((w, k) => folded[i + k] === w)) { matched = phrase; break; }
        }
      }
      if (matched) {
        units.push(matched.join(" "));
        i += matched.length;
      } else {
        units.push(null);
        i += 1;
      }
    }
    for (let start = 0; start < units.length; start++) {
      const distinct = new Set<string>();
      for (let k = start; k < Math.min(units.length, start + NAV_RUN_WINDOW); k++) {
        const u = units[k];
        if (u !== null) distinct.add(u);
      }
      if (distinct.size >= NAV_RUN_MIN_DISTINCT) return true;
    }
  }
  return false;
}

/**
 * True if `text` looks like leaked NAVIGATION-MENU chrome rather than prose:
 * an English skip/jump link ("skip to content"), a literal nav marker
 * (EXPERIENCE_NAV_BOILERPLATE_MARKERS, e.g. "hopp til innhold", "tilbake til
 * toppen"), or a menu-shaped string (isLikelyNavMenuLeakage: numbered/
 * pipe-separated/flat-Title-Case menu list or a verbatim repeated
 * breadcrumb), or an embedded run of site-nav/social-link words
 * (hasNavWordRun — experience-only, not part of meetsAboutQualityBar). The
 * nav layer of meetsAboutQualityBar below, WITHOUT its
 * length (≥80) and Norwegian-language requirements and WITHOUT the bare
 * "til toppen" marker — for callers whose text can legitimately be short,
 * English or about summit hikes (stored experience descriptions, see
 * evaluateContentJudgePromotion in routes/opplevelser.ts). Empty/blank text
 * returns false (nothing to judge). PURE, no network/IO.
 */
export function looksLikeNavBoilerplate(text: string | null | undefined): boolean {
  if (!text) return false;
  const trimmed = String(text).replace(/\s+/g, " ").trim();
  if (trimmed === "") return false;
  const lowerAscii = stripNorwegianAccents(trimmed.toLowerCase());
  if (NAV_SKIP_OR_JUMP_LINK_RE.test(lowerAscii)) return true;
  for (const marker of EXPERIENCE_NAV_BOILERPLATE_MARKERS) {
    if (lowerAscii.includes(marker)) return true;
  }
  if (isLikelyNavMenuLeakage(trimmed)) return true;
  // 2026-11-10: a run of site-nav / social-link words embedded in otherwise
  // prose-like text (e.g. "Anno &#8211; Spise og Drikke Hjem Meny ... Booking
  // Kontakt Bestill Takeaway Velkommen til Anno ..."), see hasNavWordRun.
  return hasNavWordRun(trimmed);
}

/**
 * Quality bar a candidate `about`/`description` summary must clear before the
 * writer is allowed to overwrite an existing value with it. PURE.
 *
 * Requires ALL of:
 *   - meetsAboutCheapBar (length, mangled-Unicode, boilerplate, Norwegian —
 *     see its doc comment),
 *   - is NOT leaked navigation-menu chrome (skip-links/"back to top" anchors,
 *     a numbered- or flat-Title-Case-token menu list with too little
 *     sentence-ending punctuation to be real prose, pipe/arrow-separated menu
 *     tokens with NO sentence-ending punctuation at all, or a verbatim
 *     repeated breadcrumb/tagline phrase — see isLikelyNavMenuLeakage),
 *   - is NOT describing an UMBRELLA/tourism-association's members collectively
 *     ("våre medlemmer" etc.) rather than this one producer — a wrong-ENTITY
 *     bug that can otherwise slip past every other check because the prose
 *     itself is perfectly grammatical, punctuated, real Norwegian (round-2,
 *     2026-07-11 — see UMBRELLA_MEMBERSHIP_MARKERS doc comment).
 *
 * Returns false for empty/short/foreign/boilerplate/mangled/wrong-entity text
 * so the caller keeps the existing value (blank or stale beats wrong or
 * broken). minLen is overridable for tests.
 *
 * NOTE (dev-request 2026-07-20-gardssalg-kvalitetsgate-redesign): this
 * function's behavior is UNCHANGED by that redesign — it is still the gate
 * admin-knowledge.ts's homepage-content-refresh (a different vertical/
 * purpose from gårdssalg) uses, and it still applies the nav-menu-leakage/
 * umbrella-membership regex heuristic layer below. That heuristic layer is
 * retired ONLY for gårdssalg about_text/visit_text candidates, via a
 * separate, additive gårdssalg-specific gate (meetsGardssalgAboutQualityBar,
 * routes/opplevelser.ts) that reuses meetsAboutCheapBar above instead of
 * this function.
 */
export function meetsAboutQualityBar(text: string | null | undefined, minLen = 80): boolean {
  if (!meetsAboutCheapBar(text, minLen)) return false;
  const trimmed = String(text).replace(/\s+/g, " ").trim();
  const lowerAscii = stripNorwegianAccents(trimmed.toLowerCase());

  // Reject nav-chrome markers (skip-links, "back to top" anchors) and the
  // numbered/pipe-separated/flat-token MENU shapes those pages render as (see
  // isLikelyNavMenuLeakage doc comment) — leakage from the site's <nav>, not
  // real venue prose.
  if (NAV_SKIP_OR_JUMP_LINK_RE.test(lowerAscii)) return false;
  for (const marker of NAV_BOILERPLATE_MARKERS) {
    if (lowerAscii.includes(marker)) return false;
  }
  if (isLikelyNavMenuLeakage(trimmed)) return false;

  // Reject umbrella/tourism-association "our members" language — real prose,
  // wrong entity (see UMBRELLA_MEMBERSHIP_MARKERS doc comment).
  for (const marker of UMBRELLA_MEMBERSHIP_MARKERS) {
    if (lowerAscii.includes(marker)) return false;
  }

  return true;
}

// ─── EXPERIENCES vertical: homepage CONTENT → experience-category mapper ──────
//
// orch-experiences-content-refresh (2026-06-17). The experiences vertical
// (opplevagent.no, experiences.db) classifies things-to-do by ACTIVITY, not by
// food product — so the food-oriented mapToPlatformCategories() above is the
// WRONG vocabulary for it. This mapper is its experiences-vertical twin: it
// turns a provider's own homepage visible text into the experiences-DB category
// SLUGS that `experiences.category` stores and `/api/opplevelser/discover?category=`
// filters on. PURE — no LLM, no I/O. Reuses extractVisibleText/summarizeAbout/
// meetsAboutQualityBar (above) unchanged; only the category vocabulary differs.
//
// The slug set MUST match what the experiences harvest/seed already writes (see
// experiences-openapi.ts + the exp-store fixtures: dyreliv_safari, natur_friluft,
// kultur_historie, …). Kept here as a leaf, dependency-free lexicon so the
// experiences endpoint can REUSE this module rather than duplicating extractors.

/**
 * The experiences-vertical category vocabulary — the canonical slugs the
 * `experiences.category` column stores and the `/api/opplevelser/discover`
 * category filter understands. Aligned with the harvest/seed slugs documented
 * in experiences-openapi.ts and exercised by the exp-store fixtures.
 */
export const EXPERIENCE_CATEGORIES: readonly string[] = [
  "natur_friluft",     // hiking, kayak, climbing, glacier, outdoor nature
  "dyreliv_safari",    // whale/bird/wildlife safaris, animal encounters
  "vannaktivitet",     // water-based: rafting, diving, fishing trips, boat
  "vinteraktivitet",   // winter: ski, dog-sled, snowmobile, northern lights
  "kultur_historie",   // museums, guided town/heritage walks, history
  "mat_drikke",        // food/drink experiences, tastings, breweries, courses
  "gardsbesok",        // farm visits, petting farms, gård experiences
  "wellness_spa",      // spa, sauna, yoga, retreat, wellness
];

// Norwegian (accent-stripped, word-boundary) keyword → experience-category slug.
// Curated, small, deterministic. A page that says "hvalsafari" is dyreliv_safari;
// "brevandring"/"fjelltur" is natur_friluft; "rafting"/"kajakk" is vannaktivitet;
// "hundekjoring"/"nordlys" is vinteraktivitet; "museum"/"byvandring" is
// kultur_historie; "olsmaking"/"bryggeri"/"matkurs" is mat_drikke; "gardsbesok"/
// "besoksgard" is gardsbesok; "spa"/"sauna"/"yoga" is wellness_spa.
const EXPERIENCE_CATEGORY_LEXICON: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["natur_friluft", [
    "friluft", "friluftsliv", "fjelltur", "fjelltmarsj", "vandring", "vandretur",
    "fottur", "tur i naturen", "naturopplevelse", "brevandring", "isbre", "isbreen",
    "klatring", "klatretur", "via ferrata", "topptur", "sykkeltur", "terrengsykling",
    "padletur", "natursti", "hiking", "trekking", "glacier",
  ]],
  ["dyreliv_safari", [
    "hvalsafari", "hval", "safari", "dyreliv", "fuglesafari", "fugletitting",
    "selsafari", "moskussafari", "elgsafari", "dyrepark", "wildlife", "whale",
  ]],
  ["vannaktivitet", [
    "rafting", "elvepadling", "kajakk", "kajakktur", "kano", "kanotur", "padling",
    "dykking", "snorkling", "fisketur", "havfiske", "deepseafishing", "rib", "ribtur",
    "bottur", "seiltur", "stand up paddle", "sup", "rafting",
  ]],
  ["vinteraktivitet", [
    "hundekjoring", "hundeslede", "sledehund", "snoskuter", "snowmobile",
    "skitur", "langrenn", "telemark", "truger", "trugetur", "nordlys",
    "nordlystur", "aurora", "northern lights", "skigaring", "vinteraktivitet",
  ]],
  ["kultur_historie", [
    "museum", "museet", "byvandring", "guidet tur", "historie", "historisk",
    "kulturminne", "kulturarv", "stavkirke", "festning", "krigshistorie",
    "kulturopplevelse", "kunst", "galleri", "heritage", "city walk",
  ]],
  ["mat_drikke", [
    "olsmaking", "vinsmaking", "smaking", "bryggeri", "bryggerier", "brenneri",
    "destilleri", "matkurs", "matopplevelse", "kortreist mat", "gardsmat",
    "ysteri", "ostesmaking", "food tour", "matvandring", "kafe", "restaurantbesok",
  ]],
  ["gardsbesok", [
    "gardsbesok", "besoksgard", "besoeksgaard", "gardsopplevelse", "dyra pa garden",
    "kose med dyr", "gardsdyr", "ridning", "rideskole", "ridetur", "ponniridning",
    "farm visit", "petting",
  ]],
  ["wellness_spa", [
    "spa", "wellness", "sauna", "badstu", "yoga", "retreat", "massasje",
    "velvaere", "velvere", "avslapning", "meditasjon", "isbad",
  ]],
];

/**
 * Map a provider's homepage VISIBLE TEXT to the experiences-vertical category
 * slugs. PURE — accent-stripped, word-boundary matching over the curated
 * EXPERIENCE_CATEGORY_LEXICON. Returns the matched slugs in EXPERIENCE_CATEGORIES
 * canonical order (deterministic regardless of input order), deduped. Returns []
 * when nothing maps so the writer never writes a guessed category.
 *
 *   "Bli med på hvalsafari fra Tromsø"            → ["dyreliv_safari"]
 *   "Brevandring på Folgefonna og fjelltur"       → ["natur_friluft"]
 *   "Rafting i Sjoa — elvepadling for hele familien" → ["vannaktivitet"]
 *   "Hundekjøring under nordlyset"                → ["vinteraktivitet"]
 *   "Vi tilbyr overnatting og parkering"          → []
 */
export function mapToExperienceCategories(text: string | null | undefined): string[] {
  if (!text) return [];
  const hay = stripNorwegianAccents(String(text).toLowerCase());
  const hits = new Set<string>();
  for (const [slug, keywords] of EXPERIENCE_CATEGORY_LEXICON) {
    for (const kw of keywords) {
      const norm = stripNorwegianAccents(kw.toLowerCase());
      // Multi-word phrases: substring match; single tokens: word-boundary match.
      const matched = norm.includes(" ")
        ? hay.includes(norm)
        : new RegExp(`\\b${norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(hay);
      if (matched) {
        hits.add(slug);
        break; // one keyword hit is enough to include the slug
      }
    }
  }
  return EXPERIENCE_CATEGORIES.filter((c) => hits.has(c));
}

// ─── Structured-attribute extractors for experiences-richer-profiles ──────────
//
// PURE — no LLM, no I/O. Each extractor returns a matched value + a provenance
// snippet (the exact text that yielded the value). Returns null/[] when no fact
// is found — never guesses. All accent-fold via stripNorwegianAccents().

/**
 * Extract the lowest advertised price per person in NOK.
 * Matches "fra 299 kr", "499 kr", "kr 299", "299,-", "NOK 399".
 */
export function extractPriceFrom(
  text: string | null | undefined
): { value: number | null; snippet: string | null } {
  if (!text) return { value: null, snippet: null };
  // Each pattern captures the numeric part in group 1.
  const PATTERNS = [
    /fra\s+(\d[\d\s]{0,5})\s*kr\b/gi,
    /(\d[\d\s]{0,5})\s*(?:,-|nok)\b/gi,
    /(\d[\d\s]{0,5})\s*kr\s*(?:\/\s*pers(?:on)?|pp\b)/gi,
    /\bkr\.?\s*(\d[\d\s]{0,5})\b/gi,
  ];
  let best: { value: number; snippet: string } | null = null;
  for (const pat of PATTERNS) {
    let m: RegExpExecArray | null;
    while ((m = pat.exec(text)) !== null) {
      const val = parseInt(m[1].replace(/\s/g, ""), 10);
      if (!isNaN(val) && val >= 10 && val <= 50000) {
        if (!best || val < best.value) best = { value: val, snippet: m[0].trim() };
      }
    }
  }
  return best ? { value: best.value, snippet: best.snippet } : { value: null, snippet: null };
}

/**
 * Extract experience duration in minutes.
 * Matches "2 timer", "90 min", "1,5 timer", "halvdag" (240 min), "heldag" (480 min).
 */
export function extractDurationMin(
  text: string | null | undefined
): { value: number | null; snippet: string | null } {
  if (!text) return { value: null, snippet: null };
  const HOUR_RE = /(\d+(?:[.,]\d+)?)\s*(?:time|timer|hours?)\b/gi;
  const MIN_RE = /(\d+)\s*min(?:utter?|utes?)?\b/gi;
  const HALF_DAY_RE = /\bhalv(?:e)?\s*dag\b/gi;
  const FULL_DAY_RE = /\bhel(?:e)?\s*dag\b/gi;
  let m: RegExpExecArray | null;
  if ((m = HOUR_RE.exec(text))) {
    const val = Math.round(parseFloat(m[1].replace(",", ".")) * 60);
    if (val > 0 && val <= 14400) return { value: val, snippet: m[0].trim() };
  }
  if ((m = MIN_RE.exec(text))) {
    const val = parseInt(m[1], 10);
    if (val > 0 && val <= 14400) return { value: val, snippet: m[0].trim() };
  }
  if ((m = HALF_DAY_RE.exec(text))) return { value: 240, snippet: m[0].trim() };
  if ((m = FULL_DAY_RE.exec(text))) return { value: 480, snippet: m[0].trim() };
  return { value: null, snippet: null };
}

const SEASON_LEXICON: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["summer", ["sommer", "sommeren", "juni", "juli", "august", "summer"]],
  ["winter", ["vinter", "vinteren", "desember", "januar", "februar", "winter"]],
  ["spring", ["var", "varen", "mars", "april", "mai", "spring"]],
  ["autumn", ["host", "hosten", "september", "oktober", "november", "autumn", "fall"]],
];

/**
 * Extract applicable seasons from visible text. Returns deduped season slugs +
 * one representative snippet per match. Accent-folds input before matching.
 */
export function extractSeasons(
  text: string | null | undefined
): { values: string[]; snippets: string[] } {
  if (!text) return { values: [], snippets: [] };
  const hay = stripNorwegianAccents(text.toLowerCase());
  const found: string[] = [];
  const snippets: string[] = [];
  for (const [season, keywords] of SEASON_LEXICON) {
    for (const kw of keywords) {
      if (hay.includes(kw)) { found.push(season); snippets.push(kw); break; }
    }
  }
  return { values: found, snippets };
}

/**
 * Detect indoor / outdoor suitability. Returns 'indoor', 'outdoor', 'both',
 * or null when undetectable from the text.
 */
export function extractIndoorOutdoor(
  text: string | null | undefined
): { value: "indoor" | "outdoor" | "both" | null; snippet: string | null } {
  if (!text) return { value: null, snippet: null };
  const hay = stripNorwegianAccents(text.toLowerCase());
  const INDOOR_KWS = ["innendors", "inne ", "innomhus", "indoor", "innenfor"];
  const OUTDOOR_KWS = ["utendors", "ute ", "utomhus", "outdoor", "utenfor", "friluft"];
  let indoorSnippet: string | null = null;
  let outdoorSnippet: string | null = null;
  for (const kw of INDOOR_KWS) { if (hay.includes(kw)) { indoorSnippet = kw.trim(); break; } }
  for (const kw of OUTDOOR_KWS) { if (hay.includes(kw)) { outdoorSnippet = kw.trim(); break; } }
  if (indoorSnippet && outdoorSnippet) return { value: "both", snippet: `${indoorSnippet} / ${outdoorSnippet}` };
  if (indoorSnippet) return { value: "indoor", snippet: indoorSnippet };
  if (outdoorSnippet) return { value: "outdoor", snippet: outdoorSnippet };
  return { value: null, snippet: null };
}

const ACTIVITY_TAG_LEXICON: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["guided_tour", ["guidet tur", "guided tour"]],
  ["kayaking", ["kajakk", "kayak"]],
  ["hiking", ["fottur", "fjelltur", "vandring", "hiking", "trekking"]],
  ["wildlife", ["hvalsafari", "dyreliv", "safari", "wildlife"]],
  ["fishing", ["fisketur", "havfiske", "fiske "]],
  ["skiing", ["skitur", "langrenn", "telemark"]],
  ["dogsledding", ["hundekjoring", "hundeslede"]],
  ["northern_lights", ["nordlys", "nordlystur", "aurora", "northern lights"]],
  ["rafting", ["rafting", "elvepadling"]],
  ["farm_visit", ["gardsbesok", "besoksgard", "gardsopplevelse"]],
  ["spa_wellness", ["spa", "wellness", "badstu", "isbad"]],
  ["food_tour", ["matkurs", "olsmaking", "food tour", "matvandring"]],
  ["cycling", ["sykkeltur", "terrengsykling", "cycling"]],
  ["climbing", ["klatring", "via ferrata", "climbing"]],
  ["water_sports", ["dykking", "snorkling", "stand up paddle"]],
];

/**
 * Extract activity tags from visible text. Returns up to 5 matched tag slugs +
 * one snippet per tag. PURE — accent-folds input before matching.
 */
export function extractActivityTags(
  text: string | null | undefined
): { values: string[]; snippets: string[] } {
  if (!text) return { values: [], snippets: [] };
  const hay = stripNorwegianAccents(text.toLowerCase());
  const found: string[] = [];
  const snippets: string[] = [];
  for (const [tag, keywords] of ACTIVITY_TAG_LEXICON) {
    if (found.length >= 5) break;
    for (const kw of keywords) {
      const norm = stripNorwegianAccents(kw);
      if (hay.includes(norm)) { found.push(tag as string); snippets.push(kw); break; }
    }
  }
  return { values: found, snippets };
}

/**
 * Extract a booking / ticket URL from raw HTML. Looks for <a href="…"> whose
 * anchor text or href contains booking keywords. Returns first match as an
 * absolute URL + a short excerpt of the anchor tag.
 */
export function extractBookingUrl(
  html: string | null | undefined,
  pageBaseUrl: string
): { value: string | null; snippet: string | null } {
  if (!html) return { value: null, snippet: null };
  const BOOKING_KEYWORDS = ["bestill", "book", "kjop", "ticket", "billet", "reserver", "billett"];
  const linkRe = /<a\s[^>]*href=["']([^"'#][^"']{0,200})["'][^>]*>([^<]{0,80})<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const href = m[1].trim();
    const anchorText = stripNorwegianAccents(m[2].toLowerCase());
    const hrefLower = stripNorwegianAccents(href.toLowerCase());
    if (BOOKING_KEYWORDS.some((kw) => anchorText.includes(kw) || hrefLower.includes(kw))) {
      try {
        const url = /^https?:\/\//i.test(href) ? href : new URL(href, pageBaseUrl).href;
        if (!/^https?:\/\//i.test(url)) continue; // reject javascript:, data:, etc.
        return { value: url, snippet: `<a href="${href}">${m[2].trim()}</a>` };
      } catch {
        /* malformed href — skip */
      }
    }
  }
  return { value: null, snippet: null };
}

// ── SSRF guard + charset decoding: MOVED to services/fetch-page.ts ─────────
// (dev-request 2026-07-27-fetch-infrastruktur-diagnose, P0-1). They now live
// beside the classified fetcher that uses them, so fetch-page.ts needs no
// import edge back into this module — the circular-import shape that already
// bit this repo once (lokal#218). Re-exported verbatim here so every existing
// caller (routes/admin-knowledge.ts, routes/opplevelser.ts, the test suites)
// keeps importing them from where it always has.
export {
  isSafeFetchUrl,
  detectHtmlCharset,
  decodeHtmlBytes,
} from "./fetch-page";

// ─── mojibake detection (dev-request 2026-07-21-opplevagent-norske-tegn-
// encoding, criterion 3 — databackfill of ALREADY-corrupted text) ───────────
//
// detectHtmlCharset/decodeHtmlBytes (above) fix decoding for NEWLY fetched
// pages going forward; they do nothing for producer text already written to
// the DB before that fix shipped (PR lokal#360). containsMojibake() is the
// detector used to find that already-corrupted text so it can be targeted
// for a re-fetch + re-extract repair (see applyGardssalgProviderContent's
// `forceFields` and the admin backfill route in routes/opplevelser.ts) — it
// is NEVER used to directly rewrite text. A blind find/replace on these
// patterns was explicitly rejected in the dev-request as too risky: it could
// mangle text that only coincidentally contains one of these sequences, or
// miss nested/double-encoded corruption a substring match can't see.
//
// The eight signatures cover two independent, real corruption shapes:
//   - "Ã¦" / "Ã¸" / "Ã¥" (lowercase æ/ø/å) and "Ã†" / "Ã˜" / "Ã…" (uppercase
//     Æ/Ø/Å) / "Â" — classic UTF-8-bytes-decoded-as-Latin-1 double-encoding
//     mojibake (a multi-byte UTF-8 sequence for æ/ø/å or Æ/Ø/Å, when wrongly
//     read one byte at a time as Latin-1/Windows-1252, renders as one of
//     these two-character sequences). The uppercase forms matter just as
//     much as the lowercase ones: capitalized Norwegian text (a company name
//     starting with Æ/Ø/Å, "ÅPNINGSTIDER", "Åpent") mojibakes to a DIFFERENT
//     byte pair than its lowercase counterpart, so omitting them silently
//     misses that text in both containsMojibake() and mojibakeSnippet().
//   - U+FFFD (the Unicode replacement character) — what a page's bytes
//     become when decoded with the WRONG single-byte encoding assumed to be
//     UTF-8: the exact fetchHtml() bug PR #360 fixed (windows-1252/
//     iso-8859-1 bytes forced through a UTF-8-only decode produce invalid
//     byte sequences, which the decoder replaces with U+FFFD).
// Real Norwegian prose essentially never contains "Ã¦"/"Ã¸"/"Ã¥"/"Ã†"/"Ã˜"/
// "Ã…"/"Â" as a genuine sequence, or U+FFFD at all — so this is a safe,
// low-false-positive SCAN (candidate selection), not a rewrite.
export const MOJIBAKE_SIGNATURES: readonly string[] = [
  "Ã¦", "Ã¸", "Ã¥", "Ã†", "Ã˜", "Ã…", "Â", "�",
];

/**
 * True if `text` contains any known mojibake signature (see
 * MOJIBAKE_SIGNATURES doc comment above). Null/undefined/empty → false.
 * PURE — no network/IO.
 */
export function containsMojibake(text: string | null | undefined): boolean {
  if (!text) return false;
  const s = String(text);
  return MOJIBAKE_SIGNATURES.some((sig) => s.includes(sig));
}

/**
 * A short, whitespace-collapsed snippet of `text` centered on the FIRST
 * (leftmost) mojibake signature match, for a human-reviewable dry-run
 * preview. Returns "" when nothing matches. PURE — no network/IO.
 */
export function mojibakeSnippet(text: string | null | undefined, window = 40): string {
  if (!text) return "";
  const s = String(text);
  let bestIdx = -1;
  let bestLen = 0;
  for (const sig of MOJIBAKE_SIGNATURES) {
    const idx = s.indexOf(sig);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = sig.length;
    }
  }
  if (bestIdx === -1) return "";
  const start = Math.max(0, bestIdx - window);
  const end = Math.min(s.length, bestIdx + bestLen + window);
  return s.slice(start, end).replace(/\s+/g, " ").trim();
}

/**
 * Fetch one page, classified (dev-request 2026-07-27-fetch-infrastruktur-
 * diagnose, P0-1). The SSRF guard, charset-correct decode, one-shot retry for
 * transient faults and the empty-body check all live in fetchPage() now; this
 * wrapper keeps the string-or-null shape the extractors below expect while
 * `fetchPageClassified` exposes the reason to callers that report on it.
 */
async function fetchPageClassified(url: string): Promise<FetchPageResult> {
  return fetchPage(url, { userAgent: UA, timeoutMs: FETCH_TIMEOUT_MS });
}

async function fetchHtml(url: string): Promise<string | null> {
  const r = await fetchPageClassified(url);
  return r.ok ? r.html : null;
}

/**
 * Crawl the chosen candidate URL plus same-host /kontakt, /om-oss and /produkter,
 * and merge all extracted emails/phones into one PageEvidence (title from the
 * primary page). This is the DEFAULT `crawl` dependency for enrichOneAgent.
 */
export async function buildPageEvidence(primaryUrl: string): Promise<PageEvidence | null> {
  const primary = await fetchPageClassified(primaryUrl);
  if (!primary.ok) return null;
  const primaryHtml = primary.html;
  // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-beskrivelser:
  // a hijacked/lapsed domain serving gambling spam is NOT a usable source —
  // treat it exactly like a failed fetch (extract nothing, write nothing), so
  // every caller (enrichOneAgent, tynne-profiler generation, the opplevagent
  // hjemmeside checks) refuses it with no per-caller wiring.
  if (pageLooksLikeThemeSpam(primaryHtml)) {
    console.log(`[theme-spam-gate] rejected ${primaryUrl} — page looks like gambling/theme spam (hijacked or lapsed domain); no evidence extracted`);
    return null;
  }

  const emails = new Set<string>(extractEmails(primaryHtml));
  const phones = new Set<string>(extractPhones(primaryHtml));
  let combinedHtml = primaryHtml;
  const title = extractTitle(primaryHtml);

  // Try same-host /kontakt, /om-oss and /produkter for additional contact +
  // content signals (mirrors admin-knowledge.ts's HCR_CONTENT_PATHS, which
  // already includes /produkter for the same reason: richer contentText ->
  // better aboutSummary/productMentions -> fewer domain_incoherent/kvalitets-
  // gate failures from thin homepage-only crawls — dev-request
  // 2026-06-30-open-stuck-verification-bucket, Step 2).
  // Sub-page crawl, LINK-DRIVEN (dev-request 2026-07-27-fetch-infrastruktur-
  // diagnose, P0-1). This used to guess the fixed paths /kontakt, /om-oss and
  // /produkter. Measured on three live producer sites 2026-07-26, those
  // guesses returned 404 twelve times out of twelve — pure waste, and they
  // still missed the real Norwegian paths (/om-garden, /kontakt-oss,
  // /vare-produkter). We now follow links the primary page actually exposes,
  // and fall back to the legacy guesses only when it exposes none (single-page
  // sites and JS-rendered navs), so the fetch budget stays the same or lower.
  try {
    // Base = the FINAL url after redirects, not the requested one.
    // discoverContentLinks keeps same-host links only, and a homepage that
    // redirects across hosts (apex→www, renamed domain) usually emits ABSOLUTE
    // self-links on the NEW host — stock WordPress does, via home_url(). Judging
    // those against the pre-redirect host rejects every one of them, silently
    // collapsing discovery back to the fixed-path guessing this replaced, aimed
    // at a host that no longer serves the site.
    const u = new URL(primary.finalUrl || (/^https?:\/\//i.test(primaryUrl) ? primaryUrl : `https://${primaryUrl}`));
    const base = `${u.protocol}//${u.host}`;
    const discovered = discoverContentLinks(primaryHtml, u.toString(), 3);
    const targets = discovered.length > 0 ? discovered : ["/kontakt", "/om-oss", "/produkter"].map((p) => `${base}${p}`);
    for (const target of targets) {
      const subHtml = await fetchHtml(target);
      if (subHtml) {
        for (const e of extractEmails(subHtml)) emails.add(e);
        for (const p of extractPhones(subHtml)) phones.add(p);
        combinedHtml += "\n" + subHtml;
      }
    }
  } catch {
    /* malformed URL — primary page evidence still stands */
  }

  return {
    url: primaryUrl,
    title,
    html: combinedHtml,
    emails: Array.from(emails),
    phones: Array.from(phones),
    // PR-A: visible text from the SAME already-fetched html (zero new fetches,
    // zero new Brave queries). Used downstream to extract CONTENT signals when
    // the page is confirmed as the producer's own.
    contentText: extractVisibleText(combinedHtml),
  };
}

/** Registrable host (last two labels) from a raw URL/host string. PURE. */
export function registrableHostFromUrl(raw: string): string | null {
  try {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const host = new URL(withScheme).hostname.toLowerCase().replace(/^www\./, "");
    const labels = host.split(".").filter(Boolean);
    if (labels.length < 2) return null;
    return labels.slice(-2).join(".");
  } catch {
    return null;
  }
}

// ─── enrichOneAgent — shared per-agent processing (orchestrator-pr-12) ───────
//
// The per-agent search→crawl→confirm→pick→tier decision, factored out of the
// inline POST /admin/search-enrich loop so the route AND the background sweep
// run IDENTICAL logic. All I/O is injected via `deps` so unit tests can stub
// search + crawl with zero network access.

export type EnrichTier = "write" | "queue" | "none";

export interface EnrichDeps {
  /** Web search — default: (q) => braveSearch(q, key, 5). */
  search: (query: string) => Promise<BraveResult[]>;
  /** Crawl a candidate URL into PageEvidence — default: buildPageEvidence. */
  crawl: (url: string) => Promise<PageEvidence | null>;
}

/** Input to enrichOneAgent: the stored producer plus identity + query fields. */
export type EnrichInput = StoredProducer & {
  agent_id: string;
  name: string;
  query: string;
};

/**
 * CONTENT signals extracted from a CONFIRMED producer homepage (PR-A). Present
 * on an EnrichRow ONLY when the chosen page was confirmed as the producer's own
 * (bestConfirm.confirmed) — so its presence is itself a provenance guarantee
 * that the content came from the producer's homepage, not google_places. The
 * downstream writer maps these to website_homepage-sourced about/products/
 * description/categories.
 */
export interface ContentSignals {
  /** Distinctive business-type tokens found on the page (besøkshage, ysteri…). */
  businessTypeTokens: string[];
  /** Normalized platform category hits (vegetables, meat…). */
  productMentions: string[];
  /** Deterministic extractive about summary (≤300 chars), or "" if none. */
  aboutSummary: string;
  /** The confirmed page URL the signals were extracted from (provenance). */
  sourceUrl: string;
  /** ISO timestamp the signals were extracted. */
  extractedAt: string;
}

export interface EnrichRow {
  agent_id: string;
  name: string;
  query: string;
  chosen_url: string | null;
  confirm: ConfirmResult;
  candidate_email: string | null;
  email_reason: string;
  tier: EnrichTier;
  /**
   * PR-A: homepage CONTENT signals — populated ONLY when bestConfirm.confirmed
   * (page is the producer's own). null on unconfirmed/no-candidate rows, so
   * producers with no usable homepage simply fall back to google_places (no
   * regression).
   */
  content_signals: ContentSignals | null;
}

/**
 * Process ONE agent: search the web, rank candidates, crawl the top ≤2 (via the
 * injected `crawl`), keep the strongest confirmation, pick the producer's own
 * email, and decide the tier. PURE w.r.t. the DB — it only reads `stored` and
 * the injected deps and returns a row. The caller persists / applies.
 *
 * Tier decision (identical to the original inline route):
 *   - write : strength === 'strong' AND an unambiguous producer email picked
 *   - queue : confirmed (medium) +/- email, OR a website found at medium strength
 *   - none  : everything else (no candidate, not confirmed, no usable email)
 *
 * A throw from `deps.search`/`deps.crawl` propagates to the caller, which is
 * responsible for the per-agent try/catch (one failure never aborts a batch).
 */
export async function enrichOneAgent(
  stored: EnrichInput,
  deps: EnrichDeps,
): Promise<EnrichRow> {
  const row: EnrichRow = {
    agent_id: stored.agent_id,
    name: stored.name,
    query: stored.query,
    chosen_url: null,
    confirm: { confirmed: false, strength: "none", signals: [] },
    candidate_email: null,
    email_reason: "no_candidate_url",
    tier: "none",
    content_signals: null,
  };

  const results = await deps.search(stored.query);
  const urls = rankCandidates(results, stored.name);
  const siteRoot = stored.siteRoot ?? null;

  let bestConfirm: ConfirmResult = row.confirm;
  let bestUrl: string | null = null;
  let bestEvidence: PageEvidence | null = null;

  // Crawl the top ≤2 candidates; keep the strongest confirmation.
  for (const url of urls) {
    const evidence = await deps.crawl(url);
    if (!evidence) continue;
    const conf = confirmProducerPage(stored, evidence);
    const rank = (s: string) => (s === "strong" ? 2 : s === "medium" ? 1 : 0);
    if (bestUrl === null || rank(conf.strength) > rank(bestConfirm.strength)) {
      bestConfirm = conf;
      bestUrl = url;
      bestEvidence = evidence;
      if (conf.strength === "strong") break; // can't do better
    }
  }

  row.chosen_url = bestUrl;
  row.confirm = bestConfirm;

  let pickedEmail: string | null = null;
  let emailReason = bestUrl ? "no_acceptable_email" : "no_candidate_url";

  if (bestConfirm.confirmed && bestEvidence) {
    const pick = pickProducerEmail(bestEvidence.emails, stored.name, siteRoot);
    pickedEmail = pick.email;
    emailReason = pick.reason;

    // PR-A: extract CONTENT signals from the CONFIRMED page only. Doing this
    // exclusively on a confirmed producer page is what guarantees provenance —
    // the writer can treat these as website_homepage-sourced (preferred over
    // google_places) precisely because we know the page is the producer's own.
    const contentText = bestEvidence.contentText ?? "";
    row.content_signals = {
      businessTypeTokens: extractBusinessTypeTokens(contentText),
      productMentions: extractProductMentions(contentText),
      aboutSummary: summarizeAbout(bestEvidence.html),
      sourceUrl: bestEvidence.url,
      extractedAt: new Date().toISOString(),
    };
  } else if (bestUrl) {
    emailReason = "page_not_confirmed";
  }
  row.candidate_email = pickedEmail;
  row.email_reason = emailReason;

  // ── tier decision (identical to the original inline route) ──
  let tier: EnrichTier = "none";
  if (bestConfirm.strength === "strong" && pickedEmail) {
    tier = "write";
  } else if (
    (bestConfirm.confirmed && pickedEmail) || // confirmed (medium) + email
    (bestConfirm.confirmed && !pickedEmail) || // confirmed but no usable email
    (bestUrl !== null && bestConfirm.strength === "medium") // website found, medium
  ) {
    tier = "queue";
  }
  row.tier = tier;

  return row;
}
