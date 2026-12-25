// ─── lokal-agent-verifier — Phase 5 verify-first runner (WO #8) ─────
//
// Re-verifies ~30 agents per hourly run against the kvalitets-gate
// (PHASE5-ENRICHMENT-REORG.md §8.2). Updates verification_status,
// enrichment_status, and outreach_eligible_at on agent_knowledge.
//
// Invocation: this module exposes a single async entrypoint
// `runVerifierBatch()`. It is meant to be called from a Fly Machine
// scheduled job (via `flyctl machines run --schedule "0 22 * * *" ...`)
// or invoked manually for ad-hoc runs.
//
// The gate is deterministic: HTTP status + email-domain match + Brreg
// status + content-length thresholds. No LLM call required for the
// gate itself; an Anthropic API key is reserved for future
// interpretive checks (e.g. "does this about-text describe a food
// producer?") but is OPTIONAL today.
//
// Reference: PHASE5-ENRICHMENT-REORG.md §8 + WO #8.

import { getDb, POOL_CONTENT_THRESHOLD_SQL } from "../database/init";
// dev-request 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt: the batch
// pickers below never select the catalog_hidden test fixture — its cross-check
// status is owned by POST /admin/test-producer, and a verifier pass would
// re-derive (demote) it. Only the catalog_hidden half of the shared predicate:
// the verifier's vertical behaviour is unchanged by that dev-request. With no
// hidden row the clause is "" and every picker's SQL is byte-identical.
import { catalogHiddenIdExclusionSql } from "../services/agent-visibility";
import {
  crossSourceAgreement,
  aggregateVerdict,
  domainCoherenceCheck,
  factualFieldsWithOnlyInference,
  hasHomepageEvidence,
  hostFromUrlLike,
  registrableDomain,
  coerceProvenanceToArrayShape,
  FREE_MAIL_DOMAINS,
  domainsEquivalent,
  collapseDomain,
  type FieldName,
  type ProvenanceRecord,
  type CrossSourceResult,
  type CrossSourceVerdict,
  type DomainCoherenceResult,
} from "../services/cross-source-validator";
// Steg B fix-up (PR #524): reuse the SAME syntactic-validity / platform-owned-
// domain helpers admin-agents-contact-email-write.ts already exports for
// agents.contact_email, rather than hand-rolling new ones for
// agent_knowledge.email. See the Steg B block in runVerifierBatch for why.
import { isPlatformOwnedEmailDomain, isSyntacticallyValidEmail } from "../routes/admin-agents-contact-email-write";
// dev-request 2026-08-23-rfb-andrelinje-verifisering-lav-terskel: the RFB
// second verification line (Fase-1, items 1+2). classifyContactCandidateDefect
// is reused AS-IS for the second line's junk-email backstop (favicon local-
// parts / icon-extension TLDs / basic structural parsing) — see the "Guard
// #4" block in runVerifierBatch — rather than re-deriving that detection.
import { classifyContactCandidateDefect } from "../services/contact-candidate-judge";
// dev-request 2026-11-29-rfb-adresseregel-vid-adressen-stopper-ikke-profilen:
// the wide address rule (flag RFB_ADDRESS_WIDE_RULE_ENABLED, default off).
import {
  evaluateWideAddressRule,
  isWideAddressRuleEnabled,
  wideRuleJudgeEvidence,
  type WideAddressRuleDecision,
} from "../services/address-wide-rule";
import {
  judgeSecondLineProfile,
  sanitizedEvidenceItems,
  type SecondLineProfileJudgeVerdict,
} from "../services/second-line-profile-judge";
import { scoreNameMatch, normaliseName, findOrgnumberByName, verifyOrgNumber, type BrregHit } from "../services/brreg-client";
// dev-request 2026-08-25-terminal-sweep-false-positives: the fresh-lookup
// death-check (checkFreshBrregDeathEvidence, below) reuses the SAME
// search-attempt waterfall shape admin-rfb-brreg-selfsufficiency.ts's own
// resolveOrgNrForTarget already uses for org-nr backfill (base name ->
// domain-token -> personal-name-ENK) — just these three pure candidate-
// generation helpers, never resolveOrgNrForTarget itself (that function is
// coupled to a different feature's DB writes and has different accept
// criteria — "what's its org-nr" vs. this file's "is this business dead").
// No import cycle: admin-rfb-brreg-selfsufficiency.ts and everything it
// imports are route/service modules that never import this file (verified
// 2026-08-25); requiring it here only defines its Express router (no I/O at
// module-load time — getDb()/network calls happen inside request handlers).
import {
  domainTokenCandidateName,
  pickDomainSourceForTarget,
  looksLikePersonalName,
} from "../routes/admin-rfb-brreg-selfsufficiency";
import { parseNameLocationSuffix } from "../services/location-suffix-parser";
// dev-request 2026-09-22-telefon-css-js-identifikator-falske-positiver
// (point 2): computeFieldSpotCheck below re-fetches a field's source page(s)
// and reuses fetchPage/visibleTextOf (the SAME classified fetcher every
// other enrichment pipeline uses — see fetch-page.ts's own header for why a
// fourth hand-rolled fetcher must never be added) and
// checkAboutCandidateSubstantiatedBySource (the SAME substantiation judgment
// already used at write-time — unchanged, reused, never re-implemented).
import { DEFAULT_FETCH_TIMEOUT_MS, fetchPage, visibleTextOf } from "../services/fetch-page";
// dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1 (slice 3): types only —
// the module itself is required lazily in runVerifierBatch (it imports
// rfb-listing-source, which imports this file).
import type { ListingFetch } from "../services/rfb-listing-source";
import { RFB_PARAPLY_EMAIL_DOMAINS as RFB_PARAPLY_EMAIL_DOMAINS_LEAF } from "../services/rfb-paraply-email-domains";
import type { ListingEvidenceResult } from "../services/rfb-listing-evidence";
import {
  checkAboutCandidateSubstantiatedBySource,
  type AboutSubstantiationVerdict,
} from "../services/about-source-substantiation";

export interface VerifierResult {
  agent_id: string;
  passed: boolean;
  flags: string[];
  fields_verified: string[];
  fields_failed: string[];
  http_status: number | null;
  brreg_status: string | null;
  new_verification_status: string;
  new_enrichment_status: string;
  outreach_eligible_at: string | null;
  cross_source_reason: Record<string, unknown>;
  // dev-request 2026-10-01-rfb-verifier-epostdomene-paa-tvers-av-tld: set to
  // "cross_tld_homepage" when email_own_domain passed only via that branch.
  email_own_domain_via?: "cross_tld_homepage";
  // PR-21 / WO-19: link-freshness probe outcome
  url_last_probed: string | null;
  url_last_status: number | null;
  url_demoted: boolean;
  // orch-PR-20260512-33: domain-coherence override (Eidsmo fix)
  domain_incoherent: boolean;
  // dev-request 2026-07-15-gate-integrity-unverified-agent-bypass (slice 2):
  // free-mail/ISP email counted as ownership-proven with zero evidence — see
  // the Guard #3 block in runVerifierBatch for the full rationale.
  // email_ownership_unproven: true whenever the free-mail+no-evidence
  // condition holds (regardless of enforced-vs-report-only).
  // email_ownership_report_only: true specifically when the agent was
  // ALREADY `verified` going into this run — Daniel's explicit instruction
  // is that this check must NEVER downgrade an already-verified agent, so
  // that case is counted/reported but never changes the outcome.
  email_ownership_unproven: boolean;
  email_ownership_report_only: boolean;
  // dev-request 2026-08-23-rfb-andrelinje-verifisering-lav-terskel: true
  // iff THIS run promoted the agent to 'verified' via the second (lower-
  // bar) line rather than first-line + cross-source. Always false when
  // RFB_SECOND_LINE_VERIFICATION_ENABLED is unset/not "true".
  verified_second_line: boolean;
  // agent display name, carried through so buildRunEnvelope can surface
  // report-only examples as {agent_id, name} without a second DB read.
  agent_name: string | null;
  // dev-request 2026-07-19-verifier-drain-persistens-og-throughput: the
  // agent's verification_status BEFORE this run wrote applyVerifierOutcome
  // (every candidate is written unconditionally — this is not an
  // evaluate-only path). Lets a caller distinguish "re-confirmed the same
  // status because nothing about the underlying evidence changed" from a
  // real transition, which `passed` (basic-gate-pass, independent of the
  // stricter cross-source/domain-coherence/email-ownership guards) cannot.
  prior_verification_status: string;
  // dev-request 2026-10-10-rfb-verifier-kapasitet-til-fulle-profiler (point
  // 5): which slot pickBatchBiased gave this row. Only set when the row came
  // from pickBatchBiased; absent for every other picker.
  pick_slot?: VerifierPickSlot;
  // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
  // profiler: the second-line judge returned no model verdict for this row
  // (infra failure), or was not called because the run had given up on it
  // (judge_unavailable). Absent otherwise. See runVerifierBatch.
  second_line_judge_infra_failure?: boolean;
  second_line_judge_unavailable?: boolean;
}

// dev-request 2026-11-15-verifier-timelane-ny-verifisering-gap: the single
// outreach_pool_added rule, shared by the hourly run's envelope
// (buildRunEnvelope) and the bulk sweep's (verifier-sweep.ts). A row counts
// when runVerifierBatch stamped outreach_eligible_at, i.e. it is now in the
// pool (verified, enrichment partial|rich, content threshold) and was not
// verified going in.
export const OUTREACH_POOL_ADDED_DETAIL = "transitioned to verified+(partial|rich)";
export function countOutreachPoolAdded(results: Array<Pick<VerifierResult, "outreach_eligible_at">>): number {
  return results.filter((x) => x.outreach_eligible_at !== null).length;
}

export interface BrregLookupResult {
  is_active: boolean;
  is_konkurs: boolean;
  naering?: string | null;
  // dev-request 2026-08-23-rfb-andrelinje-verifisering-lav-terskel: the
  // registered Brreg name (foretaksnavn), optional and additive — existing
  // callers/tests that build a BrregLookupResult without it are unaffected
  // (computeKvalitetsGate itself never reads this field). Used ONLY by the
  // second verification line's computeSecondLineIdentitySources to detect a
  // "Brreg name-match" accepted identity source, via brreg-client.ts's
  // existing scoreNameMatch — reused, not re-implemented.
  navn?: string | null;
}

// NACE-blacklist (Phase 5.5 — surfaces here as advisory flags).
// These are industries that almost certainly aren't local food
// producers. A Brreg `naering` containing any of these strings flags
// the agent as `review_required`, never `verified`.
const NACE_BLACKLIST: readonly string[] = [
  "Drift av restauranter",
  "Bedriftsrådgivning og annen administrativ rådgivning",
  "Avvirkning",
  "Grunnarbeid",
];

// Parse agent_knowledge.products which may be JSON or a plain array
export function parseProducts(raw: unknown): unknown[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const v = JSON.parse(String(raw));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// dev-request 2026-09-02-rfb-verifier-headprobe-scheme-og-405: shared
// scheme-normalization helper. agent_knowledge.website (and similar stored
// URL columns) sometimes holds scheme-less values ("merkja.no",
// "www.qvenbrygg.no") — `new URL()` / `fetch()` both throw on those. This is
// the SAME `u.startsWith("http") ? u : https://${u}` pattern hostnameFromUrl
// already used inline; factored out here so headProbe and probeAgentUrl
// share exactly one normalization implementation instead of re-deriving it.
function withDefaultScheme(u: string): string {
  return u.startsWith("http") ? u : `https://${u}`;
}

// Extract registrable domain (e.g. "www.gard.no" → "gard.no")
//
// Exported (dev-request 2026-09-02-rfb-innhoestet-contact-email-uten-k-email):
// admin-rfb-contact-extraction.ts's backfill_from_contact_email mode needs
// the EXACT SAME domain-coherence rule computeKvalitetsGate's
// email_own_domain uses (exact/subdomain hostname equality) — not the
// registrable-domain equality cross-source-validator.ts's
// isAcceptableHomepageEmail/registrableDomain use, which can disagree on
// multi-level TLDs. Reused, not reimplemented.
export function hostnameFromUrl(u: string | null | undefined): string | null {
  if (!u) return null;
  try {
    const url = new URL(withDefaultScheme(u));
    return url.hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return null;
  }
}

export function emailDomain(e: string | null | undefined): string | null {
  if (!e || !e.includes("@")) return null;
  return e.split("@")[1].toLowerCase();
}

// HEAD-fetch used by the kvalitets-gate (computeKvalitetsGate's website_ok).
//
// dev-request 2026-09-02-rfb-verifier-headprobe-scheme-og-405: this used to
// be its own raw fetch(url, {method:"HEAD"}) with no scheme normalization
// and no fallback when a server rejects HEAD — so scheme-less
// agent_knowledge.website values (fetch() throws on those → null → gate
// fails as "unreachable" even though the site is live) and HEAD-rejecting
// servers (405) both produced a false website_ok=false, even though the
// SIBLING freshness probe probeAgentUrl (below) already handled both cases
// correctly for url_last_status. headProbe now delegates to probeAgentUrl
// so there is exactly one probing implementation: same scheme
// normalization, same HEAD→GET-on-405/0 fallback, same 8s timeout. Only
// probeAgentUrl's status===0 (total network failure) is translated back to
// `null` here, to preserve headProbe's pre-existing null-on-unreachable
// contract (computeKvalitetsGate treats http_status===null as
// "website_unreachable" specifically, vs. a numeric status >=400).
//
// `fetchImpl` is an optional third param (mirrors probeAgentUrl's own
// injection point) purely so tests can exercise this function directly
// without monkey-patching globalThis.fetch — it is never passed by
// runVerifierBatch's `opts.headProbe ?? headProbe` call site, which only
// ever calls it with (url), so this is additive and does not change that
// calling convention.
export async function headProbe(url: string, timeoutMs = 8000, fetchImpl?: FetchLike): Promise<number | null> {
  const result = await probeAgentUrl(withDefaultScheme(url), { timeoutMs, fetchImpl });
  return result.status === 0 ? null : result.status;
}

// ─── PR-21 / WO-19 (2026-05-10): link-freshness probe ─────────────
//
// Richer companion to headProbe(). Whereas headProbe is used by the
// kvalitets-gate (any 200-399 ≈ ok), probeAgentUrl is the dedicated
// freshness check that records the result on agent_knowledge so the
// outreach_ready_pool VIEW can drop agents with broken URLs.
//
// Behaviour:
//   - Try HEAD with 8s timeout.
//   - If HEAD returns 405 (method-not-allowed), fall back to GET with
//     a 0-1023 byte-range header so we don't pull the full body.
//   - On network failure / abort: status=0, ok=false.
//   - 200-399  → ok=true   (redirects are fine, URL is reachable).
//   - 400-599  → ok=false  (broken or blocked — 403 is a "block", which
//                            we still treat as broken-for-marketing-purposes
//                            because outbound emails would link to a wall).
//
// Pure-ish: the only side-effect is the network call; deterministic given
// the network response. The fetcher is injectable for tests.
export interface ProbeResult {
  status: number;
  ok: boolean;
  durationMs: number;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; signal?: AbortSignal; headers?: Record<string, string>; redirect?: "follow" | "manual" | "error" }
) => Promise<{ status: number }>;

export async function probeAgentUrl(
  url: string,
  opts?: { timeoutMs?: number; fetchImpl?: FetchLike }
): Promise<ProbeResult> {
  const timeoutMs = opts?.timeoutMs ?? 8000;
  const fetchImpl: FetchLike = (opts?.fetchImpl ?? (fetch as unknown as FetchLike));
  // dev-request 2026-09-02-rfb-verifier-headprobe-scheme-og-405: normalize
  // scheme-less input the same way headProbe/hostnameFromUrl do, so
  // scheme-less agent_knowledge.website rows ("merkja.no") don't hit
  // fetch() with an invalid URL and record url_last_status=0 for a
  // perfectly live site.
  url = withDefaultScheme(url);
  const start = Date.now();

  // Helper: one fetch attempt with its own AbortController + timeout.
  async function attempt(method: "HEAD" | "GET"): Promise<{ status: number } | { status: 0 }> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {};
      if (method === "GET") headers["Range"] = "bytes=0-1023";
      const r = await fetchImpl(url, { method, signal: ctrl.signal, redirect: "follow", headers });
      return { status: r.status };
    } catch {
      return { status: 0 };
    } finally {
      clearTimeout(t);
    }
  }

  // 1) HEAD first.
  let res = await attempt("HEAD");
  // 2) If HEAD said "405 method-not-allowed" (or 0 = aborted/network),
  //    retry with byte-ranged GET. We do NOT retry on 4xx/5xx other
  //    than 405 — those are real responses from a real server.
  if (res.status === 405 || res.status === 0) {
    res = await attempt("GET");
  }

  const durationMs = Date.now() - start;
  const ok = res.status >= 200 && res.status < 400;
  return { status: res.status, ok, durationMs };
}


// Brreg lookup. dev-request 2026-09-01-rfb-verifier-brreglookup-aldri-koblet:
// a real lookup (resolveBrregLookup, below) now runs per candidate row via
// https://data.brreg.no/enhetsregisteret/api/enheter?navn=<name> — both
// production callers (src/scripts/run-verifier.ts,
// src/routes/admin-run-verifier.ts) wire it in as the default brregLookup.
// The call is wrapped fail-closed (any error/ambiguous-hit/not-found falls
// back to null, never throws into the batch loop) and Brreg's own 15s-per-
// call timeout (REQUEST_TIMEOUT_MS in brreg-client.ts) bounds the worst case
// per row. This trades some added latency and Brreg rate-limit exposure —
// runVerifierBatch's loop below calls brregLookup unconditionally for every
// candidate row, not just ones that need it — for closing the
// brreg_name_match gap this dev-request identified. Further scoping (e.g.
// skipping the lookup for rows that already have another accepted identity
// source) is a reasonable future optimisation if batch latency becomes a
// problem in practice; not needed for this fix.
export type BrregFn = (name: string, city: string | null) => Promise<BrregLookupResult | null>;

// Same brand on another TLD: domainsEquivalent (shared rule) AND an identical
// hyphen-stripped registrable label. The extra label check is deliberately
// stricter than domainsEquivalent, which also accepts fuzzy brand variants
// (substring/edit distance: knattenfrukt.com ~ knatten-frukt-salg.no). For
// this gate branch that fuzziness is too loose, so those stay a mismatch.
function sameBrandAcrossTld(a: string, b: string): boolean {
  const ra = registrableDomain(a);
  const rb = registrableDomain(b);
  if (!domainsEquivalent(ra, rb)) return false;
  const label = (r: string) => collapseDomain(r.split(".")[0] ?? r);
  return label(ra) === label(rb);
}

// True iff field_provenance.email holds a "homepage" record for exactly this
// email whose source_url host equals (or is domainsEquivalent to) the site host.
// Not hasHomepageEvidence (cross-source-validator): that helper is looser on
// the host (any host under the agent's URL root counts), which is fine for the
// free-mail ownership guard but too permissive for a rule that relaxes the
// email-domain check, so this one pins the host to the site explicitly.
function hasOwnSiteHomepageEmailProvenance(raw: unknown, email: string, websiteHost: string): boolean {
  try {
    let obj: unknown = raw;
    if (typeof obj === "string") obj = JSON.parse(obj);
    if (!obj || typeof obj !== "object") return false;
    const recs = coerceProvenanceToArrayShape(obj as Record<string, unknown>).email;
    if (!Array.isArray(recs)) return false;
    const want = email.trim().toLowerCase();
    return recs.some((r) => {
      if (!r || r.source_type !== "homepage" || typeof r.value !== "string") return false;
      if (r.value.trim().toLowerCase() !== want) return false;
      const srcHost = hostnameFromUrl(r.source_url);
      return !!srcHost && (srcHost === websiteHost || sameBrandAcrossTld(srcHost, websiteHost));
    });
  } catch {
    return false;
  }
}

// Compute kvalitets-gate from observed signals. Pure function for testability.
export function computeKvalitetsGate(input: {
  http_status: number | null;
  email: string | null;
  website: string | null;
  about: string | null;
  products: unknown[];
  brreg: BrregLookupResult | null;
  nace_blacklist?: readonly string[];
  // Optional: agent_knowledge.field_provenance (JSON string or parsed object).
  // Only read by the cross-TLD branch of email_own_domain; omitted/unparsable
  // provenance means that branch never fires (fail-closed).
  field_provenance?: unknown;
}): {
  passes: boolean;
  flags: string[];
  reasons: Record<string, boolean>;
  // Informational only. Deliberately NOT a key in `reasons`: callers derive
  // fields_verified/fields_failed and `passes` from Object.entries(reasons).
  email_own_domain_via?: "cross_tld_homepage";
} {
  const flags: string[] = [];
  const blacklist = input.nace_blacklist ?? NACE_BLACKLIST;

  // website_ok
  const website_ok = input.http_status !== null && input.http_status >= 200 && input.http_status < 400;
  if (input.http_status === null) flags.push("website_unreachable");
  else if (input.http_status >= 400) flags.push(`http_${input.http_status}`);

  // email_own_domain
  //
  // Free-mail/ISP exemption (orch-pr-20260614-4):
  // Small Norwegian producers commonly use personal email addresses (gmail.com,
  // online.no, etc.) that share no domain with their website. This is a normal
  // operating pattern — not a data-quality failure. The domain-coherence layer
  // already treats free-mail hosts as neutral (FREE_MAIL_DOMAINS in
  // cross-source-validator.ts); we mirror that logic here so the kvalitets-gate
  // doesn't block producers solely because they use a personal mailbox.
  //
  // Behaviour:
  //   - emailMatchesSite: the existing host-match test (unchanged).
  //   - isFreeMail: eDom is a known free-mail/ISP provider.
  //   - email_own_domain = emailMatchesSite OR isFreeMail.
  //   - email_domain_mismatch flag only when a real (non-free-mail) address
  //     genuinely disagrees with the website host.
  //   - No-email case unchanged: email=null → email_own_domain=false (gate
  //     still requires an email; this fix only exempts free-mail addresses).
  const websiteHost = hostnameFromUrl(input.website);
  const eDom = emailDomain(input.email);
  const emailMatchesSite = !!(websiteHost && eDom && (eDom === websiteHost || eDom.endsWith("." + websiteHost) || websiteHost.endsWith("." + eDom)));
  const isFreeMail = !!(eDom && FREE_MAIL_DOMAINS.includes(eDom));
  //
  // Cross-TLD same-brand branch (dev-request
  // 2026-10-01-rfb-verifier-epostdomene-paa-tvers-av-tld): knattenfrukt.no
  // address on a knattenfrukt.com site. Accepted ONLY when domainsEquivalent
  // (the same rule domainCoherenceCheck uses) holds AND field_provenance.email
  // has a "homepage" record whose value equals this email (case-insensitive)
  // and whose source_url host is the site's host (or equivalent) — i.e. the
  // address was actually published on the producer's own site, which is what
  // keeps a look-alike domain owned by someone else out. No provenance, wrong
  // value or a foreign source_url host: unchanged email_domain_mismatch.
  let email_own_domain_via: "cross_tld_homepage" | undefined;
  if (!emailMatchesSite && !isFreeMail && websiteHost && eDom && input.email
      && sameBrandAcrossTld(eDom, websiteHost)
      && hasOwnSiteHomepageEmailProvenance(input.field_provenance, input.email, websiteHost)) {
    email_own_domain_via = "cross_tld_homepage";
  }
  const email_own_domain = emailMatchesSite || isFreeMail || !!email_own_domain_via;
  if (input.email && !email_own_domain) flags.push("email_domain_mismatch");

  // no_wrong_fit (NACE-blacklist)
  let no_wrong_fit = true;
  if (input.brreg?.naering) {
    for (const b of blacklist) {
      if (input.brreg.naering.includes(b)) {
        flags.push(`nace_blacklist:${b}`);
        no_wrong_fit = false;
        break;
      }
    }
  }

  // brreg_active
  let brreg_active = true;
  if (input.brreg) {
    if (input.brreg.is_konkurs) {
      flags.push("brreg_konkurs");
      brreg_active = false;
    } else if (!input.brreg.is_active) {
      flags.push("brreg_inactive");
      brreg_active = false;
    }
  }

  // content_threshold — about >= 80 chars OR products array >= 3
  const aboutLen = (input.about || "").length;
  const productsCount = input.products.length;
  const content_threshold = aboutLen >= 80 || productsCount >= 3;
  if (!content_threshold) flags.push("thin_content");

  const reasons = { website_ok, email_own_domain, no_wrong_fit, brreg_active, content_threshold };
  const passes = Object.values(reasons).every((v) => v);
  return email_own_domain_via ? { passes, flags, reasons, email_own_domain_via } : { passes, flags, reasons };
}

// Compute enrichment_status from content depth. Pure function.
export function computeEnrichmentStatus(input: {
  about: string | null;
  products: unknown[];
  address: string | null;
}): "thin" | "partial" | "rich" {
  const aboutLen = (input.about || "").length;
  const productsCount = input.products.length;
  if (aboutLen >= 150 && productsCount >= 3 && input.address) return "rich";
  if (aboutLen >= 80 || productsCount >= 1 || input.address) return "partial";
  return "thin";
}

// dev-request 2026-10-01-rfb-verifier-paraplyer-og-vertikaler-ut-c6: the RFB
// pickers only spend time on RFB rows — umbrella agents (Bondens marked
// markets, HANEN) and other verticals' rows (experiences, dental) that live in
// the same lokal.db are kept out. Same predicate as
// agentsBrregContactBackfillCandidateWhereSql (admin-agents.ts). Both columns
// live on `agents` (alias `a` in every picker). pickByIds deliberately does
// NOT use it: explicit run-verifier {agentIds} may target anything.
export const RFB_VERIFIER_SCOPE_SQL = `a.umbrella_type IS NULL AND COALESCE(a.vertical_id,'rfb') = 'rfb'`;

// ─── dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-
//     og-hanen (slice 3): re-run of listing-sourced profiles ────────────────
// A profile registered from its own Bondens marked / Hanen listing (agents.url
// empty, a `listing_url:` tag) whose stored second-line result has no
// `listing_evidence` marker yet has never been judged with its listing as
// evidence. While the second line is on (RFB_SECOND_LINE_VERIFICATION_ENABLED
// exactly "true", read at call time), such rows go first in the verifier's
// own pickers (pickBatchBiased — the hourly run — and pickPendingVerifyBatch —
// the bulk sweep), and the sweep's 30-day no-progress parking does not hold
// them back. The first run with the second line writes the marker (also when
// the deterministic checks stop it before the listing is fetched), after which
// the row is ordinary again: one re-run per profile, no new endpoint. The
// marker lives in verification_review_reason, which every verifier run
// rebuilds: a run with the second line OFF drops it, so turning the flag off
// and on again gives each listing row one more priority re-run. The tag
// is only a selector here (canonical prefixes only, and no own website in
// agent_knowledge either); the verifier re-validates it with parseListingUrl.
// A row the selector matches that does NOT get a listing-evidence run (tag
// rejected by parseListingUrl, first line passed, …) gets a terminal marker
// `listing_evidence.status = "not_applicable"` (runVerifierBatch,
// listingSelectorMatch), so no row is re-run more than once per flag-on period.
// The SQL tag test and matchesListingRerunTag are the SAME case-sensitive
// substring test (instr / includes on LISTING_RERUN_TAG_PREFIXES) — never
// LIKE, which is ASCII case-insensitive and has wildcards (review r2 B1).
// Columns: agents.url/tags (CREATE TABLE agents), agent_knowledge.
// verification_review_reason (init.ts ALTER, NOT NULL DEFAULT '{}').
/** JS twin of listingRerunPendingSql's tag test (canonical prefixes, as the
 *  JSON-quoted array element). PURE. */
