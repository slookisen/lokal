// rfb-outreach-listing-pool.ts — the outreach_ready_pool's listing branch.
//
// dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-og-
// hanen, slice 4 (outreach). An RFB profile WITHOUT its own website,
// registered from its own listing page at Bondens marked or Hanen (slice 2:
// agents.url = "", tag `listing_url:<canonical url>`) and verified by the
// second line with that listing as evidence (slice 3: verified_second_line =
// 1, verification_review_reason.second_line.passes = true and
// .second_line.listing_evidence.status = "ok") may enter the RFB outreach
// pool without a website URL. Its freshness is "the listing was seen within
// the last 30 days" instead of the 30-day URL probe (url_last_status /
// url_last_probed) every other row needs.
//
// Behind RFB_OUTREACH_LISTING_SOURCE_ENABLED (exactly "true"; default OFF).
// With the flag off poolLinkFreshnessSql() returns the URL-probe clause
// verbatim, so the pool is the same set as before. Every other pool gate
// (database/init.ts outreachReadyPoolWhereSql) applies unchanged to both
// branches. A producer with its own website never matches the listing
// branch (agents.url and agent_knowledge.website must both be empty).
//
// A LEAF module (imports only the umbrella domain list) because
// database/init.ts interpolates these strings into the VIEW it builds at boot.
// `a` / `k` must alias agents / agent_knowledge, as in the VIEW.

import { RFB_PARAPLY_EMAIL_DOMAINS } from "./rfb-paraply-email-domains";

/** The flag, read at call time. The VIEW is built at boot: a change needs a restart (on Fly a secret change restarts the app). */
export function rfbOutreachListingSourceEnabled(): boolean {
  return process.env.RFB_OUTREACH_LISTING_SOURCE_ENABLED === "true";
}

/** The pool's URL-probe freshness clause, verbatim as it has always been (PR-21 / WO-19). */
export const POOL_URL_PROBE_FRESH_SQL =
  "k.url_last_status IS NOT NULL" +
  " AND k.url_last_status >= 200" +
  " AND k.url_last_status < 400" +
  " AND k.url_last_probed IS NOT NULL" +
  " AND k.url_last_probed > datetime('now', '-30 days')";

/** Canonical listing tag prefixes (the JSON-quoted array element), same as LISTING_RERUN_TAG_PREFIXES in the verifier. */
const LISTING_TAG_PREFIX: Record<"bondensmarked" | "hanen", string> = {
  bondensmarked: '"listing_url:https://bondensmarked.no/produsenter/',
  hanen: '"listing_url:https://hanen.no/bedrift/',
};

export const LISTING_POOL_FRESH_DAYS = 30;

const REASON = "k.verification_review_reason";
const reasonValid = `json_valid(COALESCE(${REASON}, ''))`;

/**
 * When the listing was last seen: the marker's seen_at (written by the
 * verifier when the listing was read and showed the producer), else
 * last_verified_at — written in the SAME UPDATE as the marker, so for a
 * marker from before seen_at existed it is the time of that same run.
 * Only meaningful where the marker status is "ok" (the branch checks that).
 */
export const LISTING_SEEN_AT_SQL =
  `(CASE WHEN ${reasonValid} THEN COALESCE(json_extract(${REASON}, '$.second_line.listing_evidence.seen_at'), k.last_verified_at) END)`;

/** "bondensmarked" | "hanen" from the canonical tag; NULL when neither. */
export const LISTING_SOURCE_KIND_SQL =
  `(CASE WHEN instr(a.tags, '${LISTING_TAG_PREFIX.bondensmarked}') > 0 THEN 'bondensmarked'` +
  ` WHEN instr(a.tags, '${LISTING_TAG_PREFIX.hanen}') > 0 THEN 'hanen' END)`;

