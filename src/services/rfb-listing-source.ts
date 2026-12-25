// rfb-listing-source.ts — RFB profile without its own website, sourced from
// the producer's OWN listing at Bondens marked, Hanen, Smak fra Vest
// (matarena.no) or Osteløypa.
//
// dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-og-
// hanen, slice 2 (server part). POST /admin/agents/register accepts
// `listing_url` instead of `url` for vertical "rfb". The listing is stored as
// the profile's SOURCE, never as its website (agents.url stays ""), and an
// e-mail from the listing is kept only under the e-mail rule:
//   1. it appears verbatim on the listing page, which the SERVER fetches
//      itself (the caller is not trusted for that);
//   2. its domain is not an umbrella's (RFB_PARAPLY_EMAIL_DOMAINS, a hosted
//      platform/aggregator, or any domain containing one of
//      UMBRELLA_DOMAIN_WORDS), nor another active RFB profile's website or
//      e-mail domain;
//   3. an own domain ties to the producer's name and has MX records;
//   4. a free-mail address only needs rule 1.
// The Brønnøysund branch of rule 1 (an address from Brreg for an org.nr the
// listing gives) is not implemented here: only the listing page counts.
//
// Smak fra Vest and Osteløypa (Daniel 2026-12-25, dev-request
// 2026-12-25-discovery-direktesalg-forst-og-ko) name OTHER producers on the
// same page, so readListing() hands on only the producer's own block, and its
// name counts only in that block's heading: the text may mention a neighbour.

import { getDb } from "../database/init";
import { RFB_PARAPLY_EMAIL_DOMAINS } from "../agents/lokal-agent-verifier";
import { emailDomain, isFreeMailDomain, isHostedPlatformHost, registrableDomain } from "./claim-domain-rule";
import { fetchPage } from "./fetch-page";
import { domainTiesToName, getRegistrationPrecheckDeps, pageShowsName } from "./registration-precheck";
import { decodeHtmlEntities } from "./search-enrich";
import { activeRfbProfileWhereSql, findRfbDomainEmailSiblings } from "./rfb-domain-siblings";
import { slugify } from "../utils/slug";

type Db = ReturnType<typeof getDb>;

export type ListingKind = "bondensmarked" | "hanen" | "smakfravest" | "osteloypa";

export interface ListingRef {
  kind: ListingKind;
  /**
   * Canonical URL: https://bondensmarked.no/produsenter/<slug>,
   * https://hanen.no/bedrift/<slug>/, https://matarena.no/portfolio/<slug>/ or
   * https://www.osteloypa.no/produsenter/#<slug>.
   */
  url: string;
}

/** field_provenance source_type for each listing kind. */
export const LISTING_SOURCE_TYPE: Record<ListingKind, string> = {
  bondensmarked: "bondensmarked_listing",
  hanen: "hanen_listing",
  smakfravest: "smakfravest_listing",
  osteloypa: "osteloypa_listing",
};

/** agents.tags entry that marks the listing (also the listing dedup key). */
export function listingUrlTag(url: string): string {
  return `listing_url:${url}`;
}

const LISTING_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const OSTELOYPA_LIST_URL = "https://www.osteloypa.no/produsenter/";
/** The public JSON Osteløypa's own producer map is drawn from. */
const OSTELOYPA_DATA_URL = "https://www.osteloypa.no/Umbraco/Api/ProducerApi/GetProducers?lang=nb";

/**
 * Strict allowlist: a producer page at Bondens marked
 * (https://[www.]bondensmarked.no/produsenter/<slug>) or a member page at
 * Hanen (https://[www.]hanen.no/bedrift/<slug>/) or Smak fra Vest
 * (https://[www.]matarena.no/portfolio/<slug>/), or an entry on Osteløypa's
 * producer map (https://[www.]osteloypa.no/produsenter/#<slug>, where the slug
 * is slugify(name): the map has no page per producer). https only, no port,
 * credentials or query, and no fragment except Osteløypa's. Returns the
 * canonical form, else null.
 */