export const LISTING_RERUN_TAG_PREFIXES: readonly string[] = [
  '"listing_url:https://bondensmarked.no/produsenter/',
  '"listing_url:https://hanen.no/bedrift/',
  '"listing_url:https://matarena.no/portfolio/',
  '"listing_url:https://www.osteloypa.no/produsenter/#',
];

export function matchesListingRerunTag(tagsJson: string | null): boolean {
  const t = tagsJson ?? "";
  return LISTING_RERUN_TAG_PREFIXES.some((p) => t.includes(p));
}

// Constant SQL literal for a prefix (no caller data; ' doubled defensively).
const sqlLiteral = (v: string): string => `'${v.replace(/'/g, "''")}'`;

export function listingRerunPendingSql(): string | null {
  if (process.env.RFB_SECOND_LINE_VERIFICATION_ENABLED !== "true") return null;
  return `(COALESCE(TRIM(a.url), '') = ''
          AND COALESCE(TRIM(k.website), '') = ''
          AND (${LISTING_RERUN_TAG_PREFIXES.map((p) => `instr(a.tags, ${sqlLiteral(p)}) > 0`).join(" OR ")})
          AND NOT (json_valid(k.verification_review_reason)
                   AND json_type(k.verification_review_reason, '$.second_line.listing_evidence') IS NOT NULL))`;
}

// Pick the next batch of agents to verify. Oldest-verified first;
// http-failures bumped to the front so we re-check broken sites.
export function pickBatch(db: any, limit = 30): any[] {
  const hidden = catalogHiddenIdExclusionSql(db, "a");
  return db
    .prepare(
      `SELECT a.id, a.name, a.url AS agent_url, a.city AS location_city, a.is_verified,
              k.email, k.phone, k.address,
              k.website, k.about, k.products, k.field_provenance,
              k.verification_status, k.enrichment_status,
              k.last_verified_at, k.last_http_check_at, k.last_http_status
         FROM agents a
   INNER JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE ${RFB_VERIFIER_SCOPE_SQL}
          AND k.verification_status NOT IN ('opt_out', 'terminal_unconfirmable')${hidden}
     -- dev-request 2026-08-23-terminal-unconfirmable: demonstrably
     -- unconfirmable agents (Brreg-dead, or zero identity sources on the
     -- second line) are removed from the hourly sweep permanently, same as
     -- opt_out — see deriveVerificationStatus / the second-line block above.
     -- Round-robin: same ordering rationale as pickBatchBiased's ORDER
     -- constant below (skive F) — sweep_processed_at first so every agent
     -- is processed once before any repeat, dead-URL priority as tie-break.
     ORDER BY COALESCE(k.sweep_processed_at, '1970-01-01') ASC,
              CASE WHEN k.last_http_status >= 400 THEN 0 ELSE 1 END,
              COALESCE(k.last_verified_at, '1970-01-01') ASC
        LIMIT ?`
    )
    .all(limit);
}

// ─── dev-request 2026-09-16-run-verifier-agentids-og-pool-blocker-explain-
//     gate-felt: explicit-id picker ─────────────────────────────────────────
//
// Given a caller-provided list of agent ids, select exactly those rows —
// used when runVerifierBatch's `agentIds` opt is set, which REPLACES the
// normal pickFn-driven batch-selection entirely (see runVerifierBatch's
// `agentIds` doc comment below). Same column set as every other picker so
// the downstream gate/loop logic works completely unchanged. Deliberately
// no verification_status filter and no ordering by recency — the caller
// named the exact set, so this just fetches those rows (that still have an
// agent_knowledge row) in whatever order SQLite's IN(...) returns them.
export function pickByIds(db: any, ids: string[]): any[] {
  if (!ids || ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const hidden = catalogHiddenIdExclusionSql(db, "a");
  return db
    .prepare(
      `SELECT a.id, a.name, a.url AS agent_url, a.city AS location_city, a.is_verified,
              k.email, k.phone, k.address,
              k.website, k.about, k.products, k.field_provenance,
              k.verification_status, k.enrichment_status,
              k.last_verified_at, k.last_http_check_at, k.last_http_status
         FROM agents a
   INNER JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE a.id IN (${placeholders})${hidden}`
    )
    .all(...ids);
}

// dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
// profiler (punkt 5): POST /admin/run-verifier `select` value for rows whose
// LAST stored second-line result had no judge verdict (infra_failure) or was
// skipped because the run had given up on the judge (judge_unavailable).
// Read from agent_knowledge.verification_review_reason (the persisted
// cross_source_reason JSON) — no new column. RFB scope, same as pickBatch;
// catalog-hidden rows are excluded by pickByIds when the run starts.
export const SECOND_LINE_INFRA_FAILURE_SELECTOR = "second_line_infra_failure";

export function selectSecondLineInfraFailureIds(db: any): string[] {
  try {
    const rows = db
      .prepare(
        `SELECT a.id
           FROM agents a
     INNER JOIN agent_knowledge k ON k.agent_id = a.id
          WHERE ${RFB_VERIFIER_SCOPE_SQL}
            AND json_valid(k.verification_review_reason)
            AND (json_extract(k.verification_review_reason, '$.second_line.infra_failure') = 1
                 OR json_extract(k.verification_review_reason, '$.second_line.judge_unavailable') = 1)
       ORDER BY k.last_verified_at ASC, a.id ASC`
      )
      .all() as Array<{ id: string }>;
    return rows.map((r) => r.id);
  } catch {
    return [];
  }
}

// PR-27: Re-process review_required + data_insufficient agents first.
// After PR-25 backfill + PR-26 aggregateVerdict fix, many of these
// now have proper provenance and can be moved to `verified`. Default
// pickBatch order (oldest last_verified_at) would re-process them last
// because their last_verified_at is recent. This variant scopes the
// pool to just those rows, oldest-first, so the caller can drain the
// review queue quickly.
//
// dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction
// (item 3): agents the domain-coherence sweep already looked at and could
// not confidently fix (coherent-but-review_required-for-another-reason,
// manual_review_needed, or circular_scramble_candidate) are excluded for
// 30 days — mirrors PR #248's HOMEPAGE_PARKING_DISABLED idiom in
// marketplace.ts's homepage-provenance-batch auto-select, so this daily
// drain stops re-processing the same 0-state-change cohort every run.
// The exclusion only holds while nothing has changed: if
// verification_review_reason differs from the snapshot taken at
// check-time, the agent is NOT silenced (something new happened).
// Env read at call time so the rollback flag works without a restart.
export function pickReviewQueueBatch(db: any, limit = 30): any[] {
  const parkingExclusion = process.env.DOMAIN_RECONCILIATION_PARKING_DISABLED === "true"
    ? ""
    : `AND (
         k.domain_reconciliation_checked_at IS NULL
         OR k.domain_reconciliation_checked_at <= datetime('now','-30 days')
         OR k.verification_review_reason != COALESCE(k.domain_reconciliation_reason_snapshot, '')
       )`;
  const hidden = catalogHiddenIdExclusionSql(db, "a");
  return db
    .prepare(
      `SELECT a.id, a.name, a.url AS agent_url, a.city AS location_city, a.is_verified,
              k.email, k.phone, k.address,
              k.website, k.about, k.products, k.field_provenance,
              k.verification_status, k.enrichment_status,
              k.last_verified_at, k.last_http_check_at, k.last_http_status
         FROM agents a
   INNER JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE k.verification_status IN ('review_required', 'data_insufficient')${hidden}
          ${parkingExclusion}
     ORDER BY COALESCE(k.last_verified_at, '1970-01-01') ASC
        LIMIT ?`
    )
    .all(limit);
}

// ─── dev-request 2026-09-17-rfb-review-required-poolblokker-uten-forklaring-
//     og-uten-reevaluering, punkt 2: stale review_required re-evaluation ──
//
// The daily verifier loop's existing pickers (pickBatch/pickBatchBiased) DO
// touch review_required rows, but with no dedicated freshness guarantee —
// a census (2026-09-17) found ~74-75 review_required rows stuck for a full
// week with verifier throughput to `verified` of only 2,3,1,0/day (5 rows
// even regressed 2026-09-15), and 35 of those 74 already appear to satisfy
// every VISIBLE requirement. Whatever the cause, a row that has genuinely
// gained new corroborating evidence since its last verdict (e.g. a fresh
// homepage-provenance crawl, a DNS check that cleared) has no guaranteed
// path back through the gate. This picker gives review_required rows an
// explicit, bounded, oldest-first re-check: verifier_verdict_as_of (=
// agent_knowledge.last_verified_at, the same column
// admin-pool-blocker-explain.ts already surfaces under that name) older
// than 7 days, oldest first, capped at 40 rows. A NULL last_verified_at
// (never verified — should not normally occur for review_required, but
// defensively treated as "definitely stale") is included.
//
// Purely additive: this is a SELECTION function only. The rows it returns
// go through runVerifierBatch's normal loop and the EXACT SAME gate/guards
// as every other candidate — a row that still fails a real requirement is
// re-derived to review_required again, unchanged. No threshold here, no
// leniency; see runVerifierBatch's `includeStaleReviewRequired` merge.
//
// Both sides of the comparison are wrapped in SQLite's own datetime(...) —
// same footgun this codebase has already hit twice (admin-domain-
// coherence.ts's stampParking() precedent, admin-verifier-claim-counts.ts's
// file-header comment): last_verified_at is written as full JS-ISO
// ('T'/ms/'Z', via new Date().toISOString() in applyVerifierOutcome), while
// a raw 'datetime('now','-7 days')' bound is SQLite-native
// ("YYYY-MM-DD HH:MM:SS"). A plain string comparison between those two
// formats sorts incorrectly (SQLite's default collation puts 'T' above
// ' '); datetime(...) on both sides normalizes to the same canonical form
// before comparing, regardless of which format the column's own value is
// in.
export function pickStaleReviewRequiredBatch(db: any, cap = 40): any[] {
  const hidden = catalogHiddenIdExclusionSql(db, "a");
  return db
    .prepare(
      `SELECT a.id, a.name, a.url AS agent_url, a.city AS location_city, a.is_verified,
              k.email, k.phone, k.address,
              k.website, k.about, k.products, k.field_provenance,
              k.verification_status, k.enrichment_status,
              k.last_verified_at, k.last_http_check_at, k.last_http_status
         FROM agents a
   INNER JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE k.verification_status = 'review_required'${hidden}
          AND (
            k.last_verified_at IS NULL
            OR datetime(k.last_verified_at) <= datetime('now', '-7 days')
          )
     ORDER BY datetime(COALESCE(k.last_verified_at, '1970-01-01')) ASC
        LIMIT ?`
    )
    .all(cap);
}

// ─── orch-pr-20260614-2: bulk pending_verify picker ────────────────────────
//
// Dedicated picker for the bulk-sweep job (src/services/verifier-sweep.ts).
// Unlike pickBatchBiased (70/30 split), this scopes EXCLUSIVELY to
// `pending_verify` agents so the sweep makes monotone progress draining
// the backlog without interleaving other status buckets.
//
// Order: oldest COALESCE(sweep_processed_at, last_verified_at, '1970-01-01')
// first — ensures agents that haven't been touched by any sweep run come first,
// then falls back to last_verified_at for agents that were verified once but
// slipped back to pending.
//
// opt_out is explicitly excluded even though pending_verify and opt_out are
// mutually exclusive in practice — defensive filter matches all other pickers.
//
// dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction
// (item 6 follow-up): agents parked by 3 consecutive no-progress re-verify
// outcomes (pending_verify_parked_since, stamped in applyVerifierOutcome
// below) are excluded for 30 days — mirrors pickReviewQueueBatch's
// DOMAIN_RECONCILIATION_PARKING_DISABLED idiom (itself mirroring PR #248's
// HOMEPAGE_PARKING_DISABLED in marketplace.ts) so the bulk sweep stops
// re-probing a cohort proven unresolvable by re-verification alone. Env
// read at call time so the rollback flag works without a restart.
export function pickPendingVerifyBatch(db: any, limit = 50): any[] {
  // Slice 3 (listing re-run): see listingRerunPendingSql. null ⇒ the SQL
  // below is exactly what it was before.
  const listingRerun = listingRerunPendingSql();
  const parkingExclusion = process.env.PENDING_VERIFY_PARKING_DISABLED === "true"
    ? ""
    : listingRerun
      ? `AND (k.pending_verify_parked_since IS NULL OR k.pending_verify_parked_since <= datetime('now','-30 days') OR ${listingRerun})`
      : `AND (k.pending_verify_parked_since IS NULL OR k.pending_verify_parked_since <= datetime('now','-30 days'))`;
  const listingFirst = listingRerun ? `CASE WHEN ${listingRerun} THEN 0 ELSE 1 END, ` : "";
  const hidden = catalogHiddenIdExclusionSql(db, "a");
  return db
    .prepare(
      `SELECT a.id, a.name, a.url AS agent_url, a.city AS location_city, a.is_verified,
              k.email, k.phone, k.address,
              k.website, k.about, k.products, k.field_provenance,
              k.verification_status, k.enrichment_status,
              k.last_verified_at, k.last_http_check_at, k.last_http_status
         FROM agents a
   INNER JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE ${RFB_VERIFIER_SCOPE_SQL}
          AND k.verification_status = 'pending_verify'
          AND k.verification_status NOT IN ('opt_out')${hidden}
          ${parkingExclusion}
     ORDER BY ${listingFirst}COALESCE(k.sweep_processed_at, k.last_verified_at, '1970-01-01') ASC
        LIMIT ?`
    )
    .all(limit);
}

// Count remaining pending_verify agents. Used by the sweep endpoints to
// report how much backlog is left after each API call.
export function countPendingVerify(db: any): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM agent_knowledge
        WHERE verification_status = 'pending_verify'`
    )
    .get() as { n: number } | undefined;
  return row?.n ?? 0;
}

// orch-pr-87: 70/30 growth-biased picker. Default behaviour for
// /admin/run-verifier going forward — keeps the systematic-sweep
// guarantee for already-`verified` agents while biasing capacity
// toward the growth-reservoir buckets (pending_verify, review_required,
// unverified, data_insufficient) where actual pool-growth is unlocked.
//
// Split semantics:
//   - growthCount = Math.floor(limit * growthRatio)   (default 21 of 30)
//   - verifiedCount = limit - growthCount             (default 9 of 30)
//   - verified sub-query: WHERE verification_status = 'verified'
//   (2026-10-10-rfb-verifier-kapasitet-til-fulle-profiler: verifiedCount is
//   now a cap, filled only by verified rows that need a re-check; the rest
//   goes to growth — see the block just above pickBatchBiased.)
//
// orch-pr-20260704-poolfix: 'unverified' (the agent_knowledge column
// DEFAULT for brand-new rows, see database/init.ts) added to the growth
// bucket. It was previously in neither bucket here, so newly-created
// agents were silently skipped by every run of the hourly cron once the
// legacy pending_verify backlog drained — pickBatch (the non-biased
// picker) already includes 'unverified' via its blanket
// `NOT IN ('opt_out')` filter, so this just brings pickBatchBiased back
// in line with that existing, wider population.
//
// orch-pr-20260718-gate-integrity-slice3: the growth bucket used to be
// filled by a single query pooling all 4 growth statuses behind one
// `ORDER BY ..., COALESCE(last_verified_at, '1970-01-01') ASC` clause.
// Freshly-scraped `unverified` rows have `last_verified_at IS NULL`,
// which COALESCE maps to '1970-01-01' — sorting ahead of every row that
// already carries a real (even if very stale) timestamp. Since new
// `unverified` rows keep appearing continuously from scraping, they won
// every growth slot on every run and the `pending_verify` /
// `review_required` backlogs were never reached. Fixed by giving each of
// the 4 growth statuses its own quota (a near-equal split of
// `growthTarget`, remainder slots going to the priority order
// ['pending_verify', 'review_required', 'unverified', 'data_insufficient']
// so the starved backlog cohorts get first claim on any remainder), each
// queried independently with the SAME ORDER clause. If any status's own
// query comes up short (not enough rows in that cohort), the shortfall
// is backfilled from the combined 4-status pool, excluding ids already
// picked — mirroring the existing growth/verified cross-bucket backfill
// pattern below.
//   - all growth queries ordered HTTP-failed-first then oldest
//     last_verified_at first (matches pickBatch's existing front-bump
//     behaviour).
//
// Fall-back: if the growth or verified bucket (after its own internal
// backfill, for growth) returns fewer rows than its target, the deficit
// is filled from the OTHER bucket so the caller always gets up to
// `limit` candidates when any exist.
//
// opt_out agents are always excluded (matches pickBatch).
// ── dev-request 2026-10-10-rfb-verifier-kapasitet-til-fulle-profiler ──────
//
// Spec point 1 (verified slots): a verified slot only goes to a verified row
// that needs a re-check (verifiedRecheckNeededSql below). The verified share
// is now a CAP (limit - floor(limit * growthRatio), default 9 of 30), not a
// fixed quota: slots that no verified row needs go to the growth rows.
//
// Spec point 2 (order inside pending_verify / review_required): rows with a
// full profile (isFullProfileForVerifierRanking) come first. To keep the
// 2026-08-10 round-robin rule, the ranking only reorders a LOOKAHEAD window at
// the head of the existing round-robin ORDER (the next
// FULL_PROFILE_RANKING_LOOKAHEAD rows in rotation): a full-profile row can be
// picked earlier than its turn, but once processed its sweep_processed_at
// sends it to the back of the rotation like any other row, so no row is
// picked again and again and rows without a full profile still reach the
// head of the queue. A full-profile row swept within the last
// FULL_PROFILE_RANKING_MIN_AGE_HOURS is not boosted, so a cohort smaller than
// the lookahead (review_required) cannot re-pick its full profiles each run.
//
// Spec point 5 (visibility): every row pickBatchBiased returns carries
// `pick_slot` (VerifierPickSlot); runVerifierBatch copies it onto the result
// and buildRunEnvelope counts it into the run-ledger claims.

export type VerifierPickSlot =
  | "verified_recheck"     // verified row that needs a re-check (point 1)
  | "verified_fill"        // verified row picked only because growth ran out
  | "growth_full_profile"  // growth row with a full profile (point 2)
  | "growth_other";        // any other growth row

// How many rows at the head of the round-robin queue the full-profile ranking
// may reorder, per status (pending_verify, review_required).
export const FULL_PROFILE_RANKING_LOOKAHEAD = 120;
// A full-profile row processed less than this long ago gets no boost: it keeps
// its round-robin place (at most one boosted pass per row per 3 days).
export const FULL_PROFILE_RANKING_MIN_AGE_HOURS = 72;

// A verified row whose URL probe will be older than the pool's 30-day limit
// within this many days counts as "needs a re-check" (pool rule:
// url_last_probed > now-30d in the outreach_ready_pool VIEW).
export const VERIFIED_RECHECK_URL_MAX_AGE_DAYS = 30;
export const VERIFIED_RECHECK_URL_LEAD_DAYS = 7;

// A verified row whose second contact is due within this many days counts as
// "needs a re-check".
export const VERIFIED_RECHECK_SECOND_TOUCH_LEAD_DAYS = 14;

// Round-robin guard for the re-check reasons that do not clear themselves
// when the row is processed (flagged, in/entering the pool, second contact
// due): such a row only counts as needing a re-check again once its last
// verifier pass (sweep_processed_at, the picker's own recency key) is at least
// this old. Same value as FULL_PROFILE_RANKING_MIN_AGE_HOURS for growth rows:
// with 9 runs a night a pool row is re-checked at most once per 3 nights,
// well inside the pool's 30-day URL limit (which clause (a) covers on its own
// — for a row with a website a re-check renews url_last_probed, so (a) needs
// no guard; a row without a website is never probed, keeps url_last_probed
// NULL, and is therefore left out of clause (a)).
export const VERIFIED_RECHECK_MIN_AGE_HOURS = 72;

// Same value as resolveRfbMarketingGateCooldownDays() in
// services/rfb-marketing-daily.ts (the cooldown mode=second waits after the
// last send before the next contact). Mirrored, not imported, because
// rfb-marketing-daily.ts imports this file; a unit test asserts they agree.
export function verifierSecondTouchCooldownDays(): number {
  const sendPathCooldown = Math.max(1, parseInt(String(process.env.OUTREACH_COOLDOWN_DAYS ?? "60"), 10) || 60);
  return Math.max(60, sendPathCooldown);
}

// Same value as OUTREACH_MAX_TOUCH_VERN_DEFAULT_THRESHOLD
// (services/outreach-max-touch-vern.ts): a row with this many sends gets no
// further contact, so no "second contact due" re-check either.
const VERIFIED_RECHECK_MAX_SENDS = 3;

function sqliteTableExists(db: any, name: string): boolean {
  try {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name);
  } catch {
    return false;
  }
}

function sqliteColumnExists(db: any, table: string, column: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
  } catch {
    return false;
  }
}

/**
 * SQL predicate (aliases a = agents, k = agent_knowledge) for "this verified
 * row needs a re-check" — spec point 1. True when ANY of:
 *   (a) URL check about to go stale: the row has a website (k.website set —
 *       the only URL runVerifierBatch probes, `if (agent.website)`) and
 *       url_last_probed is NULL or older than 30 - 7 = 23 days (the pool
 *       drops a row at 30 days);
 *   (b) flagged: last HTTP check failed (>= 400), last URL probe not 2xx/3xx,
 *       homepage parked as unreachable, or a Brreg flag that disqualifies
 *       (dissolved / bankrupt / wrong_nace);
 *   (c) in or entering the pool: email set, enrichment rich/partial, content
 *       over POOL_CONTENT_THRESHOLD_SQL, and no RFB send yet — the
 *       outreach_ready_pool VIEW's own conditions, minus the URL freshness
 *       that this re-check is there to renew;
 *   (d) second contact due within 14 days either way: 1-2 earlier sends (by
 *       agent id or recipient e-mail, any vertical — the same keys mode=second
 *       uses) and the due date (latest send + cooldown) between now-14d and
 *       now+14d. Long-overdue rows are not a re-check reason.
 * (b), (c) and (d) only count when the row's sweep_processed_at is NULL or
 * older than VERIFIED_RECHECK_MIN_AGE_HOURS (round-robin guard); (a) clears
 * itself because a re-check of a row with a website renews url_last_probed.
 * A row without a website is never probed, so its url_last_probed stays NULL
 * for good (applyVerifierOutcome's COALESCE keeps the old value): it is not a
 * clause (a) row, or it would be re-checked in every run. It can still be
 * picked through (b)-(d), behind the guard.
 * Clauses whose table/column is missing (minimal test schemas) are left out.
 */
export function verifiedRecheckNeededSql(db: any): string {
  const clauses: string[] = [];
  const urlClauses: string[] = [];
  const hasK = (c: string) => sqliteColumnExists(db, "agent_knowledge", c);

  if (hasK("url_last_probed") && hasK("website")) {
    const days = VERIFIED_RECHECK_URL_MAX_AGE_DAYS - VERIFIED_RECHECK_URL_LEAD_DAYS;
    urlClauses.push(
      `(k.website IS NOT NULL AND k.website != ''` +
      ` AND (k.url_last_probed IS NULL OR datetime(k.url_last_probed) <= datetime('now', '-${days} days')))`
    );
  }

  if (hasK("last_http_status")) clauses.push(`(k.last_http_status IS NOT NULL AND k.last_http_status >= 400)`);
  if (hasK("url_last_status")) {
    clauses.push(`(k.url_last_status IS NOT NULL AND (k.url_last_status < 200 OR k.url_last_status >= 400))`);
  }
  if (hasK("homepage_unreachable_since")) clauses.push(`k.homepage_unreachable_since IS NOT NULL`);
  if (sqliteColumnExists(db, "agents", "brreg_flag")) {
    clauses.push(`a.brreg_flag IN ('dissolved', 'bankrupt', 'wrong_nace')`);
  }

  const hasSentLog = sqliteTableExists(db, "outreach_sent_log");
  const hasRecipient = hasSentLog && sqliteColumnExists(db, "outreach_sent_log", "recipient_email");
  const hasVertical = hasSentLog && sqliteColumnExists(db, "outreach_sent_log", "vertical_id");
  const sentMatch = (o: string) =>
    hasRecipient
      ? `(${o}.agent_id = a.id OR (${o}.recipient_email IS NOT NULL AND ${o}.recipient_email = LOWER(k.email)))`
      : `${o}.agent_id = a.id`;

  if (hasK("enrichment_status") && hasK("about") && hasK("products")) {
    const notSent = hasSentLog
      ? ` AND NOT EXISTS (SELECT 1 FROM outreach_sent_log o WHERE ${hasVertical ? "o.vertical_id = 'rfb' AND " : ""}${sentMatch("o")})`
      : "";
    clauses.push(
      `(k.email IS NOT NULL AND k.email != '' AND k.enrichment_status IN ('rich', 'partial') AND ${POOL_CONTENT_THRESHOLD_SQL}${notSent})`
    );
  }

  if (hasSentLog) {
    // due = last send + cooldown, within [now-14d, now+14d]
    // ⇔ last send within [now-(cooldown+14)d, now-(cooldown-14)d].
    const cooldown = verifierSecondTouchCooldownDays();
    const lead = VERIFIED_RECHECK_SECOND_TOUCH_LEAD_DAYS;
    const newestDays = Math.max(0, cooldown - lead);
    const oldestDays = cooldown + lead;
    clauses.push(
      `((SELECT COUNT(*) FROM outreach_sent_log o2 WHERE ${sentMatch("o2")}) BETWEEN 1 AND ${VERIFIED_RECHECK_MAX_SENDS - 1}` +
      ` AND (SELECT MAX(datetime(o3.sent_at)) FROM outreach_sent_log o3 WHERE ${sentMatch("o3")})` +
      ` BETWEEN datetime('now', '-${oldestDays} days') AND datetime('now', '-${newestDays} days'))`
    );
  }

  const guarded = clauses.length === 0
    ? []
    : hasK("sweep_processed_at")
      ? [`((k.sweep_processed_at IS NULL OR datetime(k.sweep_processed_at) <= datetime('now', '-${VERIFIED_RECHECK_MIN_AGE_HOURS} hours')) AND (${clauses.join(" OR ")}))`]
      : [`(${clauses.join(" OR ")})`];
  const all = [...urlClauses, ...guarded];
  return all.length > 0 ? `(${all.join(" OR ")})` : "0";
}

// Lazy: routes/admin-outreach-candidates.ts pulls in route modules; loading it
// only when the ranking runs keeps it out of this file's import graph.
function productsAreOnlyCategoryNames(products: unknown): boolean {
  const json = typeof products === "string" ? products : JSON.stringify(products ?? []);
  const mod = require("../routes/admin-outreach-candidates") as typeof import("../routes/admin-outreach-candidates");
  return mod.productsAreGenericCategoryNames(json);
}

/**
 * "Full profile" for the verifier's growth-row ranking (spec point 2). Uses
 * the gate's own helpers, not a copy:
 *   - website set (k.website);
 *   - e-mail on the site's domain or a free-mail address —
 *     computeKvalitetsGate's reasons.email_own_domain (incl. its cross-TLD
 *     homepage branch);
 *   - content over the threshold — computeKvalitetsGate's
 *     reasons.content_threshold — and products that are not only category
 *     names (productsAreGenericCategoryNames, the outreach gate's
 *     generic_products_only check);
 *   - address backed by at least two agreeing non-inference Tier A/B sources
 *     (or an owner source) — crossSourceAgreement(…, "address").verdict ===
 *     "pool_eligible", the same check runVerifierBatch applies.
 * The HTTP check is not known before the run, so the gate is called with a
 * placeholder 200 and only the reasons above are read. Phone is NOT used.
 */
export function isFullProfileForVerifierRanking(row: {
  name?: string | null;
  email?: string | null;
  website?: string | null;
  about?: string | null;
  products?: unknown;
  field_provenance?: unknown;
}): boolean {
  try {
    const website = (row.website ?? "").trim();
    const email = (row.email ?? "").trim();
    if (!website || !email) return false;

    const gate = computeKvalitetsGate({
      http_status: 200,
      email,
      website,
      about: row.about ?? null,
      products: parseProducts(row.products),
      brreg: null,
      field_provenance: row.field_provenance,
    });
    if (!gate.reasons.email_own_domain || !gate.reasons.content_threshold) return false;
    if (productsAreOnlyCategoryNames(row.products)) return false;

    let fieldProv: Record<string, unknown> = {};
    const raw = row.field_provenance;
    if (typeof raw === "string") fieldProv = JSON.parse(raw || "{}");
    else if (raw && typeof raw === "object") fieldProv = raw as Record<string, unknown>;
    return crossSourceAgreement(fieldProv, "address", { ownName: row.name ?? null }).verdict === "pool_eligible";
  } catch {
    return false;
  }
}

export function pickBatchBiased(
  db: any,
  limit = 30,
  growthRatio = 0.7
): any[] {
  const verifiedCap = limit - Math.floor(limit * growthRatio);

  const SELECT_COLS = `SELECT a.id, a.name, a.url AS agent_url, a.city AS location_city, a.is_verified,
              k.email, k.phone, k.address,
              k.website, k.about, k.products, k.field_provenance,
              k.verification_status, k.enrichment_status,
              k.last_verified_at, k.last_http_check_at, k.last_http_status,
              k.sweep_processed_at
         FROM agents a
   INNER JOIN agent_knowledge k ON k.agent_id = a.id${catalogHiddenIdExclusionSql(db, "a")}`;
  // (The catalog_hidden exclusion — "" when there is no hidden row — sits in
  // the INNER JOIN's ON clause: for an inner join that is the same as a WHERE
  // term, and it reaches every query below through this shared prefix.)

  // ── Round-robin ordering (dev-request 2026-08-10-verifier-portkjede-og-
  // provenansrydding, skive F — Daniel: «Unngå å kjøre gjennom de samme
  // agentene hver runde, kun prosesser hver agent en gang per runde, og
  // ikke på nytt»).
  //
  // The previous ORDER put `last_http_status >= 400` FIRST as an absolute
  // key, so the dead-website cohort occupied the head of every bucket's
  // queue on every single round. With this picker's per-status quota
  // (limit 40 → 7 pending_verify slots), a dead-URL cohort larger than the
  // quota meant healthy pending_verify agents were never reachable at all —
  // measured live 2026-08-10: 24 consecutive rounds moved pending_verify
  // only 1017→1015 while all 45 review_required rows were re-processed
  // ~3.5× each.
  //
  // `sweep_processed_at` (stamped on EVERY verifier write by
  // applyVerifierOutcome below, column added by orch-pr-87) is now the
  // PRIMARY key: never-swept agents (NULL → '1970-01-01') come first, and a
  // just-processed agent goes to the back of the queue. That is exactly
  // "each agent once per round, then the next round" — a full rotation is
  // guaranteed before any agent repeats. The dead-URL priority is preserved
  // as a TIE-BREAK among agents with equal sweep recency, so it still front-
  // loads broken sites within a round without being able to starve a round.
  const ORDER_KEYS = `COALESCE(k.sweep_processed_at, '1970-01-01') ASC,
              CASE WHEN k.last_http_status >= 400 THEN 0 ELSE 1 END,
              COALESCE(k.last_verified_at, '1970-01-01') ASC`;
  // Slice 3 (listing re-run): listing profiles not yet judged with their
  // listing go first in every bucket. null ⇒ ORDER exactly as before.
  const listingRerun = listingRerunPendingSql();
  const ORDER = listingRerun
    ? `ORDER BY CASE WHEN ${listingRerun} THEN 0 ELSE 1 END, ${ORDER_KEYS}`
    : `ORDER BY ${ORDER_KEYS}`;

  const recheckSql = verifiedRecheckNeededSql(db);

  // ── Verified slots first (spec point 1): only rows that need a re-check,
  // up to the cap. Whatever the cap leaves unused goes to growth below.
  const verifiedRows: any[] = verifiedCap > 0
    ? db.prepare(
        `${SELECT_COLS}
          WHERE ${RFB_VERIFIER_SCOPE_SQL}
          AND k.verification_status = 'verified'
          AND ${recheckSql}
          ${ORDER}
          LIMIT ?`
      ).all(verifiedCap)
    : [];
  for (const r of verifiedRows) r.pick_slot = "verified_recheck" as VerifierPickSlot;

  const growthTarget = limit - verifiedRows.length;

  // Priority order matters: statuses earlier in this list get the
  // "remainder" slots when growthTarget doesn't divide evenly by 4.
  // The backlog cohorts (pending_verify, review_required) get remainder
  // priority since they're the ones that were starved by the old
  // pooled-query behaviour.
  const GROWTH_STATUSES = ['pending_verify', 'review_required', 'unverified', 'data_insufficient'];
  // Spec point 2: full-profile-first ranking applies to these two statuses.
  const RANKED_STATUSES = new Set(['pending_verify', 'review_required']);

  const perStatusBase = Math.floor(growthTarget / GROWTH_STATUSES.length);
  const perStatusRemainder = growthTarget % GROWTH_STATUSES.length;

  const tagGrowth = (r: any): any => {
    if (r._full_profile === undefined) r._full_profile = isFullProfileForVerifierRanking(r);
    r.pick_slot = (r._full_profile ? "growth_full_profile" : "growth_other") as VerifierPickSlot;
    delete r._full_profile;
    return r;
  };

  const growthRows: any[] = [];
  const growthHaveIds = new Set<string>();
  GROWTH_STATUSES.forEach((status, idx) => {
    const quota = perStatusBase + (idx < perStatusRemainder ? 1 : 0);
    if (quota <= 0) return;
    const ranked = RANKED_STATUSES.has(status);
    let rows: any[] = db.prepare(
      `${SELECT_COLS}
        WHERE ${RFB_VERIFIER_SCOPE_SQL}
          AND k.verification_status = ?
        ${ORDER}
        LIMIT ?`
    ).all(status, ranked ? Math.max(quota, FULL_PROFILE_RANKING_LOOKAHEAD) : quota);
    if (ranked) {
      // Stable: boosted full profiles first, otherwise the round-robin ORDER
      // as is. A full profile processed within the last
      // FULL_PROFILE_RANKING_MIN_AGE_HOURS is not boosted (keeps its
      // round-robin place), so a small cohort that fits inside the lookahead
      // window cannot have its full profiles re-picked on every run.
      const boostBefore = Date.now() - FULL_PROFILE_RANKING_MIN_AGE_HOURS * 3600_000;
      rows = rows
        .map((r, i) => {
          r._full_profile = isFullProfileForVerifierRanking(r);
          const swept = r.sweep_processed_at ? Date.parse(String(r.sweep_processed_at)) : NaN;
          const boost = r._full_profile && (Number.isNaN(swept) || swept <= boostBefore);
          return { r, i, boost };
        })
        .sort((x, y) => Number(y.boost) - Number(x.boost) || x.i - y.i)
        .slice(0, quota)
        .map((x) => x.r);
    }
    for (const r of rows) {
      growthRows.push(tagGrowth(r));
      growthHaveIds.add(r.id);
    }
  });

  // Per-status quotas can come up short (a cohort simply doesn't have
  // enough rows) — backfill the shortfall from the combined 4-status
  // pool, excluding ids already selected: over-fetch to
  // (already-have + shortfall) = growthTarget, filter dupes, slice to
  // the shortfall.
  const growthQuotaShortfall = growthTarget - growthRows.length;
  if (growthQuotaShortfall > 0) {
    const growthBackfill = (db.prepare(
      `${SELECT_COLS}
        WHERE ${RFB_VERIFIER_SCOPE_SQL}
          AND k.verification_status IN ('pending_verify', 'review_required', 'unverified', 'data_insufficient')
        ${ORDER}
        LIMIT ?`
    ).all(growthTarget) as any[])
      .filter((r: any) => !growthHaveIds.has(r.id))
      .slice(0, growthQuotaShortfall);
    for (const r of growthBackfill) {
      growthRows.push(tagGrowth(r));
      growthHaveIds.add(r.id);
    }
  }

  // Fall-back: growth ran out → fill the rest with verified rows, the ones
  // that need a re-check first (none of those are left if the cap was not
  // reached, but the cap may have stopped them), then any verified row.
  const growthDeficit = growthTarget - growthRows.length;
  let extraVerified: any[] = [];
  if (growthDeficit > 0) {
    const haveIds = new Set(verifiedRows.map((r: any) => r.id));
    extraVerified = (db.prepare(
      `${SELECT_COLS}
        WHERE ${RFB_VERIFIER_SCOPE_SQL}
          AND k.verification_status = 'verified'
        ORDER BY CASE WHEN ${recheckSql} THEN 0 ELSE 1 END, ${ORDER_KEYS}
        LIMIT ?`
    ).all(verifiedRows.length + growthDeficit) as any[])
      .filter((r: any) => !haveIds.has(r.id))
      .slice(0, growthDeficit);
    if (extraVerified.length > 0) {
      const recheckIds = new Set(
        (db.prepare(
          `SELECT a.id FROM agents a INNER JOIN agent_knowledge k ON k.agent_id = a.id
            WHERE a.id IN (${extraVerified.map(() => "?").join(", ")}) AND ${recheckSql}`
        ).all(...extraVerified.map((r: any) => r.id)) as Array<{ id: string }>).map((x) => x.id)
      );
      for (const r of extraVerified) {
        r.pick_slot = (recheckIds.has(r.id) ? "verified_recheck" : "verified_fill") as VerifierPickSlot;
      }
    }
  }

  return [...growthRows, ...verifiedRows, ...extraVerified].slice(0, limit);
}

// orch-pr-87: sweep-round observability. Returns aggregate counters
// derived from agent_knowledge.sweep_processed_at. v1 keeps
// `current_round = 0` (a TODO — round numbering is a nice-to-have we
// can derive later from a sweep-history table); the useful signal
// today is the processed/remaining split within the current window.
export interface SweepStatus {
  current_round: number;
  round_started_at: string | null;
  agents_processed_this_round: number;
  agents_total: number;
  remaining_this_round: number;
  oldest_processed_at: string | null;
  newest_processed_at: string | null;
}

export function getSweepStatus(db: any): SweepStatus {
  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS n FROM agent_knowledge
        WHERE verification_status NOT IN ('opt_out')`
    )
    .get() as { n: number } | undefined;
  const agentsTotal = totalRow?.n ?? 0;

  const boundsRow = db
    .prepare(
      `SELECT MIN(sweep_processed_at) AS oldest,
              MAX(sweep_processed_at) AS newest
         FROM agent_knowledge
        WHERE verification_status NOT IN ('opt_out')
          AND sweep_processed_at IS NOT NULL`
    )
    .get() as { oldest: string | null; newest: string | null } | undefined;

  const roundStartedAt = boundsRow?.oldest ?? null;
  const newest = boundsRow?.newest ?? null;

  let agentsProcessedThisRound = 0;
  if (roundStartedAt !== null) {
    const procRow = db
      .prepare(
        `SELECT COUNT(*) AS n FROM agent_knowledge
          WHERE verification_status NOT IN ('opt_out')
            AND sweep_processed_at IS NOT NULL
            AND sweep_processed_at > ?`
      )
      .get(roundStartedAt) as { n: number } | undefined;
    agentsProcessedThisRound = procRow?.n ?? 0;
  }

  const remaining = Math.max(0, agentsTotal - agentsProcessedThisRound);

  return {
    // TODO(orch-pr-87): derive round number from sweep-history. v1
    // exposes 0 so dashboards can render without crashing; the useful
    // observability today is the processed/remaining split below.
    current_round: 0,
    round_started_at: roundStartedAt,
    agents_processed_this_round: agentsProcessedThisRound,
    agents_total: agentsTotal,
    remaining_this_round: remaining,
    oldest_processed_at: roundStartedAt,
    newest_processed_at: newest,
  };
}

