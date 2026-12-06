// rfb-listing-source.ts — RFB profile without its own website, sourced from
// the producer's OWN listing page at Bondens marked or Hanen.
//
// dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-og-
// hanen, slice 2 (server part). POST /admin/agents/register accepts
// `listing_url` instead of `url` for vertical "rfb". The listing is stored as
// the profile's SOURCE, never as its website (agents.url stays ""), and an
// e-mail from the listing is kept only under the e-mail rule:
//   1. it appears verbatim on the listing page, which the SERVER fetches
//      itself (the caller is not trusted for that);
//   2. its domain is not an umbrella's (RFB_PARAPLY_EMAIL_DOMAINS, a hosted
//      platform/aggregator, or any domain containing «bondensmarked» or
//      «hanen»), nor another active RFB profile's website or e-mail domain;
//   3. an own domain ties to the producer's name and has MX records;
//   4. a free-mail address only needs rule 1.
// The Brønnøysund branch of rule 1 (an address from Brreg for an org.nr the
// listing gives) is not implemented here: only the listing page counts.

import { getDb } from "../database/init";
import { RFB_PARAPLY_EMAIL_DOMAINS } from "../agents/lokal-agent-verifier";
import { emailDomain, isFreeMailDomain, isHostedPlatformHost, registrableDomain } from "./claim-domain-rule";
import { fetchPage } from "./fetch-page";
import { domainTiesToName, getRegistrationPrecheckDeps, pageShowsName } from "./registration-precheck";
import { activeRfbProfileWhereSql, findRfbDomainEmailSiblings } from "./rfb-domain-siblings";

type Db = ReturnType<typeof getDb>;

export type ListingKind = "bondensmarked" | "hanen";

export interface ListingRef {
  kind: ListingKind;
  /** Canonical URL: https://bondensmarked.no/produsenter/<slug> or https://hanen.no/bedrift/<slug>/ */
  url: string;
}

/** field_provenance source_type for each listing kind. */
export const LISTING_SOURCE_TYPE: Record<ListingKind, string> = {
  bondensmarked: "bondensmarked_listing",
  hanen: "hanen_listing",
};

/** agents.tags entry that marks the listing (also the listing dedup key). */
export function listingUrlTag(url: string): string {
  return `listing_url:${url}`;
}

const LISTING_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

/**
 * Strict allowlist: a producer page at Bondens marked
 * (https://[www.]bondensmarked.no/produsenter/<slug>) or a member page at
 * Hanen (https://[www.]hanen.no/bedrift/<slug>/). https only, no port,
 * credentials, query or fragment. Returns the canonical form, else null.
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
  if (u.protocol !== "https:" || u.port || u.username || u.password || u.search || u.hash) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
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
  return null;
}

function isListingHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, "");
  return h === "bondensmarked.no" || h === "hanen.no";
}

// ── Listing fetch (stubbable) ────────────────────────────────────────────────

export type ListingFetch = (url: string) => Promise<{ ok: true; html: string } | { ok: false; detail: string }>;

const LISTING_USER_AGENT = "Lokal-Listing-Check/1.0 (+https://rettfrabonden.com)";

const defaultListingFetch: ListingFetch = async (url) => {
  const r = await fetchPage(url, { userAgent: LISTING_USER_AGENT, timeoutMs: 8000 });
  if (!r.ok) return { ok: false, detail: r.reason };
  let finalHost = "";
  try {
    finalHost = new URL(r.finalUrl).hostname;
  } catch {
    /* unparseable → not a listing host */
  }
  // A redirect off the listing site means the page is not the producer's listing.
  if (!isListingHost(finalHost)) return { ok: false, detail: "redirected_off_listing_host" };
  return { ok: true, html: r.html };
};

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

/** Rule 2, umbrella part: RFB_PARAPLY_EMAIL_DOMAINS, hosted platforms, or «bondensmarked» / «hanen» anywhere in the domain. */
export function isUmbrellaEmailDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  if (d.includes("bondensmarked") || d.includes("hanen")) return true;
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
 * 404), so a 200 alone does not prove the listing exists.
 */
export function listingShowsProducer(html: string, producerName: string): boolean {
  return pageShowsName(html, producerName);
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