export function parseListingUrl(value: unknown): ListingRef | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password || u.search) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "osteloypa.no") {
    const entry = u.hash.slice(1);
    if (!/^\/produsenter\/?$/.test(u.pathname) || !LISTING_SLUG_RE.test(entry)) return null;
    return { kind: "osteloypa", url: `${OSTELOYPA_LIST_URL}#${entry}` };
  }
  if (u.hash) return null;
  const segs = u.pathname.split("/");
  // "/produsenter/slug" → ["", "produsenter", "slug"]; one optional trailing "/".
  if (segs[segs.length - 1] === "") segs.pop();
  if (segs.length !== 3 || segs[0] !== "") return null;
  const [, section, slug] = segs as [string, string, string];
  if (!LISTING_SLUG_RE.test(slug)) return null;
  if (host === "bondensmarked.no" && section === "produsenter") {
    return { kind: "bondensmarked", url: `https://bondensmarked.no/produsenter/${slug}` };
  }
  if (host === "hanen.no" && section === "bedrift") {
    return { kind: "hanen", url: `https://hanen.no/bedrift/${slug}/` };
  }
  if (host === "matarena.no" && section === "portfolio") {
    return { kind: "smakfravest", url: `https://matarena.no/portfolio/${slug}/` };
  }
  return null;
}

const LISTING_HOSTS: ReadonlySet<string> = new Set(["bondensmarked.no", "hanen.no", "matarena.no", "osteloypa.no"]);

function isListingHost(host: string): boolean {
  return LISTING_HOSTS.has(host.toLowerCase().replace(/^www\./, ""));
}

// ── The producer's own block ─────────────────────────────────────────────────

/**
 * Smak fra Vest: the page's own portfolio article. Below it (in the footer)
 * the theme repeats a tile for every other producer. Null when absent. PURE.
 */
export function smakFraVestBlock(html: string): string | null {
  const page = html.replace(/<!--[\s\S]*?-->/g, " ");
  const open = page.match(/<article\b[^>]*\sclass="(?:[^"]*\s)?grve-single-porfolio(?:\s[^"]*)?"[^>]*>/i);
  if (!open || open.index === undefined) return null;
  const rest = page.slice(open.index);
  const end = rest.search(/<\/article>/i);
  return end < 0 ? null : `<main>${rest.slice(0, end)}</article></main>`;
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Osteløypa's producers from its JSON; null when the answer is not that list. PURE. */
export function osteloypaList(json: string): Record<string, unknown>[] | null {
  try {
    const list: unknown = JSON.parse(json);
    if (!Array.isArray(list)) return null;
    const named = list.filter((p) => typeof p?.name === "string");
    return named.length > 0 ? named : null;
  } catch {
    return null;
  }
}

/**
 * Osteløypa: the one entry whose slugify(name) is `slug`, as a small page with
 * its name, address, phone, e-mail and text. Null when no entry or more than
 * one entry has the slug. PURE.
 */
export function osteloypaBlock(list: Record<string, unknown>[], slug: string): string | null {
  const hits = list.filter((p) => slugify(String(p.name)) === slug);
  if (hits.length !== 1) return null;
  const p = hits[0]!;
  const field = (k: string): string => {
    const v = p[k];
    return typeof v === "string" ? v.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() : "";
  };
  const lines = ["address", "phone", "email", "text"].map(field).filter(Boolean);
  // Values may carry entities of their own (&nbsp;): decode once, then escape.
  const safe = (s: string) => escapeHtml(decodeHtmlEntities(s));
  return `<main><h1>${safe(field("name"))}</h1>${lines.map((l) => `<p>${safe(l)}</p>`).join("")}</main>`;
}

// ── Listing fetch (stubbable) ────────────────────────────────────────────────

export type ListingFetch = (url: string) => Promise<{ ok: true; html: string } | { ok: false; detail: string }>;

const LISTING_USER_AGENT = "Lokal-Listing-Check/1.0 (+https://rettfrabonden.com)";

type PageReader = (url: string, opts: Parameters<typeof fetchPage>[1]) => Promise<
  { ok: true; html: string; finalUrl: string } | { ok: false; reason: string }
>;

/**
 * A 200 answer that is not the page or list we know (maintenance, a new
 * layout): says nothing about whether the producer is still listed. A removed
 * Smak fra Vest page answers 404; a removed Osteløypa entry is missing from a
 * list that otherwise reads (listing_block_not_found).
 */
export const LISTING_FORMAT_UNKNOWN = "listing_format_unknown";

/** Reads one canonical listing URL. `read` is a test seam; the default is fetchPage. */
export async function readListing(url: string, read: PageReader = fetchPage): ReturnType<ListingFetch> {
  const kind = parseListingUrl(url)?.kind;
  const r = await read(kind === "osteloypa" ? OSTELOYPA_DATA_URL : url, {
    userAgent: LISTING_USER_AGENT,
    timeoutMs: 8000,
    ...(kind === "osteloypa" ? { accept: "application/json", allowNonHtmlBody: true } : {}),
  });
  if (!r.ok) return { ok: false, detail: r.reason };
  let finalHost = "";
  try {
    finalHost = new URL(r.finalUrl).hostname;
  } catch {
    /* unparseable → not a listing host */
  }
  // A redirect off the listing site means the page is not the producer's listing.
  if (!isListingHost(finalHost)) return { ok: false, detail: "redirected_off_listing_host" };
  if (kind === "smakfravest") {
    // An old slug redirects to the new one: one page, so one listing URL.
    if (parseListingUrl(r.finalUrl)?.url !== parseListingUrl(url)?.url) return { ok: false, detail: "redirected_to_other_page" };
    const own = smakFraVestBlock(r.html);
    return own ? { ok: true, html: own } : { ok: false, detail: LISTING_FORMAT_UNKNOWN };
  }
  if (kind === "osteloypa") {
    const list = osteloypaList(r.html);
    if (!list) return { ok: false, detail: LISTING_FORMAT_UNKNOWN };
    const own = osteloypaBlock(list, new URL(url).hash.slice(1));
    return own ? { ok: true, html: own } : { ok: false, detail: "listing_block_not_found" };
  }
  return { ok: true, html: r.html };
}

const defaultListingFetch: ListingFetch = (url) => readListing(url);

let listingFetchOverride: ListingFetch | null = null;

export function getListingFetch(): ListingFetch {
  return listingFetchOverride ?? defaultListingFetch;
}

/** Tests only: replace the listing fetch (null restores the default). */
export function __setListingFetchForTesting(fn: ListingFetch | null): void {
  listingFetchOverride = fn;
}

// ── Verbatim check ───────────────────────────────────────────────────────────

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&commat;/gi, "@")
    .replace(/&period;/gi, ".")
    .replace(/&amp;/gi, "&");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The address occurs verbatim (case-insensitive) on the page — in a mailto:
 * link or the text — as a whole address: "post@gard.no" is not found inside
 * "xpost@gard.no" or "post@gard.no.annen.no".
 */