// Apply verifier outcome to agent_knowledge. Pure DB write — caller
// owns the transaction.
export function applyVerifierOutcome(
  db: any,
  agentId: string,
  outcome: {
    new_verification_status: string;
    new_enrichment_status: string;
    http_status: number | null;
    runStartedAt: string;
    eligibleAt: string | null;
    cross_source_reason?: Record<string, unknown>;
    // PR-21 / WO-19: optional probe outcome (when omitted, columns
    // are left untouched so the existing test-suite is not broken).
    url_last_probed?: string | null;
    url_last_status?: number | null;
    // dev-request 2026-08-23-rfb-andrelinje-verifisering-lav-terskel
    // (guardrail b): when set, permanently stamps this agent as having
    // been verified via the SECOND (lower-bar) line rather than the first
    // — see the dedicated best-effort write block below. Omitted (or
    // false) on every call from the flag-off / first-line-only path, so
    // those columns are simply never touched then.
    verified_second_line?: boolean;
    second_line_sources?: string[];
    // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
    // profiler (punkt 3): the second-line judge had an infrastructure failure
    // (or was unavailable) for this row — an outage is not a no-progress
    // attempt, so the pending_verify no-progress counter / parking block
    // below is skipped entirely (neither incremented nor reset).
    skip_no_progress_tracking?: boolean;
  }
): void {
  if (outcome.url_last_probed !== undefined || outcome.url_last_status !== undefined) {
    db.prepare(
      `UPDATE agent_knowledge SET
         verification_status         = ?,
         enrichment_status           = ?,
         last_verified_at            = ?,
         last_http_check_at          = ?,
         last_http_status            = ?,
         outreach_eligible_at        = COALESCE(?, outreach_eligible_at),
         verification_review_reason  = ?,
         url_last_probed             = COALESCE(?, url_last_probed),
         url_last_status             = COALESCE(?, url_last_status)
       WHERE agent_id = ?`
    ).run(
      outcome.new_verification_status,
      outcome.new_enrichment_status,
      outcome.runStartedAt,
      outcome.runStartedAt,
      outcome.http_status,
      outcome.eligibleAt,
      JSON.stringify(outcome.cross_source_reason ?? {}),
      outcome.url_last_probed ?? null,
      outcome.url_last_status ?? null,
      agentId
    );
  } else {
    db.prepare(
      `UPDATE agent_knowledge SET
         verification_status         = ?,
         enrichment_status           = ?,
         last_verified_at            = ?,
         last_http_check_at          = ?,
         last_http_status            = ?,
         outreach_eligible_at        = COALESCE(?, outreach_eligible_at),
         verification_review_reason  = ?
       WHERE agent_id = ?`
    ).run(
      outcome.new_verification_status,
      outcome.new_enrichment_status,
      outcome.runStartedAt,
      outcome.runStartedAt,
      outcome.http_status,
      outcome.eligibleAt,
      JSON.stringify(outcome.cross_source_reason ?? {}),
      agentId
    );
  }

  // orch-pr-87 (iter 2): sweep-round tracking. Runs unconditionally
  // for BOTH branches above — iter 1 placed this after the fallthrough
  // UPDATE only, which made it dead code in production (the prod
  // caller `runVerifierBatch` always populates url_last_probed/_status,
  // so the first branch always fires and used to `return` early).
  // Best-effort — the column was added by an idempotent ALTER (see
  // src/database/init.ts); in test harnesses that build a minimal
  // agent_knowledge schema without running init(), the column may be
  // missing. Wrap in try/catch so those tests continue to pass.
  try {
    db.prepare(
      `UPDATE agent_knowledge SET sweep_processed_at = ? WHERE agent_id = ?`
    ).run(outcome.runStartedAt, agentId);
  } catch {
    // sweep_processed_at column not present in this DB — skip.
  }

  // dev-request 2026-11-11-verifier-ny-verifisering-og-delta-ledd (slice B):
  // append-only "verified by this run" event, for BOTH UPDATE branches
  // above. The UPDATE overwrites last_verified_at / verification_status on
  // every re-process, so a later run (hourly, review-queue or bulk sweep)
  // erases the evidence an earlier run's agents_verified claim is probed
  // against. This event row keeps it: claim-counts?kind=agents_verified
  // (delta) counts these by run_started_at. Best-effort — the table may be
  // absent in minimal test-harness schemas; it must never break verification.
  if (outcome.new_verification_status === "verified") {
    try {
      db.prepare(
        `INSERT INTO verifier_verified_events (agent_id, run_started_at) VALUES (?, ?)`
      ).run(agentId, outcome.runStartedAt);
    } catch {
      // verifier_verified_events table not present in this DB — skip.
    }
  }

  // dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction
  // (item 6 follow-up): pending_verify no-progress parking. Runs
  // unconditionally, for every outcome (not just pending_verify->pending_verify)
  // — real progress (any OTHER new_verification_status) must fully reset the
  // counters, mirroring recordHomepageFetchFailure's reset-on-success branch
  // in marketplace.ts. Best-effort — same as the sweep_processed_at block
  // above, the columns may be absent in minimal test-harness schemas that
  // build agent_knowledge without running full init().
  if (!outcome.skip_no_progress_tracking) {
    try {
      if (outcome.new_verification_status === "pending_verify") {
        db.prepare(
          `UPDATE agent_knowledge SET pending_verify_no_progress_count = pending_verify_no_progress_count + 1 WHERE agent_id = ?`
        ).run(agentId);
        // Stamp when not yet parked — or RE-STAMP when the 30-day backoff has
        // already expired and the re-probe still made no progress. Without
        // the re-stamp, the stale timestamp keeps satisfying the exclusion
        // clause's `<= now-30d` forever, so a still-unresolvable agent would
        // revert to being selected every sweep after its first backoff cycle
        // (the exact PR #248 review blocker in the homepage-parking
        // precedent — must not repeat it here).
        //
        // The eligibility check itself is done entirely in SQL (no JS
        // Date.parse/Date.now() round-trip): a JS-side re-read-then-compare
        // of the SQL-native "YYYY-MM-DD HH:MM:SS" (no timezone marker)
        // string is interpreted as LOCAL time by Date.parse per ECMA-262,
        // while the write side (datetime('now')) and pickPendingVerifyBatch's
        // read side (datetime('now','-30 days')) are both UTC-native — under
        // a UTC-behind timezone that JS-side comparison could judge a
        // SQL-already-expired row as "not yet expired" and silently skip the
        // re-stamp. Keeping the whole comparison SQL-native (matching
        // stampParking() in admin-domain-coherence.ts) avoids the mismatch.
        // Observability only (dev-request 2026-10-27-parkering-released-reparked-
        // tellere): log a 'reparked' event BEFORE the re-stamp, using the exact
        // same SQL-native predicate as the UPDATE below but restricted to rows
        // that were ALREADY parked (first-time park, parked_since NULL, is not
        // a repark). Own try/catch so a missing events table can never block
        // the re-stamp itself.
        try {
          db.prepare(
            `INSERT INTO pending_verify_parking_events (agent_id, kind)
             SELECT agent_id, 'reparked' FROM agent_knowledge
              WHERE agent_id = ?
                AND pending_verify_no_progress_count >= 3
                AND pending_verify_parked_since IS NOT NULL
                AND pending_verify_parked_since <= datetime('now','-30 days')`
          ).run(agentId);
        } catch {
          // events table absent (minimal test schema) — skip.
        }
        db.prepare(
          `UPDATE agent_knowledge
              SET pending_verify_parked_since = datetime('now')
            WHERE agent_id = ?
              AND pending_verify_no_progress_count >= 3
              AND (pending_verify_parked_since IS NULL OR pending_verify_parked_since <= datetime('now','-30 days'))`
        ).run(agentId);
      } else {
        // Observability only: 'released' event, only when the row was actually
        // parked before (never-parked rows must not count). Own try/catch.
        try {
          db.prepare(
            `INSERT INTO pending_verify_parking_events (agent_id, kind)
             SELECT agent_id, 'released' FROM agent_knowledge
              WHERE agent_id = ? AND pending_verify_parked_since IS NOT NULL`
          ).run(agentId);
        } catch {
          // events table absent (minimal test schema) — skip.
        }
        db.prepare(
          `UPDATE agent_knowledge SET pending_verify_no_progress_count = 0, pending_verify_parked_since = NULL WHERE agent_id = ?`
        ).run(agentId);
      }
    } catch {
      // pending_verify parking columns not present in this DB — skip.
    }
  }

  // dev-request 2026-08-23-rfb-andrelinje-verifisering-lav-terskel
  // (guardrail b): permanent second-line provenance stamp. Only ever SETS
  // the columns (never resets them back to 0/NULL) — the marker's whole
  // purpose is to stay "permanently distinguishable from first-line
  // verified agents" even if a later run also clears first-line on its own
  // merits, so Daniel's manual-sampling process (guardrail c) can always
  // find every agent that was EVER promoted via the lower-bar line.
  // Best-effort / try-catch, same convention as the two blocks above — the
  // columns are added by an idempotent ALTER (src/database/init.ts) and
  // may be absent in minimal test-harness schemas.
  if (outcome.verified_second_line) {
    try {
      db.prepare(
        `UPDATE agent_knowledge SET
           verified_second_line       = 1,
           verified_second_line_at    = ?,
           verified_second_line_sources = ?
         WHERE agent_id = ?`
      ).run(
        outcome.runStartedAt,
        JSON.stringify(outcome.second_line_sources ?? []),
        agentId
      );
    } catch {
      // verified_second_line columns not present in this DB — skip.
    }
  }
}

// ─── PR-21 / WO-19 (2026-05-10): standalone url_last_probe writer ──
// Used by the boot-time backfill path. Updates ONLY url_last_probed +
// url_last_status, and (if the probe failed) demotes a 'rich' enrichment
// to 'partial' so the agent is dropped from the outreach pool until the
// next successful probe. Idempotent for re-runs.
export function applyUrlProbeResult(
  db: any,
  agentId: string,
  probe: { status: number; ok: boolean; probedAt: string }
): { demoted: boolean } {
  // Read current enrichment_status so we know whether to demote.
  const row = db
    .prepare(`SELECT enrichment_status FROM agent_knowledge WHERE agent_id = ?`)
    .get(agentId) as { enrichment_status: string } | undefined;
  if (!row) return { demoted: false };

  let newEnrichment = row.enrichment_status;
  let demoted = false;
  if (!probe.ok && row.enrichment_status === "rich") {
    newEnrichment = "partial";
    demoted = true;
  }

  db.prepare(
    `UPDATE agent_knowledge SET
       url_last_probed   = ?,
       url_last_status   = ?,
       enrichment_status = ?
     WHERE agent_id = ?`
  ).run(probe.probedAt, probe.status, newEnrichment, agentId);
  return { demoted };
}

// Decide verification_status from gate result + flags + cross-source verdict.
//
// PR-19 / 2026-05-10: gate-split. The cross-source step now returns one of three
// verdicts per field; the agent-level verdict (computed via aggregateVerdict)
// flows through this function:
//   - cross_source_verdict='pool_eligible'    → "verified"  (≥2 agreeing sources)
//   - cross_source_verdict='review_required'  → "review_required"  (1 source, or
//     conflicting Tier-A/B sources — needs a human to triage)
//   - cross_source_verdict='data_insufficient'→ "data_insufficient"  (0 sources;
//     the back-catalogue case → needs more enrichment, NOT human review)
//
// Older callers still pass the boolean cross_source_passes; we accept either
// for backwards compat.
//
// dev-request 2026-08-23-terminal-unconfirmable: Brreg showing the business
// as deleted/bankrupt (brreg_konkurs) or inactive (brreg_inactive) is a
// PERMANENT, structural disqualifier — the second-line gate further down
// this file computes `nace_brreg_ok = gate_reasons.no_wrong_fit &&
// gate_reasons.brreg_active`, so a brreg_active:false agent can never pass
// the second line either (deterministicOk is always false there). It is
// therefore safe to terminal-mark such an agent immediately rather than
// leaving it to loop in review_required forever. Gated behind
// RFB_TERMINAL_UNCONFIRMABLE_ENABLED, read at call time (same "no restart
// needed" idiom as RFB_SECOND_LINE_VERIFICATION_ENABLED /
// PENDING_VERIFY_PARKING_DISABLED elsewhere in this file) — when the flag
// is not exactly "true", this branch never fires and behaviour is byte-
// identical to before. The nace_blacklist-only case (no brreg flag) is
// COMPLETELY UNCHANGED by this — still review_required, flag on or off.
//
// Pure function.
export function deriveVerificationStatus(
  passes: boolean,
  flags: string[],
  cross_source_verdict?: CrossSourceVerdict | boolean
):
  | "verified"
  | "review_required"
  | "pending_verify"
  | "data_insufficient"
  | "paraply_epost_mangler"
  | "terminal_unconfirmable" {
  if (!passes) {
    // Basic gate failed — reviewable if NACE/Brreg issues, otherwise retry
    const brregDead = flags.includes("brreg_konkurs") || flags.includes("brreg_inactive");
    if (brregDead && process.env.RFB_TERMINAL_UNCONFIRMABLE_ENABLED === "true") {
      // Brreg-dead wins regardless of whether a nace_blacklist flag is ALSO
      // present — permanent disqualifier either way.
      return "terminal_unconfirmable";
    }
    if (flags.some((f) => f.startsWith("nace_blacklist") || f === "brreg_konkurs" || f === "brreg_inactive")) {
      return "review_required";
    }
    return "pending_verify";
  }
  // Basic gate passed — now check cross-source verdict
  // Accept legacy boolean (true/undefined → pool_eligible, false → review_required)
  let verdict: CrossSourceVerdict;
  if (cross_source_verdict === undefined || cross_source_verdict === true) {
    verdict = "pool_eligible";
  } else if (cross_source_verdict === false) {
    verdict = "review_required";
  } else {
    verdict = cross_source_verdict;
  }
  if (verdict === "data_insufficient") return "data_insufficient";
  if (verdict === "review_required") return "review_required";
  return "verified";
}

// ═══════════════════════════════════════════════════════════════════════
// ─── RFB second verification line (dev-request 2026-08-23-rfb-andrelinje-
//     verifisering-lav-terskel, Fase-1 items 1+2) ─────────────────────────
//
// A second, LOWER-BAR verification line, attempted ONLY when the first
// line (computeKvalitetsGate above) did NOT pass — i.e. only for producers
// who would otherwise land in pending_verify/review_required/
// data_insufficient. It exists so a producer with no live website — but a
// plausible own-domain-or-free-mail email plus at least one corroborating
// identity source — can still be verified and contacted. First-line logic,
// thresholds and behaviour are UNTOUCHED by any of this: everything below
// is a strictly ADDITIVE overlay, gated end-to-end behind the
// RFB_SECOND_LINE_VERIFICATION_ENABLED env flag (read at call time in
// runVerifierBatch — see the flag-off byte-identical contract there).
//
// Guardrail (f) — NACE-blacklist / Brreg-deleted-or-bankrupt disqualifies
// on BOTH lines, no exceptions: this is enforced by REUSING
// computeKvalitetsGate's own `gate.reasons.no_wrong_fit` /
// `gate.reasons.brreg_active` (computed once per agent either way) — never
// re-implemented here. See computeSecondLineVerification below.