// 1-based position of the canonical tag's URL (just after `"listing_url:`), else 0.
const LISTING_URL_POS_SQL =
  `(CASE WHEN instr(a.tags, '${LISTING_TAG_PREFIX.bondensmarked}') > 0 THEN instr(a.tags, '${LISTING_TAG_PREFIX.bondensmarked}') + 13` +
  ` WHEN instr(a.tags, '${LISTING_TAG_PREFIX.hanen}') > 0 THEN instr(a.tags, '${LISTING_TAG_PREFIX.hanen}') + 13 ELSE 0 END)`;

/** The canonical listing URL from the tag (the text after `listing_url:` up to the closing quote); NULL when none. */
export const LISTING_URL_SQL =
  `(CASE WHEN ${LISTING_URL_POS_SQL} = 0 THEN NULL ELSE ` +
  `substr(a.tags, ${LISTING_URL_POS_SQL}, instr(substr(a.tags, ${LISTING_URL_POS_SQL}), '"') - 1) END)`;

// The e-mail's domain, lower-cased ('' when the address has no '@').
const EMAIL_DOMAIN_SQL = `LOWER(TRIM(CASE WHEN instr(COALESCE(k.email, ''), '@') > 0 THEN substr(k.email, instr(k.email, '@') + 1) ELSE '' END))`;

/**
 * Umbrella e-mail guard for the listing branch: an address whose domain
 * contains «bondensmarked» or «hanen», or is (a subdomain of) one of
 * RFB_PARAPLY_EMAIL_DOMAINS, never enters the pool this way — it is the
 * umbrella's inbox, not the producer's (same rule as slice 2's
 * isUmbrellaEmailDomain, umbrella part). An address without a domain is out.
 */
export function listingUmbrellaEmailGuardSql(): string {
  const parts = [
    `${EMAIL_DOMAIN_SQL} != ''`,
    `instr(${EMAIL_DOMAIN_SQL}, 'bondensmarked') = 0`,
    `instr(${EMAIL_DOMAIN_SQL}, 'hanen') = 0`,
  ];
  for (const d of RFB_PARAPLY_EMAIL_DOMAINS) {
    const lit = d.toLowerCase().replace(/'/g, "''");
    parts.push(`${EMAIL_DOMAIN_SQL} != '${lit}'`);
    parts.push(`substr(${EMAIL_DOMAIN_SQL}, -${lit.length + 1}) != '.${lit}'`);
  }
  return `(${parts.join(" AND ")})`;
}

/**
 * The listing branch: a website-less profile registered from its own
 * Bondens marked / Hanen listing, verified by the second line with the
 * listing as evidence, listing seen within 30 days, e-mail not an umbrella's.
 * Evaluated regardless of the flag (the admin preview uses it while the flag
 * is off); only poolLinkFreshnessSql() ties it to the flag.
 */
export function listingPoolBranchSql(): string {
  return (
    `(COALESCE(TRIM(a.url), '') = ''` +
    ` AND COALESCE(TRIM(k.website), '') = ''` +
    ` AND ${LISTING_SOURCE_KIND_SQL} IS NOT NULL` +
    ` AND k.verified_second_line = 1` +
    ` AND CASE WHEN ${reasonValid} THEN` +
    ` (json_extract(${REASON}, '$.second_line.passes') = 1` +
    ` AND json_extract(${REASON}, '$.second_line.listing_evidence.status') = 'ok')` +
    ` ELSE 0 END` +
    ` AND datetime(${LISTING_SEEN_AT_SQL}) > datetime('now', '-${LISTING_POOL_FRESH_DAYS} days')` +
    ` AND ${listingUmbrellaEmailGuardSql()})`
  );
}

/**
 * The pool's freshness clause. Flag off (default): POOL_URL_PROBE_FRESH_SQL
 * exactly. Flag on: the URL probe OR the listing branch.
 */
export function poolLinkFreshnessSql(enabled: boolean = rfbOutreachListingSourceEnabled()): string {
  if (!enabled) return POOL_URL_PROBE_FRESH_SQL;
  return `((${POOL_URL_PROBE_FRESH_SQL}) OR ${listingPoolBranchSql()})`;
}