export function listingShowsEmail(html: string, email: string): boolean {
  const e = email.trim().toLowerCase();
  if (!e) return false;
  const page = decodeBasicEntities(html).toLowerCase();
  const re = new RegExp(`(^|[^a-z0-9._%+-])${escapeRegExp(e)}(?![a-z0-9_-]|\\.[a-z0-9])`);
  return re.test(page);
}

// ── E-mail rule ──────────────────────────────────────────────────────────────

export type ListingEmailRejectReason =
  | "invalid"
  | "umbrella_domain"
  | "not_in_listing"
  | "other_business_domain"
  | "domain_not_tied_to_name"
  | "no_mx"
  | "mx_lookup_failed";

export type ListingEmailVerdict = { accepted: true; kind: "free_mail" | "own_domain" } | { accepted: false; reason: ListingEmailRejectReason };

/** A domain with one of these words in it belongs to the list, never to a producer on it. */
const UMBRELLA_DOMAIN_WORDS = ["bondensmarked", "hanen", "matarena", "smakfravest", "osteloypa"];

/** Rule 2, umbrella part: RFB_PARAPLY_EMAIL_DOMAINS, hosted platforms, or an umbrella's name anywhere in the domain. */
export function isUmbrellaEmailDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  if (UMBRELLA_DOMAIN_WORDS.some((w) => d.includes(w))) return true;
  for (const u of RFB_PARAPLY_EMAIL_DOMAINS) {
    if (d === u || d.endsWith(`.${u}`)) return true;
  }
  return isHostedPlatformHost(d);
}

/** Rule 2, other-business part: an active RFB profile whose website or e-mail is on this domain. */
export function domainBelongsToOtherProfile(db: Db, domain: string): boolean {
  const reg = registrableDomain(domain) ?? domain;
  const hits = findRfbDomainEmailSiblings(db, { url: `https://${reg}/` });
  if (hits.website_domain.length > 0) return true;
  const like = `%@${reg.replace(/[\\%_]/g, (c) => `\\${c}`)}`;
  const likeSub = `%.${reg.replace(/[\\%_]/g, (c) => `\\${c}`)}`;
  const row = db
    .prepare(
      `SELECT 1 FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE ${activeRfbProfileWhereSql("a")}
          AND (LOWER(TRIM(a.contact_email)) LIKE ? ESCAPE '\\' OR LOWER(TRIM(k.email)) LIKE ? ESCAPE '\\'
               OR LOWER(TRIM(a.contact_email)) LIKE ? ESCAPE '\\' OR LOWER(TRIM(k.email)) LIKE ? ESCAPE '\\')
        LIMIT 1`,
    )
    .get(like, like, likeSub, likeSub);
  return !!row;
}