/**
 * Curated umbrella/trade-association email-routing domains for RFB
 * producers (dev-request item 2, "paraply-routing"). Deliberately a
 * CURATED subset — not every KNOWN_DIRECTORY_HOSTS entry (cross-source-
 * validator.ts) is a membership/trade organisation in this sense (e.g.
 * facebook.com/tripadvisor.com are generic listing platforms, never a
 * producer's own parent org) — chosen from the RFB-relevant subset of that
 * same curated list (market-network / trade-body hosts already referenced
 * there), mirroring the sibling opplevagent-side precedent for this exact
 * policy (src/services/experience-store.ts's UMBRELLA_EMAIL_DOMAINS /
 * isUmbrellaContactEmail, "e-post til DEM, aldri til paraplyen").
 *
 * KNOWN LIMITATION (documented per the dev-request's own instruction): this
 * static list is a narrow, explicit fallback for producers with no
 * `agent_affiliations` row yet. The PRIMARY signal is schema-based — see
 * isParaplyRoutedEmail's `affiliatedUmbrellaDomains` parameter, populated
 * in runVerifierBatch from an active agent_affiliations link to an
 * umbrella agent's own domain (a genuine per-agent "this email belongs to
 * an umbrella" signal already in the schema, not invented here). This
 * static list is defence-in-depth for the (likely common, today) case
 * where no affiliation row exists yet. A future slice could grow this list
 * from confirmed incidents the way experience-store.ts's sibling list
 * documents each entry's evidence — left minimal here per the spec's
 * explicit "narrowest possible check" instruction.
 */
// The list itself lives in the leaf module services/rfb-paraply-email-domains
// (no imports) so database/init.ts's outreach_ready_pool VIEW can read the
// same list without an import cycle (dev-request 2026-11-29-rfb-uten-egen-
// nettside-trinn-1-bondens-marked-og-hanen, slice 4). Re-exported here under
// the same name for every existing importer.
export const RFB_PARAPLY_EMAIL_DOMAINS: ReadonlySet<string> = RFB_PARAPLY_EMAIL_DOMAINS_LEAF;

/**
 * True when `email`'s registrable domain is a known umbrella/trade-
 * association inbox — either the curated static fallback
 * (RFB_PARAPLY_EMAIL_DOMAINS) or one of `affiliatedUmbrellaDomains` (the
 * schema-based signal: domains of umbrella agents this producer has an
 * ACTIVE agent_affiliations link to, resolved by the caller). A blank/
 * malformed email is never "paraply" (it simply is not an address — that
 * is the junk-email backstop's job, not this one's).
 */
/**
 * dev-request 2026-11-17-andrelinje-verifiserte-nedgraderes-etter-berikelse
 * (S1): the stored agent_knowledge.verified_second_line stamp as it was
 * BEFORE this evaluation (runVerifierBatch only writes it after this read).
 * Read here, not via the pick queries, so every pick function and pickFn
 * feeding runVerifierBatch is covered. Same defensive convention as the
 * write path in applyVerifierOutcome: column absent (minimal schema) or any
 * read error -> false.
 */
export function readStoredVerifiedSecondLine(db: any, agentId: string): boolean {
  try {
    const row = db
      .prepare(`SELECT verified_second_line FROM agent_knowledge WHERE agent_id = ?`)
      .get(agentId) as { verified_second_line: number | null } | undefined;
    return Number(row?.verified_second_line ?? 0) === 1;
  } catch {
    return false;
  }
}

export function isParaplyRoutedEmail(
  email: string | null | undefined,
  affiliatedUmbrellaDomains: readonly string[] = []
): boolean {
  const dom = emailDomain(email ?? null);
  if (!dom) return false;
  const matchesSet = (set: Iterable<string>) =>
    Array.from(set).some((u) => dom === u || dom.endsWith(`.${u}`));
  if (matchesSet(RFB_PARAPLY_EMAIL_DOMAINS)) return true;
  return matchesSet(affiliatedUmbrellaDomains.filter((d): d is string => !!d));
}

/**
 * getAffiliatedUmbrellaDomains — the SCHEMA-BASED half of item 2's paraply
 * signal: registrable domains of every umbrella agent this producer has an
 * ACTIVE agent_affiliations link to (Phase 5.11's producer↔umbrella model —
 * see database/init.ts's "Umbrella agents schema" migration). Resolved via
 * the umbrella agent's OWN `agents.url` — its own homepage/contact domain —
 * the same host-extraction helpers (hostFromUrlLike/registrableDomain)
 * domain-coherence already uses elsewhere in this file. Only ever called
 * when the second line is enabled (see the flag-off byte-identical
 * contract on runVerifierBatch); a throwing/missing table is swallowed so a
 * DB without Phase 5.11's schema degrades to "no affiliation-based
 * domains" rather than failing the whole verifier run.
 */
/**
 * dev-request 2026-11-29-rfb-adresseregel-vid-adressen-stopper-ikke-profilen:
 * true when the row's stored verdict says the wide address rule's judge call
 * approved it (verification_review_reason.address_uncertain.judge.approved).
 * Read only when the wide rule's judge had no verdict for a verified row.
 */
export function readStoredWideRuleJudgeApproved(db: any, agentId: string): boolean {
  try {
    const row = db
      .prepare(`SELECT verification_review_reason FROM agent_knowledge WHERE agent_id = ?`)
      .get(agentId) as { verification_review_reason: string | null } | undefined;
    const parsed = row?.verification_review_reason ? JSON.parse(row.verification_review_reason) : null;
    return parsed?.address_uncertain?.judge?.approved === true;
  } catch {
    return false;
  }
}

export function getAffiliatedUmbrellaDomains(db: any, producerId: string): string[] {
  try {
    const rows = db
      .prepare(
        `SELECT au.url AS umbrella_url
           FROM agent_affiliations aff
           JOIN agents au ON au.id = aff.umbrella_id
          WHERE aff.producer_id = ?
            AND aff.status = 'active'`
      )
      .all(producerId) as Array<{ umbrella_url: string | null }>;
    const domains = new Set<string>();
    for (const r of rows) {
      if (!r.umbrella_url) continue;
      const host = hostFromUrlLike(r.umbrella_url);
      const root = host ? registrableDomain(host) : null;
      if (root) domains.add(root);
    }
    return Array.from(domains);
  } catch {
    return [];
  }
}

/**
 * computeSecondLineIdentitySources — requirement 3: at least one ACCEPTED
 * identity source must fire for the second line to even be attempted.
 * Deterministic, pure. Sources recognised:
 *   - own_website        : gate.reasons.website_ok was true (a live site
 *                          exists — just not enough on its own to clear
 *                          first line, e.g. thin content or a cross-source
 *                          miss).
 *   - facebook_official_page : any field_provenance record carries
 *                          source_type === "facebook_official_page" (the
 *                          same Tier-B source_type TIER_B/init.ts's PR23
 *                          backfill already write — see database/init.ts
 *                          ~L2333-2432).
 *   - hanen_no / bondensmarked_no / 1881_no / siderklynga_no : any
 *                          field_provenance record's source_url resolves
 *                          (via the SAME hostFromUrlLike/registrableDomain
 *                          helpers domain-coherence already uses) to
 *                          hanen.no / bondensmarked.no / matarena.no /
 *                          osteloypa.no / 1881.no /
 *                          siderklynga.no — independent of whatever
 *                          source_type string was used to write it.
 *   - brreg_name_match    : brreg.navn (Brreg's registered name) scores
 *                          ≥0.80 against the producer's platform name via
 *                          brreg-client.ts's existing scoreNameMatch
 *                          (first-token match, reused not re-implemented).
 *
 * The "≥2 signals (name+place OR name+org-nr)" strength requirement for
 * whichever source fires is a JUDGMENT call, not a regex — deliberately
 * left to judgeSecondLineProfile's explicit identity-reasoning rubric
 * (see that module's prompt) rather than hand-rolled here, for the same
 * reason contact-candidate-judge.ts leaves "is this really evidence for
 * THIS entity" to the LLM: a deterministic version would just be
 * regex-testing for a city-name substring, which is exactly the
 * generic/wrong-entity trap the whole-profile judge exists to catch.
 */
// dev-request 2026-08-29-gs-second-line-kildeklasse-bredde (Del B): the
// gardssalg-set-contact-email/-phone admin routes store their caller-supplied
// `source` string VERBATIM into field_provenance.*.source_url — that field's
// own contract is documented free-text, "not necessarily a URL" (e.g. a
// session writes "session-kildebredde-2026-08-29 · https://www.1881.no/xyz").
// hostFromUrlLike() (cross-source-validator.ts) expects a value that already
// IS a bare host/URL and does not hunt for one embedded in a longer string,
// so such records never matched below. Deliberately a LOCAL helper here
// rather than widening hostFromUrlLike's own parsing contract — that helper
// has ~15 other call sites (domain-coherence, umbrella matching, ...) that
// already pass it clean URLs, so changing what it accepts is a much bigger
// regression surface than this slice needs (mirrors the existing narrow-fix-
// over-shared-helper pattern already used elsewhere in this codebase).
// Fallback is exactly today's behavior: no embedded URL found -> return the
// input unchanged, so hostFromUrlLike either parses it as-is (already-clean
// URL/host strings) or fails to resolve a host the same way it does today.
function extractUrlFromFreeText(raw: string): string {
  const match = raw.match(/https?:\/\/\S+/i);
  return match ? match[0] : raw;
}

export function computeSecondLineIdentitySources(input: {
  website_ok: boolean;
  field_provenance: Record<string, ProvenanceRecord[] | ProvenanceRecord | unknown>;
  brreg: BrregLookupResult | null;
  producer_name: string | null;
}): string[] {
  const sources = new Set<string>();
  if (input.website_ok) sources.add("own_website");

  let coerced: Record<string, ProvenanceRecord[]> = {};
  try {
    coerced = coerceProvenanceToArrayShape(input.field_provenance as Record<string, unknown>);
  } catch {
    coerced = {};
  }
  for (const field of Object.keys(coerced)) {
    for (const rec of coerced[field] ?? []) {
      const r = rec as Partial<ProvenanceRecord> | null | undefined;
      if (!r || typeof r !== "object") continue;
      if (r.source_type === "facebook_official_page") sources.add("facebook_official_page");
      if (typeof r.source_url === "string" && r.source_url) {
        const host = hostFromUrlLike(extractUrlFromFreeText(r.source_url));
        const root = host ? registrableDomain(host) : null;
        if (root === "hanen.no") sources.add("hanen_no");
        if (root === "bondensmarked.no") sources.add("bondensmarked_no");
        // Smak fra Vest and Osteløypa (Daniel 2026-12-25, rfb-listing-source.ts).
        if (root === "matarena.no") sources.add("matarena_no");
        if (root === "osteloypa.no") sources.add("osteloypa_no");
        // dev-request 2026-08-28-gardssalg-kildebredde-wiring (Grep 2 gap found
        // 2026-08-29, post-lokal#740): the spec's own AC2 names "1881-oppføring
        // m/org.nr" and bransjelister as accepted identity sources, but only
        // hanen.no/bondensmarked.no were ever wired here. Additive — same
        // registrable-domain-match pattern as the two lines above.
        if (root === "1881.no") sources.add("1881_no");
        if (root === "siderklynga.no") sources.add("siderklynga_no");
      }
    }
  }

  if (input.brreg?.navn && input.producer_name) {
    const score = scoreNameMatch(input.producer_name, input.brreg.navn, null, null);
    if (score >= 0.8) sources.add("brreg_name_match");
  }

  return Array.from(sources);
}

export interface SecondLineGateResult {
  passes: boolean;
  reasons: {
    nace_brreg_ok: boolean;
    email_present: boolean;
    email_not_junk: boolean;
    email_not_paraply: boolean;
    has_accepted_source: boolean;
    judge_approved: boolean;
  };
  sources: string[];
  judge_reason?: string;
  // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
  // profiler: the judge was called but returned no model verdict
  // (verdict.infraFailure) — `passes` is false, but not because of the profile.
  judge_infra_failure?: boolean;
  // ...or the judge was NOT called because this run already saw
  // SECOND_LINE_JUDGE_MAX_CONSECUTIVE_INFRA_FAILURES infra failures in a row
  // (input.judgeUnavailable). Only set when the deterministic checks held.
  judge_unavailable?: boolean;
  // dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1 (slice 3): the
  // caller required evidence (input.requireEvidence) and there was none, so
  // the judge was NOT called. Only set when the deterministic checks held.
  evidence_missing?: boolean;
}

// ─── dev-request 2026-10-23-rfb-flere-forstehenvendelser-dommer-bevis-og-
//     kontaktuttrekk (skive 1, "port A"): own-website evidence for the judge ─
//
// The second-line judge used to be called with NO source content, so it often
// rejected with "has not been given access to the website content". The
// judge module already renders an optional evidence block (+ criterion 5);
// this builds that evidence for an RFB agent from its OWN homepage — the same
// URL computeKvalitetsGate's website_ok was based on (agent_knowledge.website,
// probed by headProbe). Gated by RFB_SECOND_LINE_EVIDENCE_ENABLED (default
// OFF) in runVerifierBatch; the read-only preview route uses it regardless.

export interface SecondLineEvidenceItem {
  source_url: string;
  content_excerpt: string;
}

/** Same timeout as headProbe's default (the website_ok probe). */
export const SECOND_LINE_EVIDENCE_FETCH_TIMEOUT_MS = 8000;

/** Only the literal "1" or "true" enables; anything else (incl. unset) is OFF.
 *  Read at call time, like RFB_SECOND_LINE_VERIFICATION_ENABLED. */
export function isRfbSecondLineEvidenceEnabled(): boolean {
  const v = process.env.RFB_SECOND_LINE_EVIDENCE_ENABLED;
  return v === "1" || v === "true";
}

/**
 * buildSecondLineEvidence — at most ONE evidence item: the visible text of
 * the producer's homepage, capped by the judge module's own sanitizer.
 * Returns [] (⇒ today's no-evidence judge call) when:
 *   - `sources` does not include "own_website" (website_ok was false),
 *   - there is no homepage URL,
 *   - the fetch fails / the body is unusable,
 *   - the page's FINAL URL (after redirects) is on a different hostname
 *     (leading www. stripped, via hostnameFromUrl) than the homepage that
 *     website_ok approved — content from another site is never sent,
 *   - the homepage host is (a subdomain of) an affiliated umbrella domain,
 *   - the visible text is empty.
 * Never throws. `deps.fetchImpl` is the test seam (mirrors opts.headProbe /
 * opts.brregLookup); production uses the global fetch via fetchPage.
 */