const MX_TIMEOUT_MS = 4000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** Applies the e-mail rule to one address against the fetched listing page. */
export async function judgeListingEmail(
  db: Db,
  input: { email: string; producerName: string; listingHtml: string },
): Promise<ListingEmailVerdict> {
  const domain = emailDomain(input.email);
  if (!domain) return { accepted: false, reason: "invalid" };
  if (isUmbrellaEmailDomain(domain)) return { accepted: false, reason: "umbrella_domain" };
  if (!listingShowsEmail(input.listingHtml, input.email)) return { accepted: false, reason: "not_in_listing" };
  if (isFreeMailDomain(domain)) return { accepted: true, kind: "free_mail" };
  if (domainBelongsToOtherProfile(db, domain)) return { accepted: false, reason: "other_business_domain" };
  if (!domainTiesToName(domain, [input.producerName])) return { accepted: false, reason: "domain_not_tied_to_name" };
  try {
    const recs = await withTimeout(getRegistrationPrecheckDeps().resolveMx(domain), MX_TIMEOUT_MS);
    if (!Array.isArray(recs) || recs.length === 0) return { accepted: false, reason: "no_mx" };
    return { accepted: true, kind: "own_domain" };
  } catch (err) {
    const code = String((err as { code?: unknown })?.code ?? "");
    if (code === "ENOTFOUND" || code === "ENODATA") return { accepted: false, reason: "no_mx" };
    return { accepted: false, reason: "mx_lookup_failed" };
  }
}

/**
 * The listing page is this producer's page: the producer name is shown on it.
 * Bondens marked answers 200 with a generic page for an unknown slug (soft
 * 404), so a 200 alone does not prove the listing exists. On Smak fra Vest and
 * Osteløypa the name must stand in the block's heading: their texts mention
 * other producers on the list.
 */
export function listingShowsProducer(html: string, producerName: string, kind: ListingKind): boolean {
  if (kind === "bondensmarked" || kind === "hanen") return pageShowsName(html, producerName);
  return pageShowsName(html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i)?.[0] ?? "", producerName);
}

/**
 * Dedup keys from the body e-mail in listing mode, independent of whether the
 * e-mail rule lets it be STORED: an address shown verbatim in the listing and
 * not on an umbrella domain still identifies the business. `url` is its own
 * domain as a website (empty for free-mail), so an existing profile whose
 * website is on that domain is found as a duplicate.
 */
export function listingDedupKeys(html: string, email: string): { email: string; url: string } {
  const domain = emailDomain(email);
  if (!domain || isUmbrellaEmailDomain(domain) || !listingShowsEmail(html, email)) return { email: "", url: "" };
  if (isFreeMailDomain(domain)) return { email: email.trim(), url: "" };
  return { email: email.trim(), url: `https://${registrableDomain(domain) ?? domain}/` };
}

/** The last 8 digits of each phone-like number on the page (Norwegian numbers; +47/0047 dropped). */
function phoneKeys(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.match(/\+?\d[\d\s.()-]{6,}\d/g) ?? []) {
    const d = m.replace(/\D/g, "");
    if (d.length >= 8) out.add(d.slice(-8));
  }
  return out;
}

/** The phone number occurs on the listing page (digits compared, last 8). */
export function listingShowsPhone(html: string, phone: string): boolean {
  const d = phone.replace(/\D/g, "");
  if (d.length < 8) return false;
  const page = decodeBasicEntities(html).replace(/&nbsp;|&#160;/gi, " ");
  return phoneKeys(page).has(d.slice(-8));
}

/** An existing profile that already carries this listing as its source (tag), or null. */
export function findProfileByListingUrl(db: Db, url: string): string | null {
  const needle = `%"${listingUrlTag(url).replace(/[\\%_]/g, (c) => `\\${c}`)}"%`;
  const row = db.prepare(`SELECT id FROM agents WHERE tags LIKE ? ESCAPE '\\' ORDER BY id LIMIT 1`).get(needle) as
    | { id: string }
    | undefined;
  return row?.id ?? null;
}