export async function buildSecondLineEvidence(
  input: {
    sources: readonly string[];
    website: string | null | undefined;
    // The agent's affiliated umbrella registrable domains
    // (getAffiliatedUmbrellaDomains). A homepage on — or under — one of them
    // is the umbrella's site, not the producer's own: nothing is fetched.
    affiliated_umbrella_domains?: readonly string[];
  },
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<SecondLineEvidenceItem[]> {
  try {
    if (!input.sources.includes("own_website")) return [];
    const website = (input.website ?? "").trim();
    if (!website) return [];
    const homepage = withDefaultScheme(website);
    const homeHost = hostnameFromUrl(homepage);
    if (!homeHost) return [];
    for (const d of input.affiliated_umbrella_domains ?? []) {
      const ud = (d || "").trim().toLowerCase().replace(/^www\./, "");
      if (ud && (homeHost === ud || homeHost.endsWith("." + ud))) return [];
    }
    const page = await fetchPage(homepage, {
      userAgent: "Lokal-SecondLineEvidence/1.0",
      timeoutMs: SECOND_LINE_EVIDENCE_FETCH_TIMEOUT_MS,
      fetchImpl: deps.fetchImpl,
    });
    if (!page.ok) return [];
    const finalUrl = page.finalUrl || homepage;
    if (hostnameFromUrl(finalUrl) !== homeHost) return [];
    return sanitizedEvidenceItems([{ source_url: finalUrl, content_excerpt: visibleTextOf(page.html) }]);
  } catch {
    return [];
  }
}

/**
 * computeSecondLineVerification — the composed second-line gate. ALL of
 * the following must hold for `passes: true`:
 *   (f) gate_reasons.no_wrong_fit && gate_reasons.brreg_active — REUSED
 *       verbatim from computeKvalitetsGate's own output, never
 *       re-implemented (requirement f, binding).
 *   1. an email is present, is not junk (classifyContactCandidateDefect,
 *      reused from contact-candidate-judge.ts) and is not paraply-routed
 *      (item 2 — a paraply email can NEVER pass the second line either).
 *   3. computeSecondLineIdentitySources(...) returns ≥1 accepted source.
 *   2. judgeSecondLineProfile approves (whole-profile identity reasoning;
 *      fail-closed — see that module's own contract). The judge is ONLY
 *      ever called once the three deterministic checks above already
 *      hold, mirroring gateContactCandidates' "cheap backstop first, LLM
 *      only if it could still matter" cost-control ordering.
 *
 * `judgeFn` is injectable purely for test isolation (mirrors
 * runVerifierBatch's own opts.headProbe/opts.brregLookup injection
 * pattern) — defaults to the real judgeSecondLineProfile.
 */
export async function computeSecondLineVerification(input: {
  producer_name: string | null;
  city: string | null;
  about: string | null;
  products: unknown[];
  email: string | null;
  field_provenance: Record<string, ProvenanceRecord[] | ProvenanceRecord | unknown>;
  brreg: BrregLookupResult | null;
  gate_reasons: { website_ok: boolean; no_wrong_fit: boolean; brreg_active: boolean };
  affiliated_umbrella_domains?: readonly string[];
  // dev-request 2026-10-23-rfb-flere-forstehenvendelser-dommer-bevis-og-
  // kontaktuttrekk (skive 1): OPTIONAL caller-fetched source content for the
  // judge's "criterion 5". Either pass it ready-made (`evidence`) or lazily
  // (`evidenceFn`, called with the computed sources ONLY once the
  // deterministic checks already hold — so no fetch is spent on a profile
  // the judge would never see). Both absent/empty ⇒ the judge is called
  // exactly as before (no `evidence` key at all ⇒ byte-identical prompt).
  evidence?: readonly SecondLineEvidenceItem[];
  evidenceFn?: (sources: readonly string[]) => Promise<readonly SecondLineEvidenceItem[]>;
  judgeFn?: (params: {
    businessName: string;
    city: string | null;
    about: string | null;
    products: unknown[];
    email: string;
    acceptedSources: readonly string[];
    brregName?: string | null;
    evidence?: readonly SecondLineEvidenceItem[];
    fenceEvidence?: boolean;
  }) => Promise<SecondLineProfileJudgeVerdict>;
  // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
  // profiler (punkt 4): the caller's run has given up on the judge. When the
  // deterministic checks hold, neither evidence nor the judge is fetched and
  // the result carries judge_unavailable: true (passes stays false).
  judgeUnavailable?: boolean;
  // dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-og-
  // hanen (slice 3): for a profile whose only source is its listing page, the
  // listing's content IS the evidence. true ⇒ when no evidence item could be
  // built (fetch failed, soft 404, empty page) the judge is not called and
  // the result carries evidence_missing: true (passes stays false).
  // Omitted/false ⇒ exactly as before.
  requireEvidence?: boolean;
}): Promise<SecondLineGateResult> {
  const nace_brreg_ok = input.gate_reasons.no_wrong_fit && input.gate_reasons.brreg_active;

  const email = (input.email ?? "").trim() || null;
  const email_present = !!email;
  const email_not_junk = email_present && !classifyContactCandidateDefect("email", email!).defective;
  const email_not_paraply = email_present && !isParaplyRoutedEmail(email, input.affiliated_umbrella_domains ?? []);

  const sources = computeSecondLineIdentitySources({
    website_ok: input.gate_reasons.website_ok,
    field_provenance: input.field_provenance,
    brreg: input.brreg,
    producer_name: input.producer_name,
  });
  const has_accepted_source = sources.length > 0;

  const deterministicOk = nace_brreg_ok && email_present && email_not_junk && email_not_paraply && has_accepted_source;

  let judge_approved = false;
  let judge_reason: string | undefined;
  let judge_infra_failure = false;
  let evidence_missing = false;
  const judge_unavailable = deterministicOk && !!input.judgeUnavailable;
  let gatheredEvidence: readonly SecondLineEvidenceItem[] = input.evidence ?? [];
  if (deterministicOk && !judge_unavailable) {
    if (gatheredEvidence.length === 0 && input.evidenceFn) {
      gatheredEvidence = await input.evidenceFn(sources).catch(() => []);
    }
    if (input.requireEvidence && sanitizedEvidenceItems(gatheredEvidence).length === 0) {
      evidence_missing = true;
      judge_reason = "evidence_missing: no source content could be read — judge not called";
    }
  }
  if (deterministicOk && !judge_unavailable && !evidence_missing) {
    const judgeFn = input.judgeFn ?? judgeSecondLineProfile;
    const evidence = gatheredEvidence;
    const verdict = await judgeFn({
      businessName: input.producer_name || "Ukjent produsent",
      city: input.city,
      about: input.about,
      products: input.products,
      email: email!,
      acceptedSources: sources,
      brregName: input.brreg?.navn ?? null,
      // Only present when there is real evidence — keeps the no-evidence
      // call (and therefore the prompt) exactly as it was.
      // Evidence here is raw homepage text ⇒ always the fenced renderer.
      ...(evidence.length > 0 ? { evidence, fenceEvidence: true } : {}),
    });
    judge_approved = verdict.approved;
    judge_reason = verdict.reason;
    judge_infra_failure = !verdict.approved && verdict.infraFailure === true;
  }

  return {
    passes: deterministicOk && judge_approved,
    reasons: { nace_brreg_ok, email_present, email_not_junk, email_not_paraply, has_accepted_source, judge_approved },
    sources,
    judge_reason,
    ...(judge_infra_failure ? { judge_infra_failure: true } : {}),
    ...(judge_unavailable ? { judge_unavailable: true } : {}),
    ...(evidence_missing ? { evidence_missing: true } : {}),
  };
}

// ═══════════════════════════════════════════════════════════════════════
// ─── dev-request 2026-08-25-terminal-sweep-false-positives ──────────────
//
// Fixes a measured false-positive in the RFB second verification line's
// terminal-unconfirmable branch below: the ORIGINAL version terminal-marked
// an agent the moment the second line found ZERO identity sources — i.e. on
// the ABSENCE of data alone, never any fresh positive evidence (`brreg` in
// this whole file always comes from opts.brregLookup, which no production
// caller wires up — see the second-line branch's own comment below). A
// 10-row random production sample of already-terminal_unconfirmable rows
// found 7/10 were demonstrably live, active businesses whose anchor fields
// simply hadn't been enriched yet — exactly the thin-profile cohort
// admin-rfb-brreg-selfsufficiency.ts's self-supply engine exists to enrich,
// killed before it ever got the chance to run.
//
// The two helpers below replace that single "no sources -> terminal" test
// with a requirement for POSITIVE evidence, gathered FRESH at sweep time,
// via one of two independent routes — see the terminal branch in
// runVerifierBatch for how they're combined and the invariant they jointly
// enforce ("no confident evidence either way -> stays pending_verify,
// never terminal").
// ═══════════════════════════════════════════════════════════════════════

// A tiny, unambiguous set of Norwegian public-space words. Only ever
// consulted as the LAST token of a TWO-token name (see
// looksLikeNonProducerEntity below) — narrow on purpose: a longer name
// ending in one of these (e.g. "Nordbys Gårdsutsalg på Torget") very
// plausibly IS a producer, so it's deliberately left alone.
//
// NOTE: "plass"/"plassen" deliberately excluded (2026-08-25 review fix).
// Unlike "torg(et)", "plass" is an extremely common, centuries-old suffix
// for a smallholding/croft (a husmannsplass — e.g. "Kalvatveit Plass",
// "Myra Plass", "Nordre Plass"), not a public square. A real, currently-
// operating farm with exactly that two-token name and a thin profile would
// otherwise wrongly match this pattern and go straight to
// terminal_unconfirmable with zero Brreg evidence check — precisely the
// false-positive this dev-request exists to prevent.
const NON_PRODUCER_PLACE_SUFFIX_WORDS: ReadonlySet<string> = new Set([
  "torg", "torget",
]);

// Curated, individually-evidenced denylist of specific names that read as a
// producer name but are structurally not a company at all. Deliberately
// tiny and append-only-with-evidence — mirrors the same curated-list
// precedent as RFB_PARAPLY_EMAIL_DOMAINS above (a short, explicit list
// beats a broad guess for exactly the false-positive-averse reason this
// dev-request exists). Matched against the FULL normalised name, never a
// substring, so it can never fire on an unrelated real producer whose name
// happens to contain one of these words.
const NON_PRODUCER_CURATED_NAMES: ReadonlySet<string> = new Set([
  // "Ringerikserter" — a Beskyttet betegnelse (Norwegian protected
  // geographical/product designation) for a pea variety historically grown
  // around Ringerike by MANY unrelated producers; it names the product/
  // designation, not any single company. Measured in the dev-request's own
  // 10-row production sample (2026-08-25).
  "ringerikserter",
]);

/**
 * looksLikeNonProducerEntity(name) — a TIGHT, explicit pattern/heuristic
 * check (per the dev-request's own instruction: prefer this over a new LLM
 * judge for this narrow slice) identifying producer names that are
 * structurally never going to be a company at all — a REKO-ring
 * distribution point, a public square, or a specific curated protected
 * designation — as distinct from a real producer whose Brreg record simply
 * isn't found by this run's fresh lookup. Deliberately conservative: false
 * positives HERE are exactly the bug this dev-request exists to fix, so
 * every rule below only fires on strong, named-pattern evidence and is
 * documented with why it can't reasonably catch a real producer. Pure —
 * exported for tests.
 *
 *   1. REKO-ring distribution point: the name's FIRST token (after
 *      diacritic/case normalisation) is exactly "reko". REKO-ring pickup
 *      points are conventionally named "REKO <sted>" (e.g. "REKO Grorud")
 *      — this codebase already treats the bare word "reko" as a non-
 *      personal/business token for the same reason (see
 *      admin-rfb-brreg-selfsufficiency.ts's RFB_BSS_PERSONAL_NAME_BLOCK_WORDS
 *      and RFB_PARAPLY_EMAIL_DOMAINS's reko.no/rekoring.no/rekonorge.no
 *      above) — a real producer's own name essentially never OPENS with
 *      that exact token.
 *   2. Public square/place: the name is EXACTLY two tokens and the second
 *      is one of NON_PRODUCER_PLACE_SUFFIX_WORDS (e.g. "Adamstuen Torg").
 *      Restricted to exactly two tokens so a longer, clearly-a-business
 *      name that happens to end in "torget" is never caught. Deliberately
 *      excludes "plass"/"plassen" — see that list's own comment.
 *   3. NON_PRODUCER_CURATED_NAMES — see that list's own comment.
 */
export function looksLikeNonProducerEntity(name: string | null | undefined): {
  match: boolean;
  pattern: "reko_distribution_point" | "public_place_name" | "curated_designation" | null;
} {
  const trimmed = (name || "").trim();
  if (!trimmed) return { match: false, pattern: null };

  const normalized = normaliseName(trimmed);
  if (NON_PRODUCER_CURATED_NAMES.has(normalized)) {
    return { match: true, pattern: "curated_designation" };
  }

  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { match: false, pattern: null };

  if (tokens[0] === "reko") return { match: true, pattern: "reko_distribution_point" };

  if (tokens.length === 2 && NON_PRODUCER_PLACE_SUFFIX_WORDS.has(tokens[1])) {
    return { match: true, pattern: "public_place_name" };
  }

  return { match: false, pattern: null };
}

/**
 * checkFreshBrregDeathEvidence — attempts a FRESH Brreg name-search at
 * sweep time (never relying on `brreg`/opts.brregLookup elsewhere in this
 * file, which is always null in production — see the dev-request comment
 * above) using the SAME search-attempt waterfall SHAPE
 * admin-rfb-brreg-selfsufficiency.ts's resolveOrgNrForTarget already uses
 * for org-nr backfill: base name (parseNameLocationSuffix's core_name, same
 * strip-the-"— Sted"-suffix step that function applies), then a
 * domain-token attempt (pickDomainSourceForTarget + domainTokenCandidateName
 * off the agent's own website/url, when it has one), then a personal-name-
 * ENK attempt (looksLikePersonalName) — each via findOrgnumberByName,
 * stopping at the FIRST attempt that returns ANY hit (findOrgnumberByName
 * itself already enforces a >=0.9 confidence floor — 1.0 exact or 0.95
 * first-token+postal — before returning non-null, so "any hit" already
 * means "confident match").
 *
 * Unlike resolveOrgNrForTarget, a hit here does NOT stop at "found a
 * candidate" — this function's whole point is asking "is this business
 * dead", so the hit's org-nr is immediately re-verified DIRECTLY via
 * verifyOrgNumber (a separate, non-fuzzy GET /enheter/{orgNr} lookup) and
 * only a dissolved/bankrupt result counts as evidence. A hit that turns out
 * to be alive is itself a meaningful, terminal-BLOCKING answer (this is the
 * "Aalan Gård turned out to have an active Brreg entity" case from the
 * dev-request's own sample) — never treated as "try the next attempt".
 *
 * No postal-code filter is applied to the fresh search: runVerifierBatch's
 * agent rows carry a free-text city, not a postal code, and
 * findOrgnumberByName's own scoreNameMatch only USES a postal code when one
 * is supplied — omitting it can only ever raise the confidence bar (an
 * exact-normalised-name match is required, since the 0.95 first-token+
 * postal tier becomes unreachable), never lower it into a false positive.
 * Documented per the spec's own "you do not need a separate hard filter
 * unless clearly required for precision" guidance.
 *
 * Returns "brreg_konkurs" (Brreg's `konkurs` flag) / "brreg_inactive"
 * (Brreg's `slettedato` flag) ONLY when a confident hit's direct
 * verifyOrgNumber() result is dissolved/bankrupt. Returns null for every
 * other outcome — no hit found by ANY attempt, a hit found but the entity
 * is still active/exists, or a network/parse failure (findOrgnumberByName /
 * verifyOrgNumber both already fail closed to their own safe defaults, and
 * are additionally wrapped here) — because absence of evidence is never
 * grounds for a terminal mark; that is the core invariant this dev-request
 * exists to enforce.
 */
export async function checkFreshBrregDeathEvidence(
  input: { producer_name: string | null; website: string | null; url: string | null },
  fetchImpl: typeof fetch,
): Promise<"brreg_konkurs" | "brreg_inactive" | null> {
  const rawName = (input.producer_name || "").trim();
  if (!rawName) return null;

  const { core_name } = parseNameLocationSuffix(rawName);
  const baseName = core_name || rawName;

  const searchNames: string[] = [baseName];

  const domainSource = pickDomainSourceForTarget({ website: input.website, url: input.url });
  const domainToken = domainSource ? domainTokenCandidateName(domainSource) : null;
  if (domainToken) searchNames.push(domainToken);

  if (looksLikePersonalName(baseName)) searchNames.push(`${baseName} ENK`);

  let hit: BrregHit | null = null;
  for (const searchName of searchNames) {
    hit = await findOrgnumberByName(searchName, null, fetchImpl).catch(() => null);
    if (hit) break;
  }
  if (!hit) return null;

  const verified = await verifyOrgNumber(hit.orgnumber, fetchImpl).catch(() => null);
  if (!verified || !verified.exists || verified.active) return null;

  if (verified.flag === "bankrupt") return "brreg_konkurs";
  if (verified.flag === "dissolved") return "brreg_inactive";
  return null;
}

/**
 * resolveBrregLookup — the real BrregFn implementation for runVerifierBatch's
 * opts.brregLookup (dev-request 2026-09-01-rfb-verifier-brreglookup-aldri-koblet:
 * no production caller ever wired this in, so `brreg` was always null and
 * brreg_name_match could never fire — see that dev-request for the full
 * incident). Mirrors checkFreshBrregDeathEvidence's own search-then-verify
 * shape: a name search via findOrgnumberByName (no postal code — this file's
 * callers only ever have a free-text city, same rationale as
 * checkFreshBrregDeathEvidence documents for itself above), then a direct
 * verifyOrgNumber on the hit's org-nr. Never throws (wrapped in try/catch);
 * any error, missing hit, or exists:false result falls back to null — i.e.
 * at least as safe as the old hardcoded null this replaces.
 *
 * Ambiguity guard (CHANGES-REQUESTED finding 1, PR #758): findOrgnumberByName's
 * own doc comment (brreg-client.ts, BrregHit.exact_ties) requires a caller
 * writing identity keys to treat `exact_ties > 1` as ambiguous and refuse to
 * auto-write — e.g. "SOLBAKKEN GARD" (ENK) vs "SOLBAKKEN GARD AS" both score
 * 1.0 exact-match, and blindly trusting `hit` in that case can resolve to the
 * WRONG entity (a dissolved ENK when the live AS was meant, or vice versa).
 * Since this result feeds computeKvalitetsGate's brreg_konkurs/brreg_inactive
 * permanent disqualifier, an ambiguous hit is treated as no confident match
 * at all — verifyOrgNumber is never called on it.
 */
export async function resolveBrregLookup(
  name: string,
  _city: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<BrregLookupResult | null> {
  try {
    const hit = await findOrgnumberByName(name, null, fetchImpl).catch(() => null);
    if (!hit) return null;
    if (hit.exact_ties && hit.exact_ties > 1) return null;
    const verified = await verifyOrgNumber(hit.orgnumber, fetchImpl).catch(() => null);
    if (!verified || !verified.exists) return null;
    return {
      is_active: verified.active,
      is_konkurs: verified.flag === "bankrupt",
      naering: verified.nace[0] ?? null,
      navn: verified.name,
    };
  } catch {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// ─── Field-verification spot-check: subpage follow (dev-request
//     2026-09-22-telefon-css-js-identifikator-falske-positiver, point 2) ──
//
// GET /admin/agents/recently-enriched (marketplace.ts) samples recently-
// enriched agents for the platform-verifier's weekly field spot-check; the
// spot-check itself only ever re-fetched field_provenance.source_url (the
// ROOT page) and flagged a "mismatch" the moment a field's value wasn't
// found there — even when the field's true content lives one level deep, on
// a same-domain subpage. Live false-positive: Vollan Gård's `about` text is
// verbatim present on vollangaard.no/om-oss but is never mentioned on the
// root page, so the root-only check wrongly flagged it as a mismatch.
//
// computeFieldSpotCheck() fixes the FETCH/MEASUREMENT method only — it does
// NOT touch how a field is JUDGED against page text (that's
// checkAboutCandidateSubstantiatedBySource, reused as-is, unchanged; see its
// own file for that contract). It fetches the root page first exactly as
// before; only when the field isn't substantiated there does it follow up
// to `maxSubpages` (default FIELD_SPOT_CHECK_MAX_SUBPAGES = 5; was 3 before
// the W40 false-positive fix) same-domain links discovered on the root page
// itself whose path looks like an about/contact page (/om, /om-oss,
// /om-garden, /kontakt, /kontakt-oss-2, /about-1, /contact-1, …) or a
// terms/privacy page (/salgsvilkar, /salsvilkar, /kjopsvilkar, /personvern…;
// see fieldSpotCheckSubpageCandidates' `extended` mode) — link-driven, not
// blind-guessed, same discipline
// buildPageEvidence() already established elsewhere in this codebase (blind
// fixed-path guessing measured a 100% miss rate on real producer sites; see
// fetch-page.ts's discoverContentLinks header comment). The FIRST subpage
// (in discovery order) the field is actually found on wins; provenance is
// stamped to THAT page's URL, never the root, so a later re-check keeps
// looking in the right place. Two refinements: a field check may report a
// WEAK match (address street + number on a page with no postal code at all)
// that does not end the walk and loses to a CONFLICT seen on any fetched
// page, or to a page that gives only a different postal code
// (FieldSpotCheckVerdict.postcodeContradiction); and the whole call has a wall-clock budget
// (FIELD_SPOT_CHECK_BUDGET_MS) after which no further subpage is fetched.
// ═══════════════════════════════════════════════════════════════════════

/** How many same-domain subpages the field spot-check follows after the
 *  root page (W40 false-positive fix: raised from 3 — with the extended
 *  matching below a site's about/contact pages AND its terms/privacy pages
 *  can all be candidates, e.g. borgundchili.no: /om-oss, /personvern,
 *  /salsvilkar, where only the last one carries the address). */
export const FIELD_SPOT_CHECK_MAX_SUBPAGES = 5;

// Legacy (default) shape: exactly om | om-oss | kontakt | about | contact
// as a whole path SEGMENT (never a substring, so "/om-garden" or
// "/produkter" do not match).
const SUBPAGE_SEGMENT_RE = /(?:^|\/)(?:om|om-oss|kontakt|about|contact)(?:\/|$|[?#])/i;

// Extended shapes (opts.extended — the read-only field spot-check only; see
// fieldSpotCheckSubpageCandidates). Matched against ONE decoded path segment
// at a time. Tier 1 = about/contact pages: "om" exactly or followed by a
// separator ("om-oss", "om-garden", "om_oss", "om.html") or "omoss…" —
// deliberately NOT a bare "om" prefix, which would also take "/omvisning",
// "/omtale", "/omsetning"; "kontakt…", "contact…", "about…" as plain
// prefixes ("kontakt-oss-2", "kontaktinfo", "contact-1", "about-1",
// "aboutus"). Tier 2 = terms/privacy pages, which Norwegian web shops are
// legally required to carry the seller's name, address, org.nr and phone on
// (salgs-/sals-/kjøpsvilkår, personvern…).
const EXTENDED_PRIMARY_SEGMENT_RE = /^(?:om(?:[-_.].*)?|omoss.*|kontakt.*|contact.*|about.*)$/i;
const EXTENDED_LEGAL_SEGMENT_RE = /^(?:salgsvilk[aå]r|salsvilk[aå]r|kj[oø]psvilk[aå]r|personvern).*$/i;

// Extended-mode noise filters (review fix: prefix matching on every path
// segment also took links like /wp-content/uploads/contact.pdf and
// /produkt/kontaktgrill, which used up the subpage budget):
//  - a segment with a file extension is a page only for these extensions
//    ("om.html", "kontakt.php"); "contact.pdf", "kontakt.jpg" are files;
//  - nothing under a WordPress system directory is a page to check;
//  - segments AFTER a product/category/blog listing segment name that
//    listing's items (a product called "Kontaktgrill", a post called
//    "Om sommaren …"), never the site's own about/contact/terms page.
const PAGE_FILE_EXTENSION_RE = /\.(?:html?|php|aspx?|jsp)$/i;
const ANY_FILE_EXTENSION_RE = /\.[a-z0-9]{1,5}$/i;
const WORDPRESS_SYSTEM_SEGMENT_RE = /^wp-(?:content|includes|json|admin)$/i;
const LISTING_PARENT_SEGMENT_RE =
  /^(?:produkt|produkter|product|products|product-page|product-category|product-tag|produktkategori|kategori|category|collections|tag|blog|blogg|blogs|nyheter|news|post|artikler|artikkel|oppskrift|oppskrifter|(?:19|20)\d{2})$/i;

/** Tier of an (already same-host) pathname under the extended matching:
 *  1 = about/contact, 2 = terms/privacy, 0 = not a candidate. Segments are
 *  tested left to right up to the first listing segment (see the filters
 *  above); a file segment is skipped, a WordPress system path is never a
 *  candidate. PURE. */
function extendedSubpageTier(pathname: string): 0 | 1 | 2 {
  let tier: 0 | 1 | 2 = 0;
  for (const rawSegment of pathname.split("/")) {
    if (!rawSegment) continue;
    let segment = rawSegment;
    try {
      segment = decodeURIComponent(rawSegment); // "kj%C3%B8psvilk%C3%A5r" -> "kjøpsvilkår"
    } catch {
      // malformed escape: test the raw segment as-is
    }
    if (WORDPRESS_SYSTEM_SEGMENT_RE.test(segment)) return 0;
    if (LISTING_PARENT_SEGMENT_RE.test(segment)) break;
    if (ANY_FILE_EXTENSION_RE.test(segment) && !PAGE_FILE_EXTENSION_RE.test(segment)) continue;
    if (EXTENDED_PRIMARY_SEGMENT_RE.test(segment)) return 1;
    if (EXTENDED_LEGAL_SEGMENT_RE.test(segment)) tier = 2;
  }
  return tier;
}

/** Same-domain links on the root page that look like the page a field's
 *  value is likely to live on, in the order they should be fetched. PURE, no
 *  network. Exported for tests.
 *
 *  Default (legacy) matching: one of the five exact segments om, om-oss,
 *  kontakt, about, contact — in document order. This default is what
 *  admin-phone-context-gate-retro-scan.ts (a route with a write/apply mode)
 *  relies on, and is deliberately left unchanged.
 *
 *  `opts.extended` (used by computeFieldSpotCheck, the READ-ONLY weekly
 *  spot-check — W40 false-positive fix, where 3 of the false mismatches had
 *  the value on /kontakt-oss-2/, /contact-1 and /salsvilkar): accepts the
 *  prefixed about/contact shapes and the terms/privacy pages described at
 *  EXTENDED_PRIMARY_SEGMENT_RE / EXTENDED_LEGAL_SEGMENT_RE. About/contact
 *  links come first, terms/privacy links after them (document order within
 *  each tier), so a footer full of legal links can never crowd the real
 *  contact page out of the `maxSubpages` budget. Files (".pdf", ".jpg"),
 *  WordPress system paths and items under a product/category/blog listing
 *  segment are not candidates (extendedSubpageTier).
 *
 *  Both modes: same host as the root only (never another domain — the
 *  SSRF/scope guard; fetchPage applies its own SSRF guard on top), http(s)
 *  only, pure in-page anchors and links back to the root page itself are
 *  skipped, duplicates collapsed. */
export function fieldSpotCheckSubpageCandidates(
  rootHtml: string,
  rootUrl: string,
  maxSubpages = FIELD_SPOT_CHECK_MAX_SUBPAGES,
  opts: { extended?: boolean } = {},
): string[] {
  return fieldSpotCheckSubpageCandidatesWithTier(rootHtml, rootUrl, maxSubpages, opts).map((c) => c.url);
}

/** A subpage candidate plus its tier: 1 = about/contact page, 2 =
 *  terms/privacy page (extended mode only; the legacy mode is all tier 1). */
export interface FieldSpotCheckSubpageCandidate {
  url: string;
  tier: 1 | 2;
}

/** fieldSpotCheckSubpageCandidates with each URL's tier kept, so
 *  computeFieldSpotCheck can say when a match came from a terms/privacy page
 *  (such pages can also list third parties' contact details: Forbrukerrådet,
 *  Datatilsynet, the shop platform or payment provider). Same discovery
 *  rules, same order, same cap. PURE. Exported for tests. */
export function fieldSpotCheckSubpageCandidatesWithTier(
  rootHtml: string,
  rootUrl: string,
  maxSubpages = FIELD_SPOT_CHECK_MAX_SUBPAGES,
  opts: { extended?: boolean } = {},
): FieldSpotCheckSubpageCandidate[] {
  let base: URL;
  try {
    base = new URL(withDefaultScheme(rootUrl));
  } catch {
    return [];
  }
  const primary: FieldSpotCheckSubpageCandidate[] = [];
  const legal: FieldSpotCheckSubpageCandidate[] = [];
  const seen = new Set<string>();
  for (const m of rootHtml.matchAll(/<a\b[^>]*href=["']([^"']+)["']/gi)) {
    if (primary.length >= maxSubpages) break; // tier 1 alone already fills the budget
    const raw = m[1]!;
    if (raw.startsWith("#")) continue; // pure in-page anchor, no new page
    let abs: URL;
    try {
      abs = new URL(raw, base);
    } catch {
      continue;
    }
    if (abs.protocol !== "http:" && abs.protocol !== "https:") continue;
    if (abs.host !== base.host) continue; // same-domain only
    abs.hash = "";
    if (abs.pathname === base.pathname && abs.search === base.search) continue; // same page as root
    const tier = opts.extended ? extendedSubpageTier(abs.pathname) : SUBPAGE_SEGMENT_RE.test(abs.pathname) ? 1 : 0;
    if (tier === 0) continue;
    const key = abs.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    if (tier === 1) primary.push({ url: key, tier: 1 });
    else legal.push({ url: key, tier: 2 });
  }
  return [...primary, ...legal].slice(0, maxSubpages);
}

/** dev-request 2026-09-24-stikkproeve-undersider-og-faktanivaa-about (FUNN
 *  field-spot-check-statisk-html-uten-innhold-gir-mismatch): when the static
 *  HTML of every fetched page carries less visible text than this in total
 *  (JS-rendered / near-empty pages), the spot-check cannot judge the field
 *  either way and returns "unverifiable" instead of "mismatch". */
export const FIELD_SPOT_CHECK_MIN_VISIBLE_CHARS = 1200;

/** Overall wall-clock budget for ONE computeFieldSpotCheck call. With up to
 *  FIELD_SPOT_CHECK_MAX_SUBPAGES subpages after the root, and each fetchPage
 *  call allowed its own 10 s timeout plus one transient retry, a single slow
 *  site could otherwise hold a spot-check request for well over a minute
 *  (admin-phone-context-gate-retro-scan.ts's comments record proxy timeouts
 *  and 0-byte responses from exactly that kind of unbounded sequential
 *  fetching). No subpage fetch starts once the budget is spent, and each
 *  subpage fetch's own timeout is capped to what is left of it. Running out
 *  before a verdict gives "unverifiable", never "mismatch". */
export const FIELD_SPOT_CHECK_BUDGET_MS = 30_000;

/** What a per-field `substantiate` judgment says about ONE fetched page.
 *  The two optional flags let a field check express evidence that only
 *  makes sense across pages (used by the address check in
 *  admin-field-spot-check.ts; the about/phone checks never set them). */
export interface FieldSpotCheckVerdict extends AboutSubstantiationVerdict {
  /** Substantiated, but on weaker evidence (address: street + house number
   *  found on a page that gives no postal code at all). A weak match does
   *  NOT end the walk: the remaining candidate pages are still checked, and
   *  a `conflict` on any fetched page turns the result into a mismatch. */
  weak?: boolean;
  /** NOT substantiated, and the page positively contradicts the stored
   *  value (address: the same street + house number with a different postal
   *  code). Overrides a weak match from any other page. */
  conflict?: boolean;
  /** NOT substantiated (address: street + house number not on this page),
   *  but the page gives postal code(s) — `postcodes` — and never the stored
   *  one. Alone it decides nothing (a page without the street is a plain
   *  "not found"); it only stops a WEAK match on another page from becoming
   *  a match: from the root or an about/contact page it turns that weak
   *  match into a mismatch, from a terms/privacy page only (such pages can
   *  list third parties' addresses) into "unverifiable". A full match is
   *  unaffected. */
  postcodeContradiction?: boolean;
  /** With `postcodeContradiction`: the postal codes the page gives. */
  postcodes?: string[];
}

/** Kind of page a match came from: the root page, an about/contact subpage
 *  (tier 1), a terms/privacy subpage (tier 2), the page recorded as the
 *  field's source in field_provenance ("source", fetched only when it is on
 *  the producer's own site — passed in as `input.extraPages`), or any other
 *  same-site page ("other": admin-field-spot-check.ts's claims/phone search
 *  over further linked pages, A2A dev-request
 *  2026-11-30-stikkproeve-leser-kildesiden-og-pause-paa-ferske-skrivinger). */
export type FieldSpotCheckPageKind = "root" | "about_contact" | "terms_privacy" | "source" | "other";

export interface FieldSpotCheckResult {
  /** "match": substantiated on the root or a followed subpage.
   *  "mismatch": not substantiated anywhere fetched, or positively
   *  contradicted on a fetched page — the only outcome that should ever be
   *  escalated/paused downstream.
   *  "unverifiable": the root page itself could not be fetched at all, the
   *  fetched pages carry too little static text, or the time budget ran out
   *  before a verdict — no confident judgment either way was possible, so
   *  NEVER treated as a mismatch (same fail-closed-toward-no-action posture
   *  as the rest of this file's checks). */
  status: "match" | "mismatch" | "unverifiable";
  /** The URL the field was actually found on (status "match"), or the root
   *  URL (status "mismatch"/"unverifiable") — this is what provenance
   *  should be stamped to, NEVER unconditionally the original root_url. */
  checked_url: string;
  /** Every URL actually fetched, in order (root first) — for logging/audit. */
  urls_tried: string[];
  reason: string;
  /** Status "match" only: which kind of page the match came from. A
   *  "terms_privacy" match is also called out in `reason`, so the weekly
   *  report can tell these matches apart (such pages can list third
   *  parties' contact details too). */
  matched_page_kind?: FieldSpotCheckPageKind;
}

const TERMS_PRIVACY_MATCH_NOTE =
  "matched on a terms/privacy page — such pages can also list third parties' contact details " +
  "(Forbrukerrådet, Datatilsynet, the shop platform or payment provider), so confirm it is the producer's own";

/**
 * Re-verify one field's stored value against its live source page(s):
 * fetch `root_url` first; if the field isn't substantiated there, follow up
 * to `maxSubpages` (default 5) same-domain about/contact and terms/privacy
 * links discovered ON the root page (fieldSpotCheckSubpageCandidates,
 * `extended` mode) and check each in turn, stopping at the first match.
 * `substantiate` defaults to
 * checkAboutCandidateSubstantiatedBySource (about-source-substantiation.ts)
 * — reused UNCHANGED, per this fix's own scope: only WHICH pages get
 * fetched changes, never how a field is judged against page text.
 *
 * Cross-page evidence (FieldSpotCheckVerdict): a `weak` match does not stop
 * the walk, and a `conflict` on any fetched page outranks a weak match, so a
 * page that shows the address with a different postal code is never hidden
 * by another page that shows the street + number without one. A result that
 * would rest only on a weak match also yields to a `postcodeContradiction`
 * (a page WITHOUT the street + number that gives a postal code, never the
 * stored one): mismatch when that page is the root or an about/contact page,
 * "unverifiable" when it is only a terms/privacy page. A full (non-weak)
 * match still ends the walk at once, as before.
 *
 * Time budget: `input.budgetMs` (default FIELD_SPOT_CHECK_BUDGET_MS); see
 * that constant. `deps.now` is a test seam (defaults to Date.now).
 */
export async function computeFieldSpotCheck(
  input: {
    field_value: string | null;
    root_url: string;
    maxSubpages?: number;
    budgetMs?: number;
    /** Pages to check right after the root, before the discovered
     *  subpages (the field's recorded source page). The CALLER guarantees
     *  they are on the producer's own site; a URL equal to the root or to a
     *  discovered subpage is not fetched twice, and a page whose redirect
     *  ends on another host is ignored. fetchPage's SSRF guard applies.
     *  Absent/empty = the walk is exactly as before. */
    extraPages?: ReadonlyArray<{ url: string; kind: FieldSpotCheckPageKind }>;
  },
  deps: {
    fetchImpl?: typeof fetch;
    substantiate?: (
      candidate: string | null | undefined,
      sourceText: string | null | undefined,
    ) => FieldSpotCheckVerdict;
    now?: () => number;
    /** Read-only observer: called once for every page that was fetched
     *  successfully (root first, then subpages in fetch order) with its
     *  raw HTML. Lets a caller re-use the pages this walk already fetched
     *  (the about spot-check's LLM judge in admin-field-spot-check.ts)
     *  without fetching them a second time. Never changes the verdict. */
    onPage?: (page: { url: string; kind: FieldSpotCheckPageKind; html: string }) => void;
  } = {},
): Promise<FieldSpotCheckResult> {
  const substantiate = deps.substantiate ?? checkAboutCandidateSubstantiatedBySource;
  const maxSubpages = input.maxSubpages ?? FIELD_SPOT_CHECK_MAX_SUBPAGES;
  const budgetMs = input.budgetMs ?? FIELD_SPOT_CHECK_BUDGET_MS;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const urlsTried: string[] = [];
  let visibleChars = 0;

  const rootResult = await fetchPage(input.root_url, {
    userAgent: "Lokal-FieldSpotCheck/1.0",
    fetchImpl: deps.fetchImpl,
  });
  urlsTried.push(input.root_url);
  if (!rootResult.ok) {
    return {
      status: "unverifiable",
      checked_url: input.root_url,
      urls_tried: urlsTried,
      reason: `root page fetch failed (${rootResult.reason}) — cannot confidently judge, not treated as a mismatch`,
    };
  }
  const rootCheckedUrl = rootResult.finalUrl || input.root_url;

  const matchResult = (url: string, kind: FieldSpotCheckPageKind, reason: string): FieldSpotCheckResult => ({
    status: "match",
    checked_url: url,
    urls_tried: urlsTried,
    reason: kind === "terms_privacy" ? `${TERMS_PRIVACY_MATCH_NOTE}: ${reason}` : reason,
    matched_page_kind: kind,
  });

  deps.onPage?.({ url: rootCheckedUrl, kind: "root", html: rootResult.html });
  visibleChars += visibleTextOf(rootResult.html).length;
  const rootSourceText = `${rootResult.html}\n${visibleTextOf(rootResult.html)}`;
  const rootVerdict: FieldSpotCheckVerdict = substantiate(input.field_value, rootSourceText);
  if (rootVerdict.substantiated && !rootVerdict.weak) {
    return matchResult(rootCheckedUrl, "root", rootVerdict.reason);
  }

  // The first weak match and the first conflict seen, in fetch order.
  let weak: { url: string; kind: FieldSpotCheckPageKind; reason: string } | null = rootVerdict.substantiated
    ? { url: rootCheckedUrl, kind: "root", reason: rootVerdict.reason }
    : null;
  let conflict: { url: string; reason: string } | null =
    !rootVerdict.substantiated && rootVerdict.conflict ? { url: rootCheckedUrl, reason: rootVerdict.reason } : null;
  // Pages that do not have the value but give a postal code that is never
  // the stored one (FieldSpotCheckVerdict.postcodeContradiction), in fetch
  // order. Only consulted when the result would otherwise rest on a weak match.
  const postcodeContradictions: { url: string; kind: FieldSpotCheckPageKind; reason: string }[] = [];
  if (!rootVerdict.substantiated && !rootVerdict.conflict && rootVerdict.postcodeContradiction) {
    postcodeContradictions.push({ url: rootCheckedUrl, kind: "root", reason: rootVerdict.reason });
  }

  const subpages = fieldSpotCheckSubpageCandidatesWithTier(rootResult.html, rootCheckedUrl, maxSubpages, {
    extended: true,
  });
  // The walk: caller-supplied extra pages (the field's source page) first,
  // then the discovered subpages; nothing fetched twice.
  const pageKey = (u: string): string => {
    try {
      const x = new URL(withDefaultScheme(u));
      x.hash = "";
      return `${x.host.replace(/^www\./i, "").toLowerCase()}${x.pathname.replace(/\/+$/, "") || "/"}${x.search}`;
    } catch {
      return u;
    }
  };
  const walked = new Set<string>([pageKey(input.root_url), pageKey(rootCheckedUrl)]);
  const walk: { url: string; kind: FieldSpotCheckPageKind; extra: boolean }[] = [];
  for (const p of input.extraPages ?? []) {
    const k = pageKey(p.url);
    if (walked.has(k)) continue;
    walked.add(k);
    walk.push({ url: p.url, kind: p.kind, extra: true });
  }
  for (const c of subpages) {
    const k = pageKey(c.url);
    if (walked.has(k)) continue;
    walked.add(k);
    walk.push({ url: c.url, kind: c.tier === 2 ? "terms_privacy" : "about_contact", extra: false });
  }
  const sameHost = (a: string, b: string): boolean => {
    try {
      const ha = new URL(withDefaultScheme(a)).host.replace(/^www\./i, "").toLowerCase();
      const hb = new URL(withDefaultScheme(b)).host.replace(/^www\./i, "").toLowerCase();
      return ha === hb;
    } catch {
      return false;
    }
  };
  let notChecked = 0;
  for (let i = 0; i < walk.length; i++) {
    const { url: subpageUrl, kind, extra } = walk[i]!;
    const remainingMs = budgetMs - (now() - startedAt);
    if (remainingMs <= 0) {
      notChecked = walk.length - i;
      break;
    }
    const subResult = await fetchPage(subpageUrl, {
      userAgent: "Lokal-FieldSpotCheck/1.0",
      fetchImpl: deps.fetchImpl,
      timeoutMs: Math.min(DEFAULT_FETCH_TIMEOUT_MS, remainingMs),
    });
    urlsTried.push(subpageUrl);
    if (!subResult.ok) continue; // one dead subpage link never aborts the others
    // An extra (source) page that redirected off the producer's site is not
    // the producer's page: ignored.
    if (extra && subResult.finalUrl && !sameHost(subResult.finalUrl, subpageUrl)) continue;
    deps.onPage?.({
      url: subResult.finalUrl || subpageUrl,
      kind,
      html: subResult.html,
    });
    visibleChars += visibleTextOf(subResult.html).length;
    const subSourceText = `${subResult.html}\n${visibleTextOf(subResult.html)}`;
    const subVerdict: FieldSpotCheckVerdict = substantiate(input.field_value, subSourceText);
    const pageUrl = subResult.finalUrl || subpageUrl;
    if (subVerdict.substantiated && !subVerdict.weak) {
      // The stored value itself is on this page. If another page contradicted
      // it, the site disagrees with itself — still a match, but say so.
      const note = conflict ? ` (note: ${conflict.url} contradicts it — ${conflict.reason})` : "";
      return matchResult(pageUrl, kind, `${subVerdict.reason}${note}`);
    }
    if (subVerdict.substantiated) {
      weak ??= { url: pageUrl, kind, reason: subVerdict.reason };
    } else if (subVerdict.conflict) {
      conflict ??= { url: pageUrl, reason: subVerdict.reason };
    } else if (subVerdict.postcodeContradiction) {
      postcodeContradictions.push({ url: pageUrl, kind, reason: subVerdict.reason });
    }
  }
  const budgetNote =
    notChecked > 0
      ? `time budget (${budgetMs} ms) spent after ${urlsTried.length} page(s); ${notChecked} subpage(s) not checked`
      : "";

  if (conflict) {
    return {
      status: "mismatch",
      checked_url: rootCheckedUrl,
      urls_tried: urlsTried,
      reason:
        `contradicted on ${conflict.url}: ${conflict.reason}` +
        (weak ? ` — this outranks the weaker match on ${weak.url} (${weak.reason})` : ""),
    };
  }
  if (weak) {
    // The weak match rests on a page that gives no postal code at all. If
    // another fetched page gives postal code(s) and never the stored one,
    // the site does not substantiate the stored value: from the producer's
    // own root/about/contact page that is a mismatch; from terms/privacy
    // pages only (they can carry a third party's address — Forbrukerrådet,
    // Datatilsynet, the shop platform) it is "unverifiable", never a match.
    const ownContradiction = postcodeContradictions.find((c) => c.kind !== "terms_privacy");
    if (ownContradiction) {
      return {
        status: "mismatch",
        checked_url: rootCheckedUrl,
        urls_tried: urlsTried,
        reason:
          `contradicted on ${ownContradiction.url}: ${ownContradiction.reason} — this outranks ` +
          `the weaker match on ${weak.url} (${weak.reason})`,
      };
    }
    const legalContradiction = postcodeContradictions[0];
    if (legalContradiction) {
      return {
        status: "unverifiable",
        checked_url: rootCheckedUrl,
        urls_tried: urlsTried,
        reason:
          `only a weak match on ${weak.url} (${weak.reason}), and the terms/privacy page ` +
          `${legalContradiction.url} gives a different postal code (${legalContradiction.reason}) — ` +
          `such pages can list third parties' addresses, so cannot confidently judge, not treated as a mismatch`,
      };
    }
    return matchResult(
      weak.url,
      weak.kind,
      `${weak.reason}${budgetNote ? ` (${budgetNote} for a conflicting value)` : ""}`,
    );
  }
  if (notChecked > 0) {
    return {
      status: "unverifiable",
      checked_url: rootCheckedUrl,
      urls_tried: urlsTried,
      reason: `${budgetNote} before a verdict — cannot confidently judge, not treated as a mismatch`,
    };
  }

  if (visibleChars < FIELD_SPOT_CHECK_MIN_VISIBLE_CHARS) {
    return {
      status: "unverifiable",
      checked_url: rootCheckedUrl,
      urls_tried: urlsTried,
      reason: `fetched page(s) carry only ${visibleChars} visible chars of static text (< ${FIELD_SPOT_CHECK_MIN_VISIBLE_CHARS}) — too little content to judge, not treated as a mismatch`,
    };
  }

  return {
    status: "mismatch",
    checked_url: rootCheckedUrl,
    urls_tried: urlsTried,
    // The root page's own verdict reason is appended so a human reading the
    // weekly report can see WHY (e.g. "street + house number not found" vs
    // "different postal code"), not just that it failed.
    reason: `not substantiated on the root page or any of ${walk.length} followed subpage(s) — root page: ${rootVerdict.reason}`,
  };
}

// Main loop. Caller (Fly Machine job, test, or manual) provides a
// brregLookup function (or null to skip Brreg).
// ─── dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
//     profiler (punkt 4): per-run judge outage tracking ───────────────────
// After this many second-line judge infra failures IN A ROW within one run,
// the run stops calling the judge; every later row that would need it is
// marked judge_unavailable instead (same status handling as an infra
// failure, no API call).
export const SECOND_LINE_JUDGE_MAX_CONSECUTIVE_INFRA_FAILURES = 3;

export interface SecondLineJudgeRunState {
  /** Infra failures in a row (reset by any model verdict). */
  consecutive_infra_failures: number;
  /** All infra failures this run. */
  infra_failures: number;
  /** Rows that needed the judge after the run gave up on it. */
  judge_unavailable: number;
  /** The first infra failure's reason text this run. */
  first_error: string | null;
  /** True once consecutive_infra_failures reached the max. */
  gave_up: boolean;
}

export function newSecondLineJudgeRunState(): SecondLineJudgeRunState {
  return { consecutive_infra_failures: 0, infra_failures: 0, judge_unavailable: 0, first_error: null, gave_up: false };
}

export async function runVerifierBatch(opts: {
  batchSize?: number;
  brregLookup?: BrregFn | null;
  db?: any;
  headProbe?: ((url: string, timeoutMs?: number) => Promise<number | null>) | null;
  // PR-27: Optional override for the candidate-picker. Defaults to
  // pickBatch. Pass pickReviewQueueBatch to drain the review queue.
  pickFn?: (db: any, limit?: number) => any[];
  // dev-request 2026-08-23-rfb-andrelinje-verifisering-lav-terskel: test
  // seam ONLY — lets tests inject a mock judge without a real
  // ANTHROPIC_API_KEY / network call. Never used in production (production
  // always uses the real judgeSecondLineProfile).
  secondLineJudgeFn?: Parameters<typeof computeSecondLineVerification>[0]["judgeFn"];
  // dev-request 2026-08-25-terminal-sweep-false-positives: test seam ONLY —
  // the injectable-fetch impl threaded into checkFreshBrregDeathEvidence's
  // findOrgnumberByName/verifyOrgNumber calls (mirrors
  // __setRfbBrregSelfSufficiencyFetchForTesting's role for the sibling
  // route this reuses search-attempt logic from). Defaults to the real
  // global `fetch` — production always hits the live Brreg API.
  terminalDeathCheckFetch?: typeof fetch;
  // dev-request 2026-09-17-rfb-review-required-poolblokker-uten-forklaring-
  // og-uten-reevaluering, punkt 2: opt-in (default false/undefined — every
  // EXISTING caller and test is byte-identical unless it explicitly turns
  // this on). When true, this run's candidate set is `pickFn`'s own result
  // PLUS up to 40 stale review_required rows from
  // pickStaleReviewRequiredBatch (verifier_verdict_as_of older than 7 days,
  // oldest first), deduplicated by agent id so a row `pickFn` already
  // selected is never processed twice in the same run. Additive selection
  // only — every merged-in row runs through the identical loop below (same
  // gate, same guards, same applyVerifierOutcome persistence) as every
  // other candidate.
  includeStaleReviewRequired?: boolean;
  // dev-request 2026-09-16-run-verifier-agentids-og-pool-blocker-explain-
  // gate-felt: optional explicit id filter. When set (non-empty), REPLACES
  // the normal batch-selection (`pickFn`, and the `includeStaleReviewRequired`
  // merge) entirely with `pickByIds(db, agentIds)` — i.e. this run processes
  // exactly the given agent ids and nothing else. Every other opt (`force`,
  // `skipTickLock`, `reprocessReviewQueue`, `biasGrowth`, `batchSize`, etc. —
  // all handled by callers, not read here) stays unchanged and composable:
  // this only swaps which candidates enter the SAME loop/gate/persistence
  // below. Default undefined/empty — every existing caller and test is
  // byte-identical unless it explicitly passes this.
  agentIds?: string[];
  // Test seam ONLY: the fetch used by the Phase-2D link-freshness probe
  // (probeAgentUrl below). Production leaves it undefined → global fetch.
  // Without it a test that seeds a real-looking homepage made a live HTTP
  // request (intg-3 / polsemakeri.no turned red when that site went down).
  urlProbeFetch?: FetchLike;
  // dev-request 2026-10-23-rfb-flere-forstehenvendelser-dommer-bevis-og-
  // kontaktuttrekk (skive 1): test seam ONLY — the fetch used by
  // buildSecondLineEvidence when RFB_SECOND_LINE_EVIDENCE_ENABLED is on.
  // Production leaves it undefined → global fetch. Never called flag-off.
  secondLineEvidenceFetch?: typeof fetch;
  // dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1 (slice 3): test seam
  // ONLY — the listing fetch for a profile registered from its Bondens marked
  // / Hanen listing. Production leaves it undefined → getListingFetch().
  listingEvidenceFetch?: ListingFetch;
  // dev-request S5c (2026-11-08): optional absolute deadline (ms, on the
  // `nowMs` clock). Set ONLY by the synchronous POST /admin/run-verifier
  // route; once reached, no NEW agent is started (the one in flight
  // finishes and persists normally) and the rest is reported as
  // `not_processed`. Unset (cron tick, /sweep, scripts) = no deadline.
  deadlineAt?: number;
  // Clock for the deadline check (test seam). Defaults to Date.now.
  nowMs?: () => number;
  // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
  // profiler (punkt 4): the judge outage tracker for this run. A caller that
  // runs the verifier one agent at a time as part of a bigger run (the
  // nightly re-verify step) passes ONE state for all its calls, so "three in
  // a row" counts across them. Omitted = a fresh state for this batch.
  secondLineJudgeRunState?: SecondLineJudgeRunState;
}): Promise<{
  run_id: string;
  started_at: string;
  finished_at: string;
  results: VerifierResult[];
  // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
  // profiler: the judge outage tracker as it stood when the batch ended.
  // Optional only so injected test doubles (verifier-sweep's runBatch) need
  // not return it; the real function always does.
  second_line_judge?: SecondLineJudgeRunState;
  // S5c: true when deadlineAt stopped the loop before every candidate ran.
  truncated?: boolean;
  // S5c: candidates never started because of deadlineAt.
  not_processed?: number;
  // F4 (2026-09-19-prod-event-loop-stall-mcp-unhealthy): longest synchronous
  // stretch (ms, integer) of any single agent between two awaits, and the
  // agent it belonged to. 0 / null when no agent ran.
  syncMaxMs?: number;
  syncMaxAgentId?: string | null;
}> {
  const db = opts.db ?? getDb();
  const limit = opts.batchSize ?? 30;
  const startedAt = new Date().toISOString();
  const runId = `run-${startedAt.replace(/[:.]/g, "").slice(0, 15)}-lokal-agent-verifier-rfb`;

  // dev-request 2026-08-23-rfb-andrelinje-verifisering-lav-terskel: default
  // OFF, read from process.env AT CALL TIME (mirrors the existing
  // DOMAIN_RECONCILIATION_PARKING_DISABLED / PENDING_VERIFY_PARKING_DISABLED
  // idiom in this same file — toggling never needs a restart). When this is
  // NOT exactly "true", the entire second-line + paraply-routing block
  // below is skipped in full for every agent: no extra judge calls, no
  // extra DB reads/writes, no change whatsoever to `newVerification` beyond
  // what first-line + the existing guards already compute — i.e. BYTE-
  // IDENTICAL to pre-this-PR behaviour.
  const secondLineEnabled = process.env.RFB_SECOND_LINE_VERIFICATION_ENABLED === "true";
  // dev-request 2026-10-23-rfb-flere-forstehenvendelser-dommer-bevis-og-
  // kontaktuttrekk (skive 1): default OFF. Off ⇒ no evidence, no extra fetch,
  // judge called exactly as before.
  const secondLineEvidenceEnabled = isRfbSecondLineEvidenceEnabled();

  const hasExplicitAgentIds = !!(opts.agentIds && opts.agentIds.length > 0);
  const pickFn = opts.pickFn ?? pickBatch;
  const candidates = hasExplicitAgentIds ? pickByIds(db, opts.agentIds!) : pickFn(db, limit);

  // Additive stale-review_required merge (see includeStaleReviewRequired's
  // doc comment above) — dedup by id against whatever `pickFn` already
  // returned so no candidate is ever processed twice in the same run.
  // Skipped entirely when `agentIds` is set: an explicit id filter REPLACES
  // selection, so this run must process exactly that set — see `agentIds`'s
  // doc comment above.
  if (opts.includeStaleReviewRequired && !hasExplicitAgentIds) {
    const haveIds = new Set(candidates.map((r: any) => r.id));
    const staleReviewRequired = pickStaleReviewRequiredBatch(db, 40).filter(
      (r: any) => !haveIds.has(r.id)
    );
    candidates.push(...staleReviewRequired);
  }

  const results: VerifierResult[] = [];
  const judgeRun = opts.secondLineJudgeRunState ?? newSecondLineJudgeRunState();
  const nowMs = opts.nowMs ?? Date.now;
  let startedCount = 0;
  let truncated = false;

  // F4: per-agent synchronous-time measurement. A segment runs from the agent's
  // start (or from an `aw` await resuming) until the next `aw` await or the
  // agent's end; the longest segment is reported as syncMaxMs.
  let syncMaxMs = 0;
  let syncMaxAgentId: string | null = null;
  let segStartedAt = 0;
  let segAgentId: string | null = null;
  const segStart = (): void => { segStartedAt = performance.now(); };
  const segEnd = (): void => {
    const ms = performance.now() - segStartedAt;
    if (ms > syncMaxMs) { syncMaxMs = ms; syncMaxAgentId = segAgentId; }
  };
  const aw = async <T>(p: Promise<T> | T): Promise<T> => {
    segEnd();
    try { return await p; } finally { segStart(); }
  };

  for (const agent of candidates) {
    if (opts.deadlineAt !== undefined && nowMs() >= opts.deadlineAt) {
      truncated = true;
      break;
    }
    // F4: hand the thread back between agents so a CPU-heavy agent cannot
    // run back-to-back with the next one (not before the first agent).
    if (startedCount > 0) await new Promise<void>((r) => setImmediate(r));
    startedCount++;
    segAgentId = agent.id;
    segStart();
    const probe = opts.headProbe ?? headProbe;
    const httpStatus = agent.website ? await aw(probe(agent.website)) : null;
    const brreg = opts.brregLookup
      ? await aw(opts.brregLookup(agent.name, agent.location_city || null).catch(() => null))
      : null;

    const products = parseProducts(agent.products);
    const gate = computeKvalitetsGate({
      http_status: httpStatus,
      email: agent.email,
      website: agent.website,
      about: agent.about,
      products,
      brreg,
      field_provenance: agent.field_provenance,
    });

    // ── Cross-source gate (Phase 5.3 / WO-16) ───────────────────────────────
    // Parse field_provenance (may be JSON string from SQLite or already an object)
    let fieldProv: Record<string, ProvenanceRecord[] | ProvenanceRecord | unknown> = {};
    try {
      fieldProv = typeof agent.field_provenance === "string"
        ? JSON.parse(agent.field_provenance)
        : (agent.field_provenance ?? {});
    } catch {
      fieldProv = {};
    }

    const csFields: FieldName[] = ["address", "phone", "business_status"];
    const crossSourceResults: Record<string, CrossSourceResult> = {};

    for (const field of csFields) {
      crossSourceResults[field] = crossSourceAgreement(fieldProv, field, { ownName: agent.name });
    }

    // PR-19: aggregate the per-field verdicts into a single agent-level verdict.
    const agentVerdict = aggregateVerdict(crossSourceResults);

    // ── Wide address rule (dev-request 2026-11-29-rfb-adresseregel-vid-
    //    adressen-stopper-ikke-profilen, spec 1–3, 6) ─────────────────────────
    // Flag RFB_ADDRESS_WIDE_RULE_ENABLED (exactly "1"), default off. Off: not
    // evaluated, no extra DB read, the status below is derived from
    // agentVerdict exactly as before. On, for an rfb row whose first line
    // passed and whose ONLY gating hold is the address (review_required:
    // address_conflict / address_uncorroborated): the status is derived as if
    // the address were pool_eligible, so every later guard (inference-only,
    // website ownership, domain coherence, corroborated e-mail, paraply)
    // still applies unchanged. The stored address verdict is NOT changed; the
    // profile's address is never changed. decision "judge" (addresses in
    // different kommuner by kommunenummer, or a kommune that cannot be
    // resolved) is settled by the second-line judge below.
    let wideAddress: WideAddressRuleDecision | null = null;
    if (
      gate.passes &&
      agentVerdict === "review_required" &&
      crossSourceResults.address?.verdict === "review_required" &&
      isWideAddressRuleEnabled() &&
      aggregateVerdict({ ...crossSourceResults, address: { ...crossSourceResults.address, verdict: "pool_eligible" } }) ===
        "pool_eligible"
    ) {
      const verticalRow = db
        .prepare(`SELECT COALESCE(vertical_id, 'rfb') AS vertical_id FROM agents WHERE id = ?`)
        .get(agent.id) as { vertical_id: string } | undefined;
      if (verticalRow?.vertical_id === "rfb") {
        wideAddress = evaluateWideAddressRule(crossSourceResults.address, fieldProv);
      }
    }

    if (gate.passes && agentVerdict !== "pool_eligible") {
      console.log(
        `[verifier] ${agent.id} (${agent.name ?? "?"}) passed basic gate but cross-source verdict=${agentVerdict}: ` +
        csFields
          .filter((f) => crossSourceResults[f].verdict !== "pool_eligible")
          .map((f) => {
            const r = crossSourceResults[f];
            return `${f}(verdict=${r.verdict},sources=${(r.sources_used ?? []).join(",") || "none"})`;
          })
          .join(", ")
      );
    }

    // ── Guard #2: inference-source deny-list for factual fields (orch-pr-16) ──
    // A factual field (products / address / phone) sourced SOLELY from AI
    // inference (category_inference, seasonal_knowledge, name_analysis,
    // web_search, …) is a fabricated guess, not evidence. Real failure
    // (2026-06-15): Bærsentralen got product "jordbær" from seasonal_knowledge
    // / category_inference; they actually do *multer*. We raise an advisory
    // `inference_only_field:<field>` flag and quarantine the agent from the
    // pool (review_required) so it is re-enriched rather than promoted. This is
    // factual-fields only — it never touches how (free-mail) emails are handled.
    const inferenceOnlyFields = factualFieldsWithOnlyInference(fieldProv);
    for (const f of inferenceOnlyFields) {
      gate.flags.push(`inference_only_field:${f}`);
    }

    // dev-request 2026-10-01-rfb-verifier-epostdomene-paa-tvers-av-tld
    // (Endring 3): persist the "passed only via the cross-TLD homepage branch"
    // marker onto the stored verdict, same pattern as the markers below, so
    // /admin/pool-blocker-explain and reviewers can see why the row got in and
    // AC3 can be counted. Deliberately NOT in gate.reasons/gate.flags: it is
    // informational and must not change passes or fields_verified/failed.
    if (gate.email_own_domain_via) {
      (crossSourceResults as Record<string, unknown>).email_own_domain_via = "cross_tld_homepage";
    }

    // ── Guard #1 (verifier side): website-ownership marker (orch-pr-16) ───────
    // The homepage-provenance crawl stamps field_provenance.website_ownership =
    // { status: "unverified", ... } when the fetched site did not mention the
    // producer (the Grette/grettegaard wrong-entity case). Such an agent must
    // not sit in the pool on the strength of a mis-anchored site. Raise an
    // advisory flag and quarantine (review_required) so the site is re-checked.
    // Omitting the homepage Tier-A source already prevents NEW promotions; this
    // also actively pulls back an agent that was verified before the mismatch
    // was detected. Advisory only — never deletes the producer.
    let websiteOwnershipUnverified = false;
    {
      const wo = (fieldProv as Record<string, unknown>)?.website_ownership;
      if (wo && typeof wo === "object" && (wo as Record<string, unknown>).status === "unverified") {
        websiteOwnershipUnverified = true;
        gate.flags.push("website_ownership_unverified");
        // dev-request 2026-09-17-rfb-review-required-poolblokker-uten-
        // forklaring-og-uten-reevaluering: this used to be advisory-only
        // (gate.flags, never persisted) — /admin/pool-blocker-explain had
        // no stored trace to read, so a row quarantined for this reason
        // alone showed up as an unexplained blocker. Stamp it onto the
        // SAME persisted verdict object the other guards below already use
        // (inference_only_fields, domain_coherence) so it survives into
        // agent_knowledge.verification_review_reason.
        (crossSourceResults as Record<string, unknown>).website_ownership_unverified = true;
      }
    }

    // ── Domain-coherence check (orch-PR-20260512-33 / Eidsmo fix) ──────────
    // Even when per-field cross-source agreement passes, if the homepage
    // URL discovered for the agent disagrees with the website/email stored
    // by enrichment, those signals are pointing at a DIFFERENT legal entity
    // (e.g. two companies sharing an address). Force review_required so a
    // human can pick which signals are correct before outreach fires.
    const coherence: DomainCoherenceResult = domainCoherenceCheck(
      agent.agent_url,
      agent.website,
      agent.email,
      { fieldProvenance: fieldProv, knowledgePhone: agent.phone, knowledgeAddress: agent.address },
    );
    let newVerification = deriveVerificationStatus(gate.passes, gate.flags, wideAddress ? "pool_eligible" : agentVerdict);
    if (newVerification === "terminal_unconfirmable") {
      // dev-request 2026-08-23-terminal-unconfirmable: stamp WHY into the
      // persisted cross_source_reason JSON (mirrors how other flag-based
      // markers like paraply_epost_mangler are added to crossSourceResults
      // at the call site rather than inside the pure deriveVerificationStatus).
      // computeKvalitetsGate only ever sets one of these two flags
      // (is_konkurs checked before is_active — see the brreg block above),
      // so a simple includes() check is unambiguous here.
      (crossSourceResults as Record<string, unknown>).terminal_reason = gate.flags.includes("brreg_konkurs")
        ? "brreg_konkurs"
        : "brreg_inactive";
      console.log(
        `[verifier] ${agent.id} (${agent.name ?? "?"}) terminal_unconfirmable (${(crossSourceResults as Record<string, unknown>).terminal_reason}) — removed from hourly sweep`,
      );
    }
    if (inferenceOnlyFields.length > 0) {
      // Quarantine: a factual field has only inference sources. Never promote
      // to the pool; downgrade `verified`/`pool_eligible` to review_required so
      // it is re-enriched. (Leaves already-worse statuses untouched.)
      if (newVerification === "verified") newVerification = "review_required";
      (crossSourceResults as Record<string, unknown>).inference_only_fields = inferenceOnlyFields;
      console.log(
        `[verifier] ${agent.id} (${agent.name ?? "?"}) inference-only factual field(s): ${inferenceOnlyFields.join(", ")} — quarantined from pool`,
      );
    }
    if (websiteOwnershipUnverified) {
      // Quarantine: the producer's site could not be confirmed as theirs.
      if (newVerification === "verified") newVerification = "review_required";
      console.log(
        `[verifier] ${agent.id} (${agent.name ?? "?"}) website_ownership=unverified — quarantined from pool`,
      );
    }
    if (!coherence.coherent) {
      console.log(
        `[verifier] ${agent.id} (${agent.name ?? "?"}) domain-incoherent: ${coherence.reason}`,
      );
      newVerification = "review_required";
      // Surface the reason on the persisted cross_source_reason JSON so
      // the review-queue UI / admin tooling can see why.
      (crossSourceResults as Record<string, unknown>).domain_coherence = coherence;
    }
    let newEnrichment = computeEnrichmentStatus({
      about: agent.about,
      products,
      address: agent.address,
    });

    // ─── PR-21 / WO-19 (2026-05-10): link-freshness probe (Phase 2D) ────
    // Runs AFTER the description-quality gate (computeEnrichmentStatus)
    // and BEFORE the agent_knowledge write. If the URL is broken (4xx/5xx
    // or network failure) and we computed 'rich', demote to 'partial' so
    // the outreach pool drops the agent until its URL is fixed.
    let probeResult: { status: number; ok: boolean; durationMs: number } | null = null;
    let urlDemoted = false;
    if (agent.website) {
      probeResult = await aw(probeAgentUrl(agent.website, { fetchImpl: opts.urlProbeFetch }));
      if (!probeResult.ok) {
        console.log(
          `[enrichment] URL probe failed for agent ${agent.id}: status=${probeResult.status}`
        );
        if (newEnrichment === "rich") {
          newEnrichment = "partial";
          urlDemoted = true;
        }
      }
    }

    const wasInPool = agent.verification_status === "verified";

    // ── Guard #3 (verifier side): free-mail ownership provenance ──────────────
    // dev-request 2026-07-15-gate-integrity-unverified-agent-bypass, slice 2.
    // computeKvalitetsGate's email_own_domain exemption treats ANY free-mail/
    // ISP address (gmail.com, online.no, …) as automatically "the producer's
    // own email" with zero evidence required — that exemption is intentional
    // and UNCHANGED (small Norwegian producers commonly use a personal
    // mailbox), but it means a wrong-entity free-mail address needs no
    // evidence at all to count as ownership. Real failure (2026-07-15): an
    // outreach email went to the wrong entity because a personal free-mail
    // address (norskott@online.no) had been attached to the wrong producer
    // ("Dalheim Gårdsysteri") during enrichment.
    //
    // Evidence (either is sufficient to clear the flag):
    //   A. field_provenance.email has a "homepage" source_type record whose
    //      value matches this exact email — the homepage-provenance crawl
    //      found the address published on the producer's own site (same
    //      crawl/source_type already used for website_ownership above).
    //   B. agents.is_verified = 1 — the producer went through the manual
    //      claim/verification flow (agent_claims); a human already proved
    //      ownership of this listing, independent of the crawl.
    //
    // Daniel's explicit, binding instruction (after seeing that a naive
    // "re-check agents.is_verified" fix would collapse the verified pool from
    // 487 to single digits): "we cannot reduce the verified/outreach pool, the
    // whole point is to GROW this pool." So — unlike websiteOwnershipUnverified
    // above, which downgrades an already-verified agent on every re-verify pass
    // — this check must NEVER downgrade an agent that is ALREADY `verified`
    // going into this run. It reuses `wasInPool` (just computed above) as the
    // monotonic guard: enforced (quarantine to review_required) only when
    // `!wasInPool`; report-only (counted, zero effect on the outcome) when
    // `wasInPool`.
    const emailDomainForOwnership = emailDomain(agent.email);
    const isFreeMailForOwnership = !!(emailDomainForOwnership && FREE_MAIL_DOMAINS.includes(emailDomainForOwnership));
    // review fix-up (2026-07-18): bind the homepage-evidence rescue to THIS
    // agent's own listing (agent.agent_url's host) — same append-only-
    // provenance staleness risk as slice 3b's domain-coherence rescue. A
    // stale homepage record proving ownership of a free-mail address for a
    // DIFFERENT agent_url must not count as ownership proof for this one.
    const agentUrlHost = agent.agent_url ? hostFromUrlLike(agent.agent_url) : null;
    const agentUrlRoot = agentUrlHost ? registrableDomain(agentUrlHost) : null;
    const emailHomepageEvidence = hasHomepageEvidence(fieldProv.email, agent.email, agentUrlRoot);
    const emailManuallyVerified = agent.is_verified === 1 || agent.is_verified === true;
    const emailOwnershipUnproven = isFreeMailForOwnership && !emailHomepageEvidence && !emailManuallyVerified;
    // ── REPORT-ONLY FOR EVERY AGENT (Daniel, 2026-08-10 — binding) ──────────
    //
    //   «gmail domener og forsåvidt hotmail og andre er ok å bruke. Vi sender
    //    ikke sensitiv data, men du skal ikke lage fiktive eposter.»
    //   (daniel-responses/2026-08-10-frimeil-policy-og-ingen-fiktive-eposter.md)
    //
    // The quarantine effect is retired; the SIGNAL is kept. Rationale, in the
    // words of the decision: a free-mail DOMAIN is a perfectly normal contact
    // address for a small Norwegian producer — many have no domain mailbox at
    // all — and outreach carries no sensitive data, so the domain alone must
    // never cost an agent its place in the pool. Measured 2026-08-10: 18 rows
    // were held out of the pool by this check alone.
    //
    // What this does NOT relax: the incident that motivated the guard
    // (norskott@online.no attached to the WRONG producer, "Dalheim Gårdsysteri")
    // was a wrong-ENTITY failure, not a free-mail failure. The defences against
    // that are untouched — domain coherence, cross-source agreement, the
    // website-ownership check, and `wrong_contact_rate` as a charter hard-block.
    // The anti-fabrication rule ("aldri konstruer en adresse") lives on the
    // WRITE side (enrichment SKILL §2E + the existing junk/placeholder gates),
    // which is where an invented address would have to be born.
    //
    // The flag, the console line and the envelope counter all stay, so a rise
    // in wrong contacts remains observable — this is a policy change about the
    // CONSEQUENCE, not a decision to stop looking.
    const emailOwnershipReportOnly = emailOwnershipUnproven;
    if (emailOwnershipUnproven) {
      (crossSourceResults as Record<string, unknown>).email_ownership_unproven = true;
      console.log(
        `[verifier] ${agent.id} (${agent.name ?? "?"}) free-mail email ownership unproven (no homepage evidence, agents.is_verified=${agent.is_verified ?? 0}) — report-only per Daniel 2026-08-10, outcome unchanged`,
      );
    }

    // ── Steg B (dev-request 2026-07-31-rfb-poolgate-uten-telefon-og-
    // batchkapasitet): new gating requirement replacing phone in
    // GATING_FIELDS (cross-source-validator.ts) — a corroborated contact
    // email + a fresh, live website.
    //
    // The "fresh, live website" half needs NO new code here: computeKvalitetsGate
    // (`gate`, above) already ANDs `website_ok` — THIS run's own live probe of
    // agent.website (httpStatus, 200-399) — into `gate.passes`, and
    // deriveVerificationStatus() only ever returns 'verified' when
    // `gate.passes` is true (see its `if (!passes) return ...` branch above).
    // So by the time `newVerification` can equal 'verified' below, a fresh
    // successful probe of THIS run is already guaranteed — re-gating on it
    // here would be dead code (a condition that can never be false in the
    // branch that matters). `gate.reasons.website_ok` is still surfaced in
    // the reported object below for review-queue transparency.
    //
    // What Steg B actually ADDS is the corroborated-email leg.
    //
    // FIX-UP (independent review, PR #524, 2026-08-07): the original slice
    // (commit 845f84d) read `agents.contact_email` here and checked it
    // against `field_provenance.contact_email_dns_check`. That is the WRONG
    // column for this gate. `outreach_ready_pool` (database/init.ts, `CREATE
    // VIEW outreach_ready_pool`) requires `k.email IS NOT NULL AND k.email
    // != ''` where `k` is `agent_knowledge` — and
    // `src/routes/admin-outreach-candidates.ts`, the actual outreach
    // candidate-export/send pipeline, selects and keys everything off
    // `agent_knowledge.email`/`ak.email` throughout, NEVER
    // `agents.contact_email`. Re-verified both independently while fixing
    // this. `agents.contact_email` and `agent_knowledge.email` are not
    // synced anywhere in this codebase (contact_email is a brand-new
    // column, written/DNS-checked only by admin-rfb-contact-extraction.ts /
    // admin-agents-contact-email-write.ts /
    // admin-agents-contact-email-dns-check.ts, all landed earlier the same
    // day as this slice; agent_knowledge.email is populated separately by
    // registration (admin-agents.ts) and the ongoing search-enrich-sweep
    // crawl (search-enrich-sweep.ts, source_type `web_search:<domain>`), and
    // has no DNS-liveness stamp of its own). So the original gate checked a
    // column outreach never reads, and risked wrongly demoting an
    // already-`verified` agent whose `agents.contact_email` happened to be
    // blank/DNS-dead while its real send-address, `agent_knowledge.email`
    // (`agent.email` here — same column Guard #3 / domain-coherence above
    // already use), was perfectly good. That's not a rare edge case: EVERY
    // agent enriched before A0/A2 shipped has a populated
    // agent_knowledge.email and a still-blank agents.contact_email.
    //
    // Corrected definition of "corroborated" for `agent_knowledge.email`,
    // chosen as the most honest option buildable from existing data with no
    // new schema:
    //   1. BASELINE — non-empty, `isSyntacticallyValidEmail`, and NOT
    //      `isPlatformOwnedEmailDomain` (the same two helpers
    //      admin-agents-contact-email-write.ts already exports and uses for
    //      `agents.contact_email` — reused here for this column instead of
    //      hand-rolling new ones). There is no DNS-liveness stamp for
    //      `agent_knowledge.email` today, so "corroborated" here honestly
    //      means "present and not obviously bogus" — we don't invent
    //      evidence we don't have.
    //   2. OPTIONAL DNS VETO, applied only on top of a baseline pass, never
    //      as a substitute for it — judgment call, documented here: DNS
    //      liveness is a DOMAIN-level fact (MX/A/AAAA resolution), it does
    //      not care which literal mailbox at that domain is being asked
    //      about. So when `agent_knowledge.email`'s domain happens to be the
    //      SAME domain as this agent's `agents.contact_email`, the A0 DNS
    //      stamp (field_provenance.contact_email_dns_check) genuinely IS
    //      evidence about `agent_knowledge.email` too, not only about
    //      contact_email — reusing it there is legitimate (a domain fact,
    //      not a mailbox-specific one), not overreaching. Only withdraw
    //      corroboration when the domains match AND the stamp's own
    //      `domain` field matches that same domain AND `live === false`
    //      (strict boolean check — missing/malformed shapes, or `live` as
    //      the string `"false"`, are ignored: this fails OPEN, exactly
    //      mirroring the original slice's dead-stamp parsing, just retargeted
    //      at the right domain comparison). Any other case (domains differ,
    //      no contact_email, stamp never written, or malformed) leaves the
    //      baseline result untouched.
    //
    // Mirrors the existing guards' pattern above: only downgrades an agent
    // that would otherwise be 'verified'; an already-worse status is left
    // alone. Deliberately NOT given the wasInPool monotonic exception Guard
    // #3 has — that exception was a specific, documented Daniel instruction
    // scoped to the free-mail-ownership check; this requirement applies
    // uniformly to every determination of 'verified'. Unlike the ORIGINAL
    // (buggy) version, this is now safe to apply uniformly: gating on the
    // correct column means an already-verified agent with a good
    // agent_knowledge.email is never wrongly caught by it.
    const knowledgeEmail = (agent.email as string | null | undefined) ?? null;
    const hasKnowledgeEmail = !!(knowledgeEmail && knowledgeEmail.trim());
    const knowledgeEmailSyntacticallyValid = hasKnowledgeEmail && isSyntacticallyValidEmail(knowledgeEmail!);
    const knowledgeEmailPlatformOwned = hasKnowledgeEmail && isPlatformOwnedEmailDomain(knowledgeEmail!);
    let corroboratedEmail = hasKnowledgeEmail && knowledgeEmailSyntacticallyValid && !knowledgeEmailPlatformOwned;

    let dnsDeadDomainVeto = false;
    if (corroboratedEmail) {
      const knowledgeEmailDomain = emailDomain(knowledgeEmail);
      const contactEmailRow = db
        .prepare(`SELECT contact_email FROM agents WHERE id = ?`)
        .get(agent.id) as { contact_email: string | null } | undefined;
      const contactEmailDomain = emailDomain(contactEmailRow?.contact_email ?? null);
      const dnsCheckRaw = (fieldProv as Record<string, unknown>)?.contact_email_dns_check;
      if (
        knowledgeEmailDomain &&
        contactEmailDomain &&
        knowledgeEmailDomain === contactEmailDomain &&
        dnsCheckRaw &&
        typeof dnsCheckRaw === "object"
      ) {
        const dc = dnsCheckRaw as { domain?: unknown; live?: unknown };
        if (typeof dc.domain === "string" && dc.domain === knowledgeEmailDomain && dc.live === false) {
          dnsDeadDomainVeto = true;
          corroboratedEmail = false;
        }
      }
    }

    (crossSourceResults as Record<string, unknown>).email_website_gate = {
      corroborated_email: corroboratedEmail,
      website_ok: gate.reasons.website_ok,
      email_present: hasKnowledgeEmail,
      email_syntactically_valid: knowledgeEmailSyntacticallyValid,
      email_platform_owned_domain: knowledgeEmailPlatformOwned,
      email_dns_dead_domain_veto: dnsDeadDomainVeto,
    };
    if (!corroboratedEmail) {
      if (newVerification === "verified") newVerification = "review_required";
      gate.flags.push("corroborated_email_missing");
      // dev-request 2026-09-17-rfb-review-required-poolblokker-uten-
      // forklaring-og-uten-reevaluering: explicit top-level flag alongside
      // the pre-existing email_website_gate.corroborated_email boolean
      // (already persisted above, unconditionally) — named to match this
      // guard's own flag exactly, so /admin/pool-blocker-explain can read
      // it directly instead of re-deriving it from the nested gate object.
      (crossSourceResults as Record<string, unknown>).corroborated_email_missing = true;
      console.log(
        `[verifier] ${agent.id} (${agent.name ?? "?"}) corroborated_email_missing ` +
        `(agent_knowledge.email present=${hasKnowledgeEmail}, syntactically_valid=${knowledgeEmailSyntacticallyValid}, ` +
        `platform_owned=${knowledgeEmailPlatformOwned}, dns_dead_domain_veto=${dnsDeadDomainVeto}) — quarantined from pool`,
      );
    }

    // ═══════════════════════════════════════════════════════════════════
    // ─── RFB second verification line + paraply-routing guard (dev-request
    //     2026-08-23-rfb-andrelinje-verifisering-lav-terskel, Fase-1 items
    //     1+2) — strictly ADDITIVE overlay on top of everything above.
    // Skipped in FULL — zero judge calls, zero extra DB reads/writes, zero
    // change to `newVerification` beyond what first-line + the existing
    // guards already computed — whenever RFB_SECOND_LINE_VERIFICATION_ENABLED
    // is not exactly "true". This is what makes flag-off behaviour byte-
    // identical to pre-this-PR runVerifierBatch.
    // ═══════════════════════════════════════════════════════════════════
    let verifiedSecondLine = false;
    let secondLineSources: string[] = [];
    // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
    // profiler: set when the second line failed ONLY because the judge had no
    // verdict (infra failure) or was given up on for this run.
    let judgeInfraFailure = false;
    let judgeUnavailable = false;
    // Slice 3 (listing profiles): the listing could not be read right now.
    let listingEvidenceTransient = false;

    // ── Wide address rule: marking + guard against the wrong business
    //    (dev-request 2026-11-29-rfb-adresseregel-vid-adressen-stopper-ikke-
    //    profilen, spec 2 + 4) ─────────────────────────────────────────────
    // Only when the rule applied above (flag on). The address is marked
    // uncertain, with its reason, on the persisted verdict
    // (verification_review_reason.address_uncertain) — additive JSON, no
    // column, the profile's address untouched. decision "judge": when the row
    // would now be 'verified' (every other guard is clear), the EXISTING
    // second-line judge (computeSecondLineVerification — same deterministic
    // checks, same judge, same outage tracking) decides with the addresses as
    // evidence; no → review_required. A judge outage never approves: the row
    // stays review_required, except a row that is verified now and whose
    // stored marker already carries the judge's yes (same rule as
    // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
    // profiler for the second line).
    if (wideAddress) {
      const marker: Record<string, unknown> = {
        rule: "wide",
        reason: wideAddress.reason,
        kommune_check: wideAddress.kommune_check,
        decision: wideAddress.decision,
        values: wideAddress.values.map((v) => ({
          source: v.source,
          postcode: v.postcode,
          kommunenummer: v.kommunenummer,
          kommune: v.kommune,
        })),
      };
      if (wideAddress.decision === "judge" && newVerification === "verified") {
        const wideJudge = await aw(computeSecondLineVerification({
          producer_name: agent.name ?? null,
          city: agent.location_city ?? null,
          about: agent.about,
          products,
          email: agent.email,
          field_provenance: fieldProv,
          brreg,
          gate_reasons: {
            website_ok: gate.reasons.website_ok,
            no_wrong_fit: gate.reasons.no_wrong_fit,
            brreg_active: gate.reasons.brreg_active,
          },
          affiliated_umbrella_domains: getAffiliatedUmbrellaDomains(db, agent.id),
          evidence: wideRuleJudgeEvidence(wideAddress.values),
          judgeFn: opts.secondLineJudgeFn,
          judgeUnavailable: judgeRun.gave_up,
        }));
        judgeInfraFailure = wideJudge.judge_infra_failure === true;
        judgeUnavailable = wideJudge.judge_unavailable === true;
        if (judgeInfraFailure) {
          judgeRun.infra_failures += 1;
          judgeRun.consecutive_infra_failures += 1;
          if (judgeRun.first_error === null) judgeRun.first_error = wideJudge.judge_reason ?? "(ingen feiltekst)";
          if (!judgeRun.gave_up && judgeRun.consecutive_infra_failures >= SECOND_LINE_JUDGE_MAX_CONSECUTIVE_INFRA_FAILURES) {
            judgeRun.gave_up = true;
          }
        } else if (judgeUnavailable) {
          judgeRun.judge_unavailable += 1;
        } else {
          const wr = wideJudge.reasons;
          if (wr.nace_brreg_ok && wr.email_present && wr.email_not_junk && wr.email_not_paraply && wr.has_accepted_source) {
            judgeRun.consecutive_infra_failures = 0;
          }
        }
        marker.judge = {
          approved: wideJudge.passes,
          reason: wideJudge.judge_reason ?? null,
          reasons: wideJudge.reasons,
          ...(judgeInfraFailure ? { infra_failure: true } : {}),
          ...(judgeUnavailable ? { judge_unavailable: true } : {}),
        };
        if (!wideJudge.passes) {
          const keepVerified =
            (judgeInfraFailure || judgeUnavailable) &&
            agent.verification_status === "verified" &&
            readStoredWideRuleJudgeApproved(db, agent.id);
          if (keepVerified) {
            marker.judge = { ...(marker.judge as Record<string, unknown>), kept_verified_on_outage: true };
          } else {
            newVerification = "review_required";
          }
        }
        console.log(
          `[verifier] ${agent.id} (${agent.name ?? "?"}) wide address rule: kommune_check=${wideAddress.kommune_check} — ` +
          `judge ${wideJudge.passes ? "approved" : judgeInfraFailure || judgeUnavailable ? "had no verdict" : "rejected"} → ${newVerification}`,
        );
      }
      (crossSourceResults as Record<string, unknown>).address_uncertain = marker;
    }

    // Slice 3: the agents row for a website-less profile (tags/categories),
    // read once; and whether listingRerunPendingSql's selector matches it, so
    // a matching row that gets no listing-evidence run is still marked below.
    let listingRow: { tags: string | null; categories: string | null } | undefined;
    let listingSelectorMatch = false;
    if (secondLineEnabled && !String(agent.agent_url ?? "").trim()) {
      listingRow = db.prepare(`SELECT tags, categories FROM agents WHERE id = ?`).get(agent.id) as
        | { tags: string | null; categories: string | null }
        | undefined;
      listingSelectorMatch = !String(agent.website ?? "").trim() && matchesListingRerunTag(listingRow?.tags ?? null);
    }

    if (secondLineEnabled) {
      const affiliatedUmbrellaDomains = getAffiliatedUmbrellaDomains(db, agent.id);

      // Item 1 — second line, only attempted when first line did NOT pass
      // (gate.passes === false — the exact trigger condition the spec
      // names; an agent that cleared computeKvalitetsGate but got
      // downgraded by a LATER guard above never reaches this branch).
      //
      // dev-request 2026-11-17-andrelinje-verifiserte-nedgraderes-etter-
      // berikelse (S1): ALSO attempted when the gate passed but the ONLY
      // thing keeping the agent out of 'verified' is the cross-source
      // (address — the sole GATING_FIELDS entry) verdict. Every other guard
      // that can hold an agent back must be clear, otherwise the demotion
      // stands and the judge is not called. Same call + outcome handling as
      // the !gate.passes path below (the terminal branch there only fires on
      // 'pending_verify', which a gate-passing agent never has). Only for a
      // row the second line has ALREADY approved (stored
      // verified_second_line = 1) — no new group is let in this way.
      const priorStatus = agent.verification_status as string | null | undefined;
      const demotedOnlyByCrossSource =
        // Wide address rule: the row was already settled above (its own judge
        // call); never a second judge call or a second-line override here.
        !wideAddress &&
        gate.passes &&
        agentVerdict !== "pool_eligible" &&
        (newVerification === "review_required" || newVerification === "data_insufficient") &&
        inferenceOnlyFields.length === 0 &&
        !websiteOwnershipUnverified &&
        coherence.coherent &&
        corroboratedEmail &&
        gate.reasons.brreg_active &&
        gate.reasons.no_wrong_fit &&
        !gate.flags.some((f) => f.startsWith("nace_blacklist") || f === "brreg_konkurs" || f === "brreg_inactive") &&
        priorStatus !== "opt_out" &&
        priorStatus !== "terminal_unconfirmable" &&
        !isParaplyRoutedEmail(agent.email, affiliatedUmbrellaDomains) &&
        readStoredVerifiedSecondLine(db, agent.id);
      if (!gate.passes || demotedOnlyByCrossSource) {
        // dev-request 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-
        // marked-og-hanen (slice 3): a profile WITHOUT its own website
        // (agents.url empty) registered from its own listing (tag
        // listing_url:<url> that parseListingUrl accepts) gets the listing's
        // content as the judge's evidence — always, independent of
        // RFB_SECOND_LINE_EVIDENCE_ENABLED, which keeps governing the
        // own-website evidence below. No evidence ⇒ no judge call, not
        // verified. Every other profile (own website: AK6) takes exactly the
        // path it took before.
        const listingMod = !String(agent.agent_url ?? "").trim()
          ? (require("../services/rfb-listing-evidence") as typeof import("../services/rfb-listing-evidence"))
          : null;
        const listingRef = listingMod && listingRow ? listingMod.listingRefForAgent(agent.agent_url, listingRow.tags) : null;
        let listingEvidence: ListingEvidenceResult | null = null;
        const secondLine = await aw(computeSecondLineVerification({
          producer_name: agent.name ?? null,
          city: agent.location_city ?? null,
          about: agent.about,
          products,
          email: agent.email,
          field_provenance: fieldProv,
          brreg,
          gate_reasons: {
            website_ok: gate.reasons.website_ok,
            no_wrong_fit: gate.reasons.no_wrong_fit,
            brreg_active: gate.reasons.brreg_active,
          },
          affiliated_umbrella_domains: affiliatedUmbrellaDomains,
          judgeFn: opts.secondLineJudgeFn,
          judgeUnavailable: judgeRun.gave_up,
          ...(listingRef && listingMod
            ? {
                requireEvidence: true,
                evidenceFn: async () => {
                  listingEvidence = await listingMod.buildListingEvidence(
                    { listing: listingRef, producer_name: agent.name ?? null },
                    { listingFetch: opts.listingEvidenceFetch },
                  );
                  return listingEvidence.items;
                },
              }
            : secondLineEvidenceEnabled
            ? {
                evidenceFn: (sources: readonly string[]) =>
                  buildSecondLineEvidence(
                    { sources, website: agent.website ?? null, affiliated_umbrella_domains: affiliatedUmbrellaDomains },
                    { fetchImpl: opts.secondLineEvidenceFetch },
                  ),
              }
            : {}),
        }));
        const listingResult = listingEvidence as ListingEvidenceResult | null;
        // A listing that could not be read right now (timeout, 5xx, 429, …) is
        // treated like a judge outage: no verdict, a row the second line
        // already approved keeps 'verified', and the no-progress counter is
        // not touched. A gone listing (404, soft 404, off-host redirect) is a
        // real "no evidence" and the first-line result stands.
        // A deliberate refusal (401/403 — e.g. a bot block) does not demote a
        // row the second line already approved either; for any other row it
        // is "no evidence" like a 404.
        listingEvidenceTransient =
          !!listingResult &&
          secondLine.evidence_missing === true &&
          listingResult.status === "fetch_failed" &&
          (listingResult.transient || (listingResult.blocked === true && readStoredVerifiedSecondLine(db, agent.id)));
        judgeInfraFailure = secondLine.judge_infra_failure === true;
        judgeUnavailable = secondLine.judge_unavailable === true;
        const slr = secondLine.reasons;
        const judgeCalled =
          !judgeUnavailable &&
          secondLine.evidence_missing !== true &&
          slr.nace_brreg_ok && slr.email_present && slr.email_not_junk && slr.email_not_paraply && slr.has_accepted_source;
        if (judgeInfraFailure) {
          judgeRun.infra_failures += 1;
          judgeRun.consecutive_infra_failures += 1;
          if (judgeRun.first_error === null) judgeRun.first_error = secondLine.judge_reason ?? "(ingen feiltekst)";
          if (!judgeRun.gave_up && judgeRun.consecutive_infra_failures >= SECOND_LINE_JUDGE_MAX_CONSECUTIVE_INFRA_FAILURES) {
            judgeRun.gave_up = true;
            console.error(
              `[verifier] second-line judge: ${judgeRun.consecutive_infra_failures} infra failures in a row — ` +
              `no more judge calls this run (first error: ${judgeRun.first_error})`,
            );
          }
        } else if (judgeUnavailable) {
          judgeRun.judge_unavailable += 1;
        } else if (judgeCalled) {
          judgeRun.consecutive_infra_failures = 0;
        }
        (crossSourceResults as Record<string, unknown>).second_line = {
          attempted: true,
          passes: secondLine.passes,
          reasons: secondLine.reasons,
          sources: secondLine.sources,
          judge_reason: secondLine.judge_reason,
          ...(judgeInfraFailure ? { infra_failure: true } : {}),
          ...(judgeUnavailable ? { judge_unavailable: true } : {}),
          ...(secondLine.evidence_missing ? { evidence_missing: true } : {}),
        };
        // Slice 3: the listing marker. Its presence also tells
        // pickPendingVerifyBatch that this listing profile has had its
        // listing-evidence run (see listingRerunPendingSql).
        let listingMarker: Record<string, unknown> | null = null;
        if (listingRef) {
          const lr = listingEvidence as ListingEvidenceResult | null;
          listingMarker = {
            kind: listingRef.kind,
            url: listingRef.url,
            status: lr ? lr.status : "not_fetched",
            ...(lr?.detail ? { detail: lr.detail } : {}),
            ...(lr?.transient ? { transient: true } : {}),
            // Slice 4 (outreach): when the listing was read and shows the
            // producer, this run's start time: the "listing seen" freshness
            // the outreach_ready_pool listing branch reads
            // (services/rfb-outreach-listing-pool.ts).
            ...(lr?.status === "ok" ? { seen_at: startedAt } : {}),
          };
          (crossSourceResults as Record<string, any>).second_line.listing_evidence = listingMarker;
        }
        if (secondLine.passes) {
          verifiedSecondLine = true;
          secondLineSources = secondLine.sources;
          newVerification = "verified";
          // Slice 3: the categories on the listing count as support for this
          // profile's categories — recorded as a field_provenance.categories
          // record (listing source_type + URL), only when the listing shows
          // EVERY category (categoriesLackWebsiteCorroboration reads it).
          const lr = listingEvidence as ListingEvidenceResult | null;
          if (listingRef && listingMod && listingMarker && lr && lr.status === "ok") {
            let cats: unknown[] = [];
            try {
              const parsed = JSON.parse(listingRow?.categories || "[]");
              if (Array.isArray(parsed)) cats = parsed;
            } catch {
              cats = [];
            }
            const catNames = cats.filter((c): c is string => typeof c === "string" && c.trim() !== "");
            if (catNames.length > 0) {
              const support = listingMod.listingCategorySupport(catNames, lr.text);
              const recorded =
                support.unsupported.length === 0 &&
                listingMod.recordListingCategoryProvenance(db, agent.id, {
                  listing: listingRef,
                  categoriesJson: listingRow?.categories || "[]",
                  fetchedAt: startedAt,
                });
              listingMarker.categories = { supported: support.supported, unsupported: support.unsupported, recorded };
            }
          }
          console.log(
            `[verifier] ${agent.id} (${agent.name ?? "?"}) second-line verified (sources: ${secondLine.sources.join(", ") || "none"})`,
          );
        } else if (judgeInfraFailure || judgeUnavailable || listingEvidenceTransient) {
          // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-
          // verifiserte-profiler (punkt 2+3): every deterministic second-line
          // check held; only the judge's verdict is missing. A row the second
          // line ALREADY approved (verified now, stored verified_second_line =
          // 1) keeps 'verified' — no status transition, and the stored
          // sources stay as they are (verifiedSecondLine stays false, so
          // applyVerifierOutcome does not rewrite them). Every other row keeps
          // the first-line result exactly as today: never approved on an
          // outage. The no-progress counter is skipped below for both.
          if (priorStatus === "verified" && readStoredVerifiedSecondLine(db, agent.id)) {
            newVerification = "verified";
            console.log(
              `[verifier] ${agent.id} (${agent.name ?? "?"}) second-line ${listingEvidenceTransient ? "listing unreadable (transient)" : `judge ${judgeUnavailable ? "unavailable" : "infra failure"}`} — ` +
              `stays verified (stored verified_second_line=1)`,
            );
          }
        } else if (
          process.env.RFB_TERMINAL_UNCONFIRMABLE_ENABLED === "true" &&
          !secondLine.reasons.has_accepted_source &&
          newVerification === "pending_verify"
        ) {
          // dev-request 2026-08-25-terminal-sweep-false-positives: first
          // line found no flags at all (not brreg-dead, not nace-blacklist
          // — those are already handled by deriveVerificationStatus above
          // and never reach here as 'pending_verify') AND the second line
          // found ZERO identity sources across own-website/
          // facebook_official_page/hanen.no/bondensmarked.no/Brreg-name-
          // match. The ORIGINAL version of this branch terminal-marked
          // right here, on that absence of sources ALONE — a measured
          // production sample found 7/10 rows terminal-marked that way were
          // demonstrably live, active businesses whose anchor fields simply
          // hadn't been enriched yet ("no data" is not "proof of death").
          // This branch now requires FRESH, POSITIVE evidence before a
          // terminal mark — see checkFreshBrregDeathEvidence /
          // looksLikeNonProducerEntity's own doc comments above for the two
          // independent routes and why each is safe. Neither resolving
          // (no confident Brreg match found at all, or a match found but
          // still active/exists) leaves newVerification untouched at
          // 'pending_verify' — never terminal on absence of data alone.
          const nonProducer = looksLikeNonProducerEntity(agent.name);
          const terminalReason: "non_producer_entity" | "brreg_konkurs" | "brreg_inactive" | null =
            nonProducer.match
              ? "non_producer_entity"
              : await aw(checkFreshBrregDeathEvidence(
                  { producer_name: agent.name ?? null, website: agent.website ?? null, url: agent.agent_url ?? null },
                  opts.terminalDeathCheckFetch ?? fetch,
                ));
          if (terminalReason) {
            newVerification = "terminal_unconfirmable";
            (crossSourceResults as Record<string, unknown>).terminal_reason = terminalReason;
            console.log(
              `[verifier] ${agent.id} (${agent.name ?? "?"}) terminal_unconfirmable (${terminalReason}) — removed from hourly sweep`,
            );
          } else {
            (crossSourceResults as Record<string, unknown>).terminal_check = "no_confident_death_evidence_stays_pending";
          }
        }
      }

      // Slice 3: a row the re-run selector matches but that got no
      // listing-evidence run this time is marked terminally, so the re-run
      // priority / parking bypass applies at most once.
      if (listingSelectorMatch) {
        const csr = crossSourceResults as Record<string, any>;
        const sl = csr.second_line && typeof csr.second_line === "object" ? csr.second_line : null;
        if (!sl) {
          csr.second_line = { attempted: false, listing_evidence: { status: "not_applicable" } };
        } else if (!sl.listing_evidence) {
          sl.listing_evidence = { status: "not_applicable" };
        }
      }

      // Item 2 — paraply-routing guard. Applies to EITHER line's outcome —
      // a paraply-routed contact email must NEVER yield 'verified', and per
      // the dev-request's own wording ("...instead of leaving the agent at
      // whatever it would otherwise be, whenever this specific condition is
      // hit") this is an UNCONDITIONAL override, not only a downgrade of a
      // would-be 'verified': whatever newVerification currently holds
      // (pending_verify / review_required / data_insufficient / verified),
      // a paraply-routed email replaces it with the first-class
      // 'paraply_epost_mangler' status so the daily brief can surface
      // "needs a real, own contact address" as its own actionable bucket
      // rather than it being buried inside a generic pending/review count.
      if (isParaplyRoutedEmail(agent.email, affiliatedUmbrellaDomains)) {
        newVerification = "paraply_epost_mangler";
        verifiedSecondLine = false;
        secondLineSources = [];
        gate.flags.push("paraply_epost_mangler");
        (crossSourceResults as Record<string, unknown>).paraply_epost_mangler = true;
        console.log(
          `[verifier] ${agent.id} (${agent.name ?? "?"}) paraply-routed email — verification_status=paraply_epost_mangler`,
        );
      }
    }

    // dev-request 2026-09-02-rfb-pool-view-rich-vs-partial (Daniel option A,
    // 2026-09-02): outreach_ready_pool (database/init.ts) now admits
    // enrichment_status IN ('rich','partial') AND POOL_CONTENT_THRESHOLD_SQL
    // (about>=80 OR products>=3), not just 'rich' — so `nowInPool` (which
    // stamps outreach_eligible_at and drives the pool_added metric) must
    // require the identical content threshold or it over-counts rows the
    // VIEW would still reject. `gate.reasons.content_threshold` already IS
    // that exact boolean — computeKvalitetsGate (above) computed it from the
    // same `agent.about`/`products` used for `newEnrichment` a few lines up —
    // so it's reused verbatim rather than recomputed.
    const nowInPool = newVerification === "verified" && newEnrichment !== "thin" && gate.reasons.content_threshold;
    const eligibleAt = nowInPool && !wasInPool ? startedAt : null;

    applyVerifierOutcome(db, agent.id, {
      new_verification_status: newVerification,
      new_enrichment_status: newEnrichment,
      http_status: httpStatus,
      runStartedAt: startedAt,
      eligibleAt,
      cross_source_reason: crossSourceResults,
      url_last_probed: probeResult ? startedAt : null,
      url_last_status: probeResult ? probeResult.status : null,
      verified_second_line: verifiedSecondLine,
      second_line_sources: secondLineSources,
      ...(judgeInfraFailure || judgeUnavailable || listingEvidenceTransient ? { skip_no_progress_tracking: true } : {}),
    });

    results.push({
      agent_id: agent.id,
      passed: gate.passes,
      flags: gate.flags,
      fields_verified: Object.entries(gate.reasons).filter(([, v]) => v).map(([k]) => k),
      fields_failed: Object.entries(gate.reasons).filter(([, v]) => !v).map(([k]) => k),
      http_status: httpStatus,
      brreg_status: brreg?.is_konkurs ? "konkurs" : brreg?.is_active ? "aktiv" : null,
      new_verification_status: newVerification,
      new_enrichment_status: newEnrichment,
      outreach_eligible_at: eligibleAt,
      cross_source_reason: crossSourceResults,
      ...(gate.email_own_domain_via ? { email_own_domain_via: gate.email_own_domain_via } : {}),
      url_last_probed: probeResult ? startedAt : null,
      url_last_status: probeResult ? probeResult.status : null,
      url_demoted: urlDemoted,
      domain_incoherent: !coherence.coherent,
      email_ownership_unproven: emailOwnershipUnproven,
      email_ownership_report_only: emailOwnershipReportOnly,
      verified_second_line: verifiedSecondLine,
      ...(judgeInfraFailure ? { second_line_judge_infra_failure: true } : {}),
      ...(judgeUnavailable ? { second_line_judge_unavailable: true } : {}),
      agent_name: agent.name ?? null,
      prior_verification_status: agent.verification_status,
      ...(agent.pick_slot ? { pick_slot: agent.pick_slot as VerifierPickSlot } : {}),
    });
    segEnd();
  }

  return {
    run_id: runId,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    results,
    second_line_judge: { ...judgeRun },
    truncated,
    not_processed: candidates.length - startedCount,
    syncMaxMs: Math.round(syncMaxMs),
    syncMaxAgentId,
  };
}

// Build a run-envelope payload from verifier results, ready to POST
// to /admin/runs.
// dev-request 2026-10-10-rfb-verifier-kapasitet-til-fulle-profiler (point
// 5): how pickBatchBiased spent this run's slots. `custom` claims:
// report-only counts, not DB-state claims for the snapshot probe. Rows merged
// in by includeStaleReviewRequired carry no pick_slot and are not counted here.
// dev-request 2026-11-11-verifier-ny-verifisering-og-delta-ledd (slice A):
// always emitted — with 0 counts when no result carries pick_slot (another
// picker, or an empty batch) — so every lokal-agent-verifier envelope carries
// the four verifier_slots_* kinds.
export function pickSlotClaims(results: VerifierResult[]): Array<{ type: "custom"; value: number; meta: { kind: string; metric: true } }> {
  const count = (slot: VerifierPickSlot) => results.filter((x) => x.pick_slot === slot).length;
  return [
    { type: "custom", value: count("verified_recheck"), meta: { kind: "verifier_slots_verified_recheck", metric: true } },
    { type: "custom", value: count("verified_fill"), meta: { kind: "verifier_slots_verified_fill", metric: true } },
    { type: "custom", value: count("growth_full_profile"), meta: { kind: "verifier_slots_growth_full_profile", metric: true } },
    { type: "custom", value: count("growth_other"), meta: { kind: "verifier_slots_growth_other", metric: true } },
  ];
}

// dev-request 2026-10-30-verifier-verified-demoted-agent-id-i-meta: max
// agent ids carried in a claim's meta.agent_ids. The claim's value is always
// the full count.
export const CLAIM_AGENT_IDS_MAX = 20;

// Sorted (deterministic regardless of batch order), de-duplicated, capped.
function claimAgentIds(rows: VerifierResult[]): string[] {
  return [...new Set(rows.map((x) => x.agent_id))].sort().slice(0, CLAIM_AGENT_IDS_MAX);
}

function sortedCounts(counts: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(counts).sort()) out[k] = counts[k];
  return out;
}

// dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
// profiler (punkt 4): the run-ledger claim for a second-line judge outage.
// Emitted (and the run marked `partial`) only when the run saw at least one
// infra failure or judge_unavailable row; a run without one is unchanged.
export const SECOND_LINE_JUDGE_INFRA_FAILURE_CLAIM_KIND = "second_line_judge_infra_failure";

export function secondLineJudgeOutageClaim(input: {
  infra_failures: number;
  judge_unavailable: number;
  first_error: string | null;
  agent_ids?: string[];
}): { type: "custom"; value: number; meta: Record<string, unknown> } | null {
  if (input.infra_failures <= 0 && input.judge_unavailable <= 0) return null;
  return {
    type: "custom",
    value: input.infra_failures,
    meta: {
      kind: SECOND_LINE_JUDGE_INFRA_FAILURE_CLAIM_KIND,
      metric: true,
      infra_failures: input.infra_failures,
      judge_unavailable: input.judge_unavailable,
      first_error: input.first_error ? input.first_error.slice(0, 500) : null,
      ...(input.agent_ids ? { agent_ids: input.agent_ids } : {}),
    },
  };
}

/** Judge outage totals for a set of results, in run order (first error = first infra-failure row's judge_reason). */
export function summarizeSecondLineJudgeOutage(results: VerifierResult[]): {
  infra_failures: number;
  judge_unavailable: number;
  first_error: string | null;
  agent_ids: string[];
} {
  const infra = results.filter((x) => x.second_line_judge_infra_failure);
  const unavailable = results.filter((x) => x.second_line_judge_unavailable);
  const firstSl = infra[0]?.cross_source_reason?.second_line as { judge_reason?: unknown } | undefined;
  return {
    infra_failures: infra.length,
    judge_unavailable: unavailable.length,
    first_error: infra.length > 0 ? (typeof firstSl?.judge_reason === "string" ? firstSl.judge_reason : "(ingen feiltekst)") : null,
    agent_ids: claimAgentIds([...infra, ...unavailable]),
  };
}

export function buildRunEnvelope(input: {
  run_id: string;
  started_at: string;
  finished_at: string;
  results: VerifierResult[];
  reportPath?: string;
  // dev-request 2026-10-09-lokal-agent-verifier-batch-claim-vs-snapshot-probe-
  // mismatch: DB-wide current-state counts (getSnapshotClaimCounts). When
  // given, the six snapshot-semantic claim kinds report these instead of the
  // per-batch tally, so platform-verifier's mode=snapshot probe compares
  // like with like. The batch tally is kept in meta.batch_count. Omitted =
  // legacy batch-scoped values (tests, the standalone runner script).
  snapshotCounts?: Partial<Record<string, number>>;
  // dev-request 2026-10-26-lokal-agent-verifier-snapshot-drift-toleranse
  // (slice 4): ISO time taken immediately BEFORE snapshotCounts were read.
  // The three queue claims carry it as meta.read_at so platform-verifier can
  // ask claim-counts for drift_bound (queue moves since this read) via
  // drift_since=<read_at>. Omitted = no read_at (probe keeps fixed +-2).
  snapshotReadAt?: string;
}): Record<string, unknown> {
  const r = input.results;
  const snap = (kind: string, batchValue: number, withReadAt = false) => {
    const v = input.snapshotCounts?.[kind];
    if (typeof v !== "number") return { value: batchValue, meta: { kind, metric: true } };
    const meta: Record<string, unknown> = { kind, scope: "snapshot", batch_count: batchValue, metric: true };
    if (withReadAt && input.snapshotReadAt) meta.read_at = input.snapshotReadAt;
    return { value: v, meta };
  };
  const verified = r.filter((x) => x.new_verification_status === "verified").length;
  const review = r.filter((x) => x.new_verification_status === "review_required").length;
  const pending = r.filter((x) => x.new_verification_status === "pending_verify").length;
  const dataInsufficient = r.filter((x) => x.new_verification_status === "data_insufficient").length;
  const httpUnreachable = r.filter((x) => x.flags.includes("website_unreachable")).length;
  const brregFlagged = r.filter((x) => x.flags.includes("brreg_inactive") || x.flags.includes("brreg_konkurs")).length;
  const newlyEligible = countOutreachPoolAdded(r);
  // orch-PR-20260512-33 (Eidsmo fix): track domain-coherence overrides so
  // operators can see at a glance how many agents this hourly run pulled
  // out of pool eligibility for mismatched website/email hosts.
  const domainIncoherent = r.filter((x) => x.domain_incoherent).length;
  // dev-request 2026-07-15-gate-integrity-unverified-agent-bypass (slice 2):
  // free-mail ownership-provenance guard. Two claims, mirroring the split
  // enforced-vs-report-only behaviour above:
  //   - enforced: NOT already verified going in, quarantined to review_required.
  //   - report-only: ALREADY verified going in — outcome untouched (Daniel's
  //     no-pool-reduction instruction), but surfaced with a few examples so
  //     the daily brief can call out the cohort worth a manual look.
  const emailOwnershipUnprovenEnforced = r.filter(
    (x) => x.email_ownership_unproven && !x.email_ownership_report_only
  ).length;
  const emailOwnershipReportOnlyResults = r.filter((x) => x.email_ownership_report_only);
  const emailOwnershipReportOnlyExamples = emailOwnershipReportOnlyResults
    .slice(0, 5)
    .map((x) => ({ agent_id: x.agent_id, name: x.agent_name }));
  // dev-request 2026-08-23-rfb-andrelinje-verifisering-lav-terskel: always
  // 0 when the flag is off (verified_second_line is only ever true when
  // secondLineEnabled). Lets the daily brief show the new pool growth.
  const verifiedSecondLineResults = r.filter((x) => x.verified_second_line);
  // dev-request 2026-09-18-verifier-by-transition-ikke-persistert: the raw
  // per-tick by_transition map (admin-run-verifier.ts) is response-only and
  // never reaches a persisted envelope, so a future observer has no way to
  // see "did a verified agent regress this run" without forcing a fresh
  // diagnostic batch. This is the one aggregate number that answers that —
  // any row that WAS verified going in and is NOT verified coming out — kept
  // in every envelope instead of only visible in one forced call's response.
  const verifiedDemotedResults = r.filter(
    (x) => x.prior_verification_status === "verified" && x.new_verification_status !== "verified"
  );
  const verifiedDemoted = verifiedDemotedResults.length;
  // dev-request 2026-10-30-verifier-verified-demoted-agent-id-i-meta (slice 1):
  // which rows were demoted and why, so a drop in data_verified can be read
  // from /admin/runs without a DB read. The reason is the status the row was
  // demoted to (new_verification_status) — the one single-valued, already-
  // computed cause on VerifierResult. `reasons` counts every demoted row;
  // `agent_ids` is capped (value stays the full count, so value >
  // agent_ids.length means the list was truncated).
  const verifiedDemotedReasons: Record<string, number> = {};
  for (const x of verifiedDemotedResults) {
    verifiedDemotedReasons[x.new_verification_status] = (verifiedDemotedReasons[x.new_verification_status] ?? 0) + 1;
  }
  // dev-request 2026-10-30-verifier-verified-demoted-agent-id-i-meta (slice 2):
  // the agents behind agents_verified, so the claim can be reconciled against
  // the verified stock per run. Same cap as verified_demoted.
  const verifiedAgentIds = claimAgentIds(r.filter((x) => x.new_verification_status === "verified"));
  // dev-request 2026-10-01-rfb-verifier-innsyn-second-line-c5: split growth
  // from maintenance. newly + reverified === agents_verified.
  const newlyVerified = r.filter(
    (x) => x.new_verification_status === "verified" && x.prior_verification_status !== "verified"
  ).length;
  const reverified = r.filter(
    (x) => x.new_verification_status === "verified" && x.prior_verification_status === "verified"
  ).length;
  const paraplyBlocked = r.filter((x) => x.new_verification_status === "paraply_epost_mangler").length;
  // dev-request 2026-10-01-rfb-verifier-epostdomene-paa-tvers-av-tld (AC3):
  // rows whose email_own_domain passed only via the cross-TLD homepage branch.
  // The claim is always emitted (value 0 when none), like the other counters.
  const emailCrossTldHomepage = r.filter((x) => x.email_own_domain_via === "cross_tld_homepage");
  // dev-request 2026-08-23-terminal-unconfirmable: always 0 when
  // RFB_TERMINAL_UNCONFIRMABLE_ENABLED is off. Lets the daily brief see how
  // many agents this run permanently removed from the hourly sweep.
  const terminalUnconfirmable = r.filter((x) => x.new_verification_status === "terminal_unconfirmable").length;
  // dev-request 2026-09-15-review-required-koen-promoteres-ikke-aarsak-usynlig
  // (spec punkt 3, AC2/AC3): the re-evaluation throughput of review_required
  // rows. Same derivation as admin-run-verifier.ts, which until now returned
  // these two counts only in the HTTP response, so the run-ledger never held
  // them. Always emitted (value 0 when none), like the other counters.
  const reviewRequiredReevaluated = r.filter((x) => x.prior_verification_status === "review_required").length;
  const reviewRequiredPromoted = r.filter(
    (x) => x.prior_verification_status === "review_required" && x.new_verification_status === "verified"
  ).length;
  // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
  // profiler (punkt 4): a judge outage makes the run `partial` and adds one
  // claim with the count and the first error text. Absent otherwise.
  const judgeOutage = summarizeSecondLineJudgeOutage(r);
  const judgeOutageClaim = secondLineJudgeOutageClaim(judgeOutage);

  return {
    run_id: input.run_id,
    vertical: "rfb",
    agent: "lokal-agent-verifier",
    trigger_source: "cron",
    started_at: input.started_at,
    finished_at: input.finished_at,
    status: judgeOutageClaim ? "partial" : "completed",
    // meta.metric: true on every claim platform-verifier §4 has no probe for
    // (dev-request 2026-11-29-verifier-krav-uten-probe-merkes-metrikk, slice 2).
    // Probed and so unmarked: agents_verified (§4.10) and hourly_report (§4.4).
    // N4 (same dev-request, spec point 1): counters nobody reads (no probe,
    // charter, monitored-routines entry, controller script or lokal reader)
    // are in `notes` as kind=value instead: agents_email_ownership_unproven_enforced
    // and agents_paraply_epost_mangler.
    claims: [
      { type: "db_state_change", value: verified, meta: { kind: "agents_verified", agent_ids: verifiedAgentIds } },
      { type: "db_state_change", value: newlyVerified, meta: { kind: "agents_newly_verified", metric: true } },
      { type: "db_state_change", value: reverified, meta: { kind: "agents_reverified", metric: true } },
      { type: "db_state_change", ...snap("agents_review_required", review, true) },
      { type: "db_state_change", ...snap("agents_pending_verify", pending, true) },
      { type: "db_state_change", ...snap("agents_data_insufficient", dataInsufficient, true) },
      // WHY (dev-request 2026-10-26-lokal-agent-verifier-snapshot-drift-
      // toleranse, slice 3): the controller reads `http_unreachable` as
      // http_unreachable_per_run (threshold 25), but the snapshot value is a
      // DB-wide cumulative gauge that only grows. Claim this run's own tally
      // instead, as type `custom` with no meta.probe so platform-verifier
      // skips it (never compares it to the DB snapshot). The gauge moves to
      // http_unreachable_known_total below.
      { type: "custom", value: httpUnreachable, meta: { kind: "http_unreachable", scope: "per_run", metric: true } },
      ...(typeof input.snapshotCounts?.http_unreachable === "number"
        ? [
            {
              type: "db_state_change",
              value: input.snapshotCounts.http_unreachable,
              meta: { kind: "http_unreachable_known_total", scope: "snapshot", batch_count: httpUnreachable, metric: true },
            },
          ]
        : []),
      { type: "db_state_change", ...snap("brreg_inactive_flagged", brregFlagged) },
      { type: "db_state_change", ...snap("agents_domain_incoherent", domainIncoherent) },
      {
        type: "db_state_change",
        value: emailOwnershipReportOnlyResults.length,
        meta: {
          kind: "agents_email_ownership_unproven_existing_verified_report_only",
          metric: true,
          examples: emailOwnershipReportOnlyExamples,
        },
      },
      {
        type: "db_state_change",
        value: newlyEligible,
        meta: { kind: "outreach_pool_added", detail: OUTREACH_POOL_ADDED_DETAIL, metric: true },
      },
      {
        type: "db_state_change",
        value: verifiedSecondLineResults.length,
        meta: {
          kind: "agents_verified_second_line",
          metric: true,
          examples: verifiedSecondLineResults.slice(0, 5).map((x) => ({ agent_id: x.agent_id, name: x.agent_name })),
        },
      },
      {
        type: "db_state_change",
        value: verifiedDemoted,
        meta: {
          kind: "verified_demoted",
          metric: true,
          agent_ids: claimAgentIds(verifiedDemotedResults),
          reasons: sortedCounts(verifiedDemotedReasons),
        },
      },
      {
        type: "db_state_change",
        value: emailCrossTldHomepage.length,
        meta: {
          kind: "agents_email_cross_tld_homepage",
          metric: true,
          examples: emailCrossTldHomepage.slice(0, 5).map((x) => x.agent_id),
        },
      },
      { type: "db_state_change", value: terminalUnconfirmable, meta: { kind: "agents_terminal_unconfirmable", metric: true } },
      { type: "db_state_change", value: reviewRequiredReevaluated, meta: { kind: "review_required_reevaluated", metric: true } },
      { type: "db_state_change", value: reviewRequiredPromoted, meta: { kind: "review_required_promoted", metric: true } },
      ...pickSlotClaims(r),
      ...(judgeOutageClaim ? [judgeOutageClaim] : []),
      ...(input.reportPath
        ? [{ type: "file_deployed", value: input.reportPath, meta: { kind: "hourly_report" } }]
        : []),
    ],
    next_suggested: ["platform-verifier"],
    notes:
      `Verified ${r.length} agents, ${verified} passed kvalitets-gate, ${newlyEligible} added to outreach_ready_pool` +
      (judgeOutageClaim
        ? `; second-line judge outage: ${judgeOutage.infra_failures} infra failures, ${judgeOutage.judge_unavailable} judge_unavailable`
        : "") +
      `; agents_email_ownership_unproven_enforced=${emailOwnershipUnprovenEnforced} agents_paraply_epost_mangler=${paraplyBlocked}`,
  };
}

// ─── PR-21 / WO-19 (2026-05-10): boot-time URL freshness backfill ─────
//
// Probes every agent currently in the outreach pool and writes the result
// to url_last_probed + url_last_status. Demotes any 4xx/5xx-URL agent with
// enrichment_status='rich' to 'partial', which removes them from the
// outreach_ready_pool VIEW.
//
// Designed to be called from src/index.ts AFTER app.listen so the boot
// itself is non-blocking. Worst case: 8s × 129 agents ≈ 17 min, run
// sequentially. Logs progress every 10 agents so operators can watch.
export async function runUrlBackfill(opts?: {
  db?: any;
  fetchImpl?: FetchLike;
  onProgress?: (done: number, total: number) => void;
  logEveryN?: number;
  /** Probe this many agents, then pause `chunkPauseMs` (event-loop breathing room). Default: no pause. */
  chunkSize?: number;
  chunkPauseMs?: number;
}): Promise<{ scanned: number; ok: number; broken: number; demoted: number; durationMs: number }> {
  const db = opts?.db ?? getDb();
  const start = Date.now();
  const logEveryN = opts?.logEveryN ?? 10;

  // Pull every agent currently meeting the (pre-freshness) pool gate, so
  // the backfill doesn't re-probe agents that are already filtered out by
  // verification_status / enrichment_status / email rules.
  const candidates = db.prepare(
    `SELECT a.id AS agent_id, k.website
       FROM agents a
       INNER JOIN agent_knowledge k ON k.agent_id = a.id
      WHERE k.email IS NOT NULL
        AND k.email != ''
        AND k.verification_status = 'verified'
        AND k.enrichment_status IN ('partial', 'rich')
        AND k.website IS NOT NULL
        AND k.website != ''`
  ).all() as Array<{ agent_id: string; website: string }>;

  let okCount = 0;
  let brokenCount = 0;
  let demoted = 0;

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    const probedAt = new Date().toISOString();
    let probe: { status: number; ok: boolean; durationMs: number };
    try {
      probe = await probeAgentUrl(c.website, { fetchImpl: opts?.fetchImpl });
    } catch {
      probe = { status: 0, ok: false, durationMs: 0 };
    }
    if (probe.ok) okCount++;
    else {
      brokenCount++;
      console.log(`[enrichment] URL probe failed for agent ${c.agent_id}: status=${probe.status}`);
    }
    const r = applyUrlProbeResult(db, c.agent_id, { status: probe.status, ok: probe.ok, probedAt });
    if (r.demoted) demoted++;
    if ((i + 1) % logEveryN === 0) {
      console.log(`[enrichment-backfill] progress ${i + 1}/${candidates.length} (ok=${okCount} broken=${brokenCount} demoted=${demoted})`);
    }
    if (opts?.onProgress) opts.onProgress(i + 1, candidates.length);
    if (opts?.chunkPauseMs && opts.chunkSize && (i + 1) % opts.chunkSize === 0 && i + 1 < candidates.length) {
      await new Promise((r) => setTimeout(r, opts.chunkPauseMs));
    }
  }

  const durationMs = Date.now() - start;
  console.log(
    `[enrichment-backfill] complete: scanned=${candidates.length} ok=${okCount} broken=${brokenCount} demoted=${demoted} took=${Math.round(durationMs / 1000)}s`
  );
  return { scanned: candidates.length, ok: okCount, broken: brokenCount, demoted, durationMs };
}
