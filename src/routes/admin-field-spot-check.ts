// ─── Admin: POST /admin/field-spot-check ─────────────────────────────────────
//
// dev-request 2026-09-22-telefon-css-js-identifikator-falske-positiver,
// point 2 fix-up (B3, adversarial-review CHANGES-REQUESTED finding).
// computeFieldSpotCheck() / fieldSpotCheckSubpageCandidates() (src/agents/
// lokal-agent-verifier.ts) fix the weekly field-verification spot-check's
// FETCH/MEASUREMENT method (follow up to 3 — since the W40 fix 5 —
// same-domain subpages before declaring a field "mismatch" — see that
// module's own header comment for the Vollan Gård repro this closes, and
// FIELD_SPOT_CHECK_BUDGET_MS for its time budget) — but shipped with NO production
// caller. GET /admin/agents/recently-enriched (routes/marketplace.ts) only
// ever serves the SAMPLE of recently-enriched agents; its own comment says
// the actual spot-check logic (fetch + compare + escalate) "lives in a
// separate SKILL, not here" — i.e. an external operational agent/skill is
// expected to call an HTTP endpoint to do the fetch+compare work, not an
// in-process function nothing calls. This route IS that endpoint: a thin
// HTTP wrapper so the SKILL actually has something to call.
//
// ── Parameter shape ───────────────────────────────────────────────────────
// { agent_id, field_name } — mirrors GET /admin/agents/recently-enriched's
// own output shape (that route returns field_provenance keyed by field
// name, e.g. "phone"/"about"/"address" — see cross-source-validator.ts's
// FieldName type and computeFieldSpotCheck's own Vollan Gård "about" repro).
// The CURRENT stored value for `field_name` and the agent's homepage
// (COALESCE(agent_knowledge.website, agents.url) — the SAME `homepage_url`
// concept every other call site in this codebase computes) are resolved
// server-side from agent_knowledge, so the SKILL never has to know this
// codebase's DB schema — it just names the agent and the field.
//
// Optional `candidate` (non-blank string, <= 3000 chars): checked INSTEAD of
// the stored value, against the same live pages. Still read-only — nothing
// is written or stored. For testing a proposed correction, or a deliberately
// wrong text as a negative control for the about judge, before any write.
// The response's `candidate_source` is "request" for such a check and
// "stored" otherwise; only "stored" results describe what is on file (the
// weekly spot-check sends no candidate).
//
// FIELD_COLUMN_MAP is a deliberate WHITELIST (not an arbitrary
// `agent_knowledge[field_name]` lookup) — field_name comes straight from an
// external caller's request body, and an unvalidated column name plugged
// into SQL (even parameterized-query-adjacent code like this) is exactly
// the kind of thing that must never be trusted verbatim.
//
// Requires X-Admin-Key header (same requireAdmin pattern as every other
// admin route in this codebase, including this dev-request's own sibling
// admin-phone-context-gate-retro-scan.ts).

import { Router, Request, Response } from "express";
import { getDb } from "../database/init";
import { getDb as getVerticalDb } from "../database/db-factory";
import {
  FIELD_SPOT_CHECK_BUDGET_MS,
  computeFieldSpotCheck,
  type FieldSpotCheckPageKind,
  type FieldSpotCheckResult,
  type FieldSpotCheckVerdict,
} from "../agents/lokal-agent-verifier";
import {
  ABOUT_JUDGE_MAX_CLAIMS,
  judgeAboutAgainstPages,
  judgePageTextFromHtml,
  rereadUnsupportedClaims,
  type AboutJudgeVerdict,
  type AboutRereadVerdict,
} from "../services/about-spot-check-judge";
import { PAGE_BLOCK_MARK, makeClaimChecker, type ClearedClaim } from "../services/about-claim-recheck";
import { DEFAULT_FETCH_TIMEOUT_MS, fetchPage, visibleTextOf } from "../services/fetch-page";
import {
  FIELD_SPOT_CHECK_MAX_EXTRA_PAGES,
  discoverSameSiteLinks,
  isSameSiteUrl,
  fieldSourceValues,
  latestFieldSourceUrl,
  pageHitsClaims,
  rankLinksByClaims,
  rankLinksForContactSearch,
  sameSiteHostKey,
  urlIdentity,
} from "../services/field-spot-check-site-search";
import {
  ABOUT_FACT_MIN_FACTS,
  checkAboutCandidateFactSubstantiated,
  findAboutCandidateFactsAbsentFromSource,
  isAboutCandidateVerbatimInSource,
} from "../services/about-fact-substantiation";
import {
  checkAboutCandidateSubstantiatedBySource,
  type AboutSubstantiationVerdict,
} from "../services/about-source-substantiation";
import { canonicalizeAddressVariants, foldAccentsForComparison } from "../services/contact-normalizer";
import { decodeHtmlEntities } from "../services/search-enrich";
import {
  checkPhoneSubstantiatedBySource,
  normalizePhoneToNationalDigits,
} from "../services/phone-source-write-guard";
import { parseStoredStreetAddress, type ParsedStreetAddress } from "../services/street-address-parse";

const router = Router();

function getAdminKey(): string {
  return process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = getAdminKey();
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  const provided = (req.headers["x-admin-key"] as string) || "";
  if (provided !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return false;
  }
  return true;
}

// normalizePhoneToNationalDigits / checkPhoneSubstantiatedBySource moved to
// ../services/phone-source-write-guard.ts (shared with the enrichment phone
// write guard); re-exported below unchanged for this route and its tests.
export { normalizePhoneToNationalDigits, checkPhoneSubstantiatedBySource };
export { parseStoredStreetAddress, type ParsedStreetAddress };

/** `about`-specific substantiation (W40 false-positive fix, b1). FIRST the
 *  write-guard's own check (checkAboutCandidateSubstantiatedBySource:
 *  verbatim, or >= 70% significant-word overlap); only when that does not
 *  settle it does the fact-level check (about-fact-substantiation.ts —
 *  tolerant of dialectal/paraphrase rewording, strict on locally-corroborated
 *  facts) get a second, extra chance. Before this, the route ran ONLY the
 *  fact-level check, which rejected texts the write-guard accepts (W40:
 *  Aukrust's verbatim meta-description/paragraph, Oceanfood's 88%-overlap
 *  text).
 *
 *  Review fix — the write-guard's two branches are not taken equally:
 *    - verbatim hit -> `match`, unconditionally;
 *    - overlap hit (>= 70% of the candidate's significant words appear
 *      SOMEWHERE on the page) -> `match` only when none of the candidate's
 *      facts (numbers >= 3 digits, proper nouns — the fact-level module's own
 *      definition) is absent from the page entirely. The overlap bar alone
 *      lets a real text with one or two facts swapped pass ("Aukrust Gard og
 *      Urteri ligg i Lom ved foten av Galdhøpiggen (2469 moh) …" on a page
 *      that says "Lomseggen (2068 moh)": 13/15 = 87%), and a stored value
 *      already passed that same write-guard when it was written — so without
 *      this, the spot-check could never catch anything the write path let
 *      through. Oceanfood (88%; "Debio" is on the page in its logo markup)
 *      still matches here.
 *  When the overlap hit is set aside this way, only the fact-level check's
 *  OWN fact-level judgment (>= 2 facts, >= 80% of them corroborated in their
 *  local block) can still accept the text — exactly as the route judged
 *  every about text before the W40 fix. Its "fewer than 2 facts -> fall back
 *  to the write-guard" path is not run then, since it would only re-accept
 *  the overlap hit just set aside (a one-fact swap: "… i Valdres …" for "…
 *  i Hallingdal …"). So: match = verbatim, or overlap with every fact
 *  mentioned on the page, or fact-level. (A swap the fact-level check itself
 *  tolerates — one fact of >= 5 — still passes, as it did before the W40
 *  fix; see the "known limit" test.) PURE. Exported for tests. */
export function checkAboutSpotCheckSubstantiated(
  candidate: string | null | undefined,
  sourceText: string | null | undefined,
): AboutSubstantiationVerdict {
  const guard = checkAboutCandidateSubstantiatedBySource(candidate, sourceText);
  let guardNote = `write-guard check: ${guard.reason}`;
  if (guard.substantiated) {
    if (isAboutCandidateVerbatimInSource(candidate, sourceText)) {
      return { substantiated: true, reason: guardNote };
    }
    const { facts, absent } = findAboutCandidateFactsAbsentFromSource(candidate, sourceText);
    if (absent.length === 0) return { substantiated: true, reason: guardNote };
    guardNote +=
      ` — not accepted on word overlap alone: fact(s) ${absent.join(", ")} appear nowhere on the page`;
    if (facts.length < ABOUT_FACT_MIN_FACTS) {
      return {
        substantiated: false,
        reason: `${guardNote} | fact-level check: not applicable (fewer than ${ABOUT_FACT_MIN_FACTS} facts to corroborate)`,
      };
    }
  }
  const fact = checkAboutCandidateFactSubstantiated(candidate, sourceText);
  if (fact.substantiated) return { substantiated: true, reason: `fact-level check: ${fact.reason}` };
  return {
    substantiated: false,
    reason: `${guardNote} | fact-level check: ${fact.reason}`,
  };
}

// ── about: LLM judge after the deterministic checks ─────────────────────────

/** One page computeFieldSpotCheck fetched (its `onPage` observer). */
export interface SpotCheckFetchedPage {
  url: string;
  kind: FieldSpotCheckPageKind;
  html: string;
}

/** Final about verdict + where it came from. `judge` is "llm" only when the
 *  model actually rendered the verdict; a deterministic match, or a judge
 *  that could not answer, is "deterministic". */
export interface AboutSpotCheckOutcome extends FieldSpotCheckResult {
  judge: "llm" | "deterministic";
  /** The model's unsupported claims (judge "llm" + mismatch), else []. */
  unsupported_claims: string[];
  /** Set when the judge was asked but could not answer (no API key,
   *  timeout, network/HTTP/parse error); null otherwise — so a judge
   *  outage is machine-visible in the weekly report, not silent. */
  judge_failure: "unavailable" | "timeout" | "error" | null;
  /** Claims the first look rejected and the second reading cleared, with the
   *  evidence (recheckRejectedClaims). Absent when no second reading ran. */
  cleared_claims?: ClearedClaim[];
  /** Did the second reading answer? Absent when it was not asked. */
  second_reading?: "answered" | "failed";
}

/** Was the deterministic about failure on PARAPHRASE grounds only? Precisely:
 *  the stored text has at least ABOUT_FACT_MIN_FACTS (2) facts — the
 *  fact-level module's own definition: numbers with >= 3 digits and proper
 *  nouns — and EVERY one of them occurs somewhere on the fetched pages
 *  (raw markup, visible text, or entity-decoded text incl. meta
 *  description; findAboutCandidateFactsAbsentFromSource's lenient
 *  "mentioned at all" test). The deterministic checks then failed only on
 *  wording — word overlap / local corroboration — not on a fact the site
 *  never mentions. A text with a fact missing from every page, or with too
 *  few facts to anchor on, is NOT a paraphrase-only failure. PURE. */
export function isAboutFailureParaphraseOnly(
  about: string | null | undefined,
  pages: readonly SpotCheckFetchedPage[],
): { paraphraseOnly: boolean; facts: string[]; absent: string[] } {
  // Reader-visible text ONLY (meta description + body text, entities
  // decoded). Raw markup is deliberately excluded: a fabricated fact that
  // only occurs in a <script> config, an attribute or a font name must NOT
  // count as "on the page", or a judge outage would downgrade a real
  // mismatch to "unverifiable" (review B1).
  const combined = pages
    .map((p) => `${visibleTextOf(p.html)}\n${judgePageTextFromHtml(p.html)}`)
    .join("\n");
  const { facts, absent } = findAboutCandidateFactsAbsentFromSource(about, combined);
  return { paraphraseOnly: facts.length >= ABOUT_FACT_MIN_FACTS && absent.length === 0, facts, absent };
}

/**
 * The about spot-check's second stage. Called with the deterministic result
 * (checkAboutSpotCheckSubstantiated over root + subpages) and the pages that
 * walk fetched.
 *
 *   - deterministic `match` or `unverifiable` -> returned as-is, the judge
 *     is NOT called (cost control; "unverifiable" already never counts as a
 *     mismatch, and means too little / no page text was available).
 *   - deterministic `mismatch` -> the LLM judge (about-spot-check-judge.ts)
 *     reads the stored text + the fetched pages' text:
 *       supported      -> `match`, reason prefixed "llm_judge:", checked_url /
 *                         matched_page_kind = the page the model named (else
 *                         the root);
 *       not supported  -> `mismatch`, the unsupported claims listed in the
 *                         reason and in `unsupported_claims`;
 *       judge failed   -> (no key / timeout / network / non-200 / unparseable
 *                         or ambiguous reply) the deterministic verdict stands,
 *                         EXCEPT that a paraphrase-only failure
 *                         (isAboutFailureParaphraseOnly) becomes `unverifiable`
 *                         — a likely-false mismatch the judge could not
 *                         confirm is not allowed to count toward the weekly
 *                         auto-pause rate. Any other failure stays `mismatch`.
 *
 * `deps.judge` is a test seam (defaults to judgeAboutAgainstPages). Read-only.
 */
export async function resolveAboutSpotCheck(
  about: string | null | undefined,
  deterministic: FieldSpotCheckResult,
  pages: readonly SpotCheckFetchedPage[],
  deps: { judge?: typeof judgeAboutAgainstPages } = {},
): Promise<AboutSpotCheckOutcome> {
  const base: AboutSpotCheckOutcome = {
    ...deterministic,
    judge: "deterministic",
    unsupported_claims: [],
    judge_failure: null,
  };
  const text = (about ?? "").trim();
  if (deterministic.status !== "mismatch" || !text || pages.length === 0) return base;

  const judgePages = pages.map((p) => ({ url: p.url, text: judgePageTextFromHtml(p.html) }));
  let verdict: AboutJudgeVerdict;
  try {
    verdict = await (deps.judge ?? judgeAboutAgainstPages)({ about: text, pages: judgePages, measurement: true });
  } catch (err: any) {
    verdict = { ok: false, failure: "error", reason: `judge threw: ${String(err?.message || err)}` };
  }

  const detNote = `deterministic: ${deterministic.reason}`;
  if (verdict.ok) {
    if (verdict.supported) {
      const best = verdict.bestPage !== null ? pages[verdict.bestPage] : undefined;
      const page = best ?? pages[0]!;
      return {
        ...base,
        status: "match",
        judge: "llm",
        checked_url: page.url,
        matched_page_kind: page.kind,
        reason:
          `llm_judge: every factual claim is supported by the fetched page text` +
          `${verdict.reason ? ` — ${verdict.reason}` : ""}${verdict.cached ? " (cached verdict)" : ""} | ${detNote}`,
      };
    }
    const claims = verdict.unsupportedClaims;
    return {
      ...base,
      status: "mismatch",
      judge: "llm",
      unsupported_claims: claims,
      reason:
        `llm_judge: not supported by the fetched pages — ` +
        (claims.length > 0 ? `unsupported claim(s): ${claims.map((c) => `"${c}"`).join("; ")}` : "no claim list given") +
        `${verdict.reason ? ` — ${verdict.reason}` : ""} | ${detNote}`,
    };
  }

  const p = isAboutFailureParaphraseOnly(text, pages);
  if (p.paraphraseOnly) {
    return {
      ...base,
      judge_failure: verdict.failure,
      status: "unverifiable",
      reason:
        `LLM judge unavailable (${verdict.failure}: ${verdict.reason}); the deterministic failure is on paraphrase ` +
        `grounds only — all ${p.facts.length} facts (${p.facts.join(", ")}) appear on the fetched pages — ` +
        `so cannot confidently judge, not treated as a mismatch | ${detNote}`,
    };
  }
  return {
    ...base,
    judge_failure: verdict.failure,
    reason:
      `${deterministic.reason} | LLM judge unavailable (${verdict.failure}: ${verdict.reason}); deterministic mismatch kept` +
      (p.absent.length > 0
        ? ` — fact(s) ${p.absent.join(", ")} appear on none of the fetched pages`
        : ` — fewer than ${ABOUT_FACT_MIN_FACTS} facts to anchor a paraphrase judgment`),
  };
}

// ── Measure right: source page + same-site search before a mismatch ─────────
//
// A2A dev-request 2026-11-30-stikkproeve-leser-kildesiden-og-pause-paa-
// ferske-skrivinger, del A. W49: Korslund Gård's about text was written from
// /welcome (its recorded source) and PlanBi's phone number is on a blog post
// on the producer's own domain; the walk read neither, so both became false
// mismatches. Now:
//   1. the field's latest recorded source (field_provenance) is fetched with
//      the walk when it is on the producer's own site (kind "source");
//   2. about: before a judge-confirmed mismatch stands, the claims the judge
//      found unsupported are searched for on further same-site pages linked
//      from the pages already fetched; pages with a lexical hit are added
//      and the judge is asked ONE more time (at most two judge calls);
//   3. phone: before a mismatch stands, the number is searched for on the
//      same kind of further pages (kind "other" on a hit);
//   4. a mismatch carries mismatch_kind (see MismatchKind);
//   5. about (2026-12-22, POST route only): before a judge-confirmed mismatch
//      stands, the rejected claims get a second reading whose evidence is
//      checked in code (recheckRejectedClaims).
// Further pages: at most FIELD_SPOT_CHECK_MAX_EXTRA_PAGES per call, fetched
// only while the call's FIELD_SPOT_CHECK_BUDGET_MS (counted from the start
// of the request's walk) lasts; each through fetchPage (SSRF guard, its own
// timeout capped to what is left). Running out of budget or candidates
// keeps the mismatch (the search is an extra chance, not a precondition).

/** Why a final `mismatch` is one:
 *   not_on_site        — the field's recorded source is on the producer's own
 *                        site, and the value is not found there or on the
 *                        other pages checked;
 *   third_party_source — the recorded source is on another host (not
 *                        fetched for matching): the value came from a third
 *                        party, not the producer's site;
 *   no_source          — no source URL is recorded for the field. */
export type MismatchKind = "not_on_site" | "third_party_source" | "no_source";

export function classifyMismatchKind(sourceUrl: string | null, siteKeys: ReadonlySet<string>): MismatchKind {
  if (!sourceUrl) return "no_source";
  return isSameSiteUrl(sourceUrl, siteKeys) ? "not_on_site" : "third_party_source";
}

let judgeOverride: typeof judgeAboutAgainstPages | null = null;
/** Test seam: replace the about LLM judge for the route (null restores it). */
export function __setFieldSpotCheckJudgeForTesting(fn: typeof judgeAboutAgainstPages | null): void {
  judgeOverride = fn;
}

/** Fetch up to `maxPages` of `links` (in order) while the budget lasts.
 *  A page whose redirect leaves the site is dropped. Every requested URL is
 *  appended to `urlsTried`. `stopWhen` ends the walk early on a hit. */
async function fetchExtraSameSitePages(
  links: ReadonlyArray<{ url: string }>,
  opts: {
    siteKeys: ReadonlySet<string>;
    deadline: number;
    maxPages: number;
    urlsTried: string[];
    stopWhen?: (page: SpotCheckFetchedPage) => boolean;
  },
): Promise<{ pages: SpotCheckFetchedPage[]; notChecked: number; budgetSpent: boolean }> {
  const pages: SpotCheckFetchedPage[] = [];
  const todo = links.slice(0, opts.maxPages);
  for (let i = 0; i < todo.length; i++) {
    const remainingMs = opts.deadline - Date.now();
    if (remainingMs <= 0) return { pages, notChecked: todo.length - i, budgetSpent: true };
    const url = todo[i]!.url;
    const r = await fetchPage(url, {
      userAgent: "Lokal-FieldSpotCheck/1.0",
      timeoutMs: Math.min(DEFAULT_FETCH_TIMEOUT_MS, remainingMs),
    });
    opts.urlsTried.push(url);
    if (!r.ok) continue;
    const finalUrl = r.finalUrl || url;
    if (!isSameSiteUrl(finalUrl, opts.siteKeys)) continue;
    const page: SpotCheckFetchedPage = { url: finalUrl, kind: "other", html: r.html };
    pages.push(page);
    if (opts.stopWhen?.(page)) return { pages, notChecked: 0, budgetSpent: false };
  }
  return { pages, notChecked: 0, budgetSpent: false };
}

function extraSearchNote(fetched: number, notChecked: number, label: string): string {
  return (
    ` | same-site search (${label}): ${fetched} further page(s) fetched` +
    (notChecked > 0 ? `, ${notChecked} not fetched (time budget spent)` : "")
  );
}

/**
 * about, judge-confirmed mismatch: search the unsupported claims on further
 * same-site pages and give the judge ONE more look with the pages that hit.
 * A deterministic match on a hit page settles it without a second call.
 * Returns the outcome unchanged (reason annotated) when nothing hits or the
 * second judge call fails. Exported for tests.
 */
export async function expandAboutMismatch(
  about: string,
  first: AboutSpotCheckOutcome,
  pages: readonly SpotCheckFetchedPage[],
  ctx: {
    siteKeys: ReadonlySet<string>;
    deadline: number;
    judge: typeof judgeAboutAgainstPages;
    maxPages?: number;
    /** Observer: the further pages this search fetched, hit or not. */
    onExtraPages?: (pages: readonly SpotCheckFetchedPage[]) => void;
  },
): Promise<AboutSpotCheckOutcome> {
  const claims = first.unsupported_claims;
  const urlsTried = [...first.urls_tried];
  const exclude = new Set([...urlsTried, ...pages.map((p) => p.url)].map(urlIdentity));
  const links = rankLinksByClaims(discoverSameSiteLinks(pages, ctx.siteKeys, exclude), claims);
  const { pages: extra, notChecked } = await fetchExtraSameSitePages(links, {
    siteKeys: ctx.siteKeys,
    deadline: ctx.deadline,
    maxPages: ctx.maxPages ?? FIELD_SPOT_CHECK_MAX_EXTRA_PAGES,
    urlsTried,
  });
  ctx.onExtraPages?.(extra);
  const hits = extra.filter((p) => pageHitsClaims(judgePageTextFromHtml(p.html), claims));
  const note = extraSearchNote(extra.length, notChecked, `${hits.length} with a claim hit`);
  if (hits.length === 0) return { ...first, urls_tried: urlsTried, reason: `${first.reason}${note}` };

  // A hit page that carries the text outright needs no model.
  for (const p of hits) {
    const v = checkAboutSpotCheckSubstantiated(about, `${p.html}\n${visibleTextOf(p.html)}`);
    if (v.substantiated) {
      return {
        ...first,
        status: "match",
        judge: "deterministic",
        unsupported_claims: [],
        checked_url: p.url,
        matched_page_kind: "other",
        urls_tried: urlsTried,
        reason: `${v.reason}${note}`,
      };
    }
  }

  const all = [...pages, ...hits];
  const judgePages = all.map((p) => ({ url: p.url, text: judgePageTextFromHtml(p.html) }));
  let verdict: AboutJudgeVerdict;
  try {
    verdict = await ctx.judge({ about, pages: judgePages, measurement: true });
  } catch (err: any) {
    verdict = { ok: false, failure: "error", reason: `judge threw: ${String(err?.message || err)}` };
  }
  if (!verdict.ok) {
    return {
      ...first,
      urls_tried: urlsTried,
      reason: `${first.reason}${note}; second judge look failed (${verdict.failure}: ${verdict.reason}) — first verdict kept`,
    };
  }
  if (verdict.supported) {
    // The match needed the further pages: report it as "other", on the page
    // the model named when that is one of them, else the first hit page.
    const best = verdict.bestPage !== null ? all[verdict.bestPage] : undefined;
    const page = best && best.kind === "other" ? best : hits[0]!;
    return {
      ...first,
      status: "match",
      judge: "llm",
      unsupported_claims: [],
      checked_url: page.url,
      matched_page_kind: "other",
      urls_tried: urlsTried,
      reason:
        `llm_judge (second look, with ${hits.length} further same-site page(s)): every factual claim is supported` +
        `${verdict.reason ? ` — ${verdict.reason}` : ""}${note} | first look: ${first.reason}`,
    };
  }
  return {
    ...first,
    unsupported_claims: verdict.unsupportedClaims,
    urls_tried: urlsTried,
    reason:
      `llm_judge (second look, with ${hits.length} further same-site page(s)): not supported — unsupported claim(s): ` +
      `${verdict.unsupportedClaims.map((c) => `"${c}"`).join("; ")}${verdict.reason ? ` — ${verdict.reason}` : ""}${note}` +
      ` | first look: ${first.reason}`,
  };
}

/**
 * about, judge-confirmed mismatch, last step: every rejected claim gets a
 * second reading, and what that reading says is verified in code
 * (about-claim-recheck.ts) before a claim is cleared. Outcome:
 *   - a claim is left                       -> `mismatch`, listing those left;
 *   - second reading failed                 -> the first verdict stands;
 *   - a year in the stored text is on none of the pages -> `mismatch`, even
 *     though the first look did not name it;
 *   - every claim cleared by a verified page quote -> `match`;
 *   - every claim cleared, but at least one because the stored text never
 *     makes it -> "not decided" = `unverifiable`, never `match`: the first
 *     look judged something else than the stored text, so nothing it said
 *     counts for or against it. The same when its claim list was full (it may
 *     be cut) or another fact of the text is on none of the pages.
 * `unverifiable` keeps its existing meaning: never a mismatch, and the weekly
 * report leaves it out of `checked`. judge_failure stays null (it means "the
 * first look could not answer").
 */
export async function recheckRejectedClaims(
  about: string,
  first: AboutSpotCheckOutcome,
  pages: readonly SpotCheckFetchedPage[],
  reread: typeof rereadUnsupportedClaims,
): Promise<AboutSpotCheckOutcome> {
  const claims = first.unsupported_claims;
  const judgePages = pages.map((p) => ({ url: p.url, text: judgePageTextFromHtml(p.html) }));
  let answer: AboutRereadVerdict;
  try {
    answer = await reread({ about, claims, pages: judgePages });
  } catch (err: any) {
    answer = { ok: false, failure: "error", reason: `second reading threw: ${String(err?.message || err)}` };
  }
  if (!answer.ok) {
    return {
      ...first,
      second_reading: "failed",
      reason: `${first.reason} | second reading failed (${answer.failure}: ${answer.reason}) — first verdict kept`,
    };
  }

  const clearClaim = makeClaimChecker(about, pages.map((p) => judgePageTextFromHtml(p.html, PAGE_BLOCK_MARK)));
  const cleared: ClearedClaim[] = [];
  const left: string[] = [];
  claims.forEach((claim, i) => {
    const a = answer.answers[i];
    const c = a ? clearClaim(claim, a) : null;
    if (c) cleared.push(c);
    else left.push(claim);
  });
  const { absent } = isAboutFailureParaphraseOnly(about, pages);
  if (left.length === 0) left.push(...absent.filter((f) => /^(?:1[5-9]|20)\d\d$/.test(f)));

  const clearedNote =
    cleared.length > 0
      ? `cleared: ${cleared.map((c) => `"${c.claim}" (${c.because}${c.quote ? `: "${c.quote}"` : ""})`).join("; ")}`
      : "no claim cleared";
  const common = { ...first, second_reading: "answered" as const, cleared_claims: cleared };
  if (left.length > 0) {
    return {
      ...common,
      unsupported_claims: left,
      reason:
        `llm_judge (second reading): not supported — unsupported claim(s): ${left.map((c) => `"${c}"`).join("; ")}; ` +
        `${clearedNote} | first verdict: ${first.reason}`,
    };
  }

  const undecided =
    cleared.some((c) => c.because === "not_in_stored_text")
      ? "the first look rejected claims the stored text does not make"
      : claims.length >= ABOUT_JUDGE_MAX_CLAIMS
        ? "the first look's claim list was full and may be cut"
        : absent.length > 0
          ? `fact(s) ${absent.join(", ")} appear on none of the fetched pages`
          : null;
  if (undecided) {
    return {
      ...common,
      status: "unverifiable",
      unsupported_claims: [],
      reason: `not decided: ${undecided}; no rejected claim is left; ${clearedNote} | first verdict: ${first.reason}`,
    };
  }
  const page = pages[cleared[0]!.page!]!;
  return {
    ...common,
    status: "match",
    unsupported_claims: [],
    checked_url: page.url,
    matched_page_kind: page.kind,
    reason: `llm_judge (second reading): every rejected claim is quoted on the pages; ${clearedNote} | first verdict: ${first.reason}`,
  };
}

/** phone, mismatch: search the number (normalized national digits, via the
 *  same check as every page) on further same-site pages, contact / job /
 *  blog pages first and shop / catalogue pages last
 *  (rankLinksForContactSearch); the first page carrying it gives `match`
 *  with matched_page_kind "other". Exported for tests. */
export async function expandPhoneMismatch(
  phone: string | null,
  first: AboutSpotCheckOutcome,
  pages: readonly SpotCheckFetchedPage[],
  ctx: { siteKeys: ReadonlySet<string>; deadline: number; maxPages?: number },
): Promise<AboutSpotCheckOutcome> {
  const urlsTried = [...first.urls_tried];
  const exclude = new Set([...urlsTried, ...pages.map((p) => p.url)].map(urlIdentity));
  // Contact / job / blog pages before shop and catalogue pages (AK6: PlanBi's
  // number is only on a blog post linked after ~30 product links).
  const links = rankLinksForContactSearch(discoverSameSiteLinks(pages, ctx.siteKeys, exclude));
  let found: { url: string; reason: string } | null = null;
  const { pages: extra, notChecked } = await fetchExtraSameSitePages(links, {
    siteKeys: ctx.siteKeys,
    deadline: ctx.deadline,
    maxPages: ctx.maxPages ?? FIELD_SPOT_CHECK_MAX_EXTRA_PAGES,
    urlsTried,
    stopWhen: (p) => {
      const v = checkPhoneSubstantiatedBySource(phone, `${p.html}\n${visibleTextOf(p.html)}`);
      if (v.substantiated) found = { url: p.url, reason: v.reason };
      return v.substantiated;
    },
  });
  const note = extraSearchNote(extra.length, notChecked, "phone number");
  const hit = found as { url: string; reason: string } | null;
  if (hit) {
    return {
      ...first,
      status: "match",
      checked_url: hit.url,
      matched_page_kind: "other",
      urls_tried: urlsTried,
      reason: `${hit.reason}${note}`,
    };
  }
  return { ...first, urls_tried: urlsTried, reason: `${first.reason}${note}` };
}

// ── Address (W40 false-positive fix, b4) ─────────────────────────────────────

// Road designations, "<street> <number>" parsing and parseStoredStreetAddress
// moved to ../services/street-address-parse.ts (shared with the enrichment
// write paths' road-designation guard); re-exported here unchanged.

/** Words that, written right before a street name, make it a DIFFERENT
 *  street: "Lille Storgata" is not "Storgata", "Nedre Slottsgate" is not
 *  "Slottsgate" (review fix — the street match only required a non-letter
 *  before the name). Lowercase, as the normalized page text is. A list
 *  rather than "any capitalized word": on a real page the producer's own
 *  name often sits right before the street once tags become spaces
 *  ("Kvestad Sideri Reisetevegen 83"), and rejecting that would bring back
 *  exactly the false mismatches this route was fixed for. */
const STREET_NAME_MODIFIER_WORDS = new Set([
  "lille", "litle", "vesle", "store", "nedre", "øvre", "ovre", "midtre", "indre", "ytre",
  "nordre", "søndre", "sondre", "austre", "østre", "ostre", "vestre", "gamle", "nye",
]);


function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Page text normalized the same way as the stored side: tags -> spaces,
 *  entities decoded, accents folded, lowercased, whitespace collapsed,
 *  veg/vei + house-letter variants canonicalized. PURE. */
function normalizeSourceForAddress(sourceText: string): string {
  return canonicalizeAddressVariants(
    foldAccentsForComparison(decodeHtmlEntities(sourceText.replace(/<[^>]+>/g, " ")))
      .toLowerCase()
      .normalize("NFC")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

// A postal code written DIRECTLY after the street + house number on the page
// (after separators only, optionally "N-"/"NO-"-prefixed): "Lauvdalen 186
// 8360 Bøstad", "Storgata 1, 0150 Oslo", "Reisetevegen 83, N-5776 Nå". A
// longer digit run (phone number) never counts.
const ADJACENT_POSTCODE_RE = /^[\s,.;:|·•/–—-]*(?:no?-\s?)?(\d{4})(?!\d)/;

// ── Postal codes a page gives ANYWHERE (W40 b4 review fix) ──────────────────
//
// When no occurrence of the stored street + number has a postal code right
// after it, the spot-check must still not ignore a DIFFERENT postal code the
// page gives elsewhere (Kvestad: "Reisetevegen 83." in prose, "N-5776 NÅ" in
// the contact block and footer — a stored 5777 is a real data error). These
// helpers find the postal codes a page gives, while keeping the many other
// 4-digit numbers on real producer pages out (measured on the W40 pages:
// "Borgund Chili 2026 Built with WooCommerce", "Publisert 23. august 2011
// Eplemyntekake", "Født 03.06.2020 Sidet", "leverandørnummer er 8651 Hva",
// "© 2024 Saltfjell Reinprodukter").

/** A 4-digit token followed by a capitalized place word, in case-preserved
 *  page text: "8360 Bøstad", "N-5776 NÅ", "Fistervegen 64 4139 FISTER".
 *  Group 1 = optional "N-"/"NO-" prefix, 2 = the code, 3 = the place word.
 *  A 4-digit group glued to more digits (phone "4163 4422") never counts. */
const PAGE_POSTCODE_RE = /(?<![\p{L}\p{N}])((?:NO|N)\s?[-–]\s?)?(\d{4})(?![\p{L}\p{N}])(?![.,:]?\s?\d)[\s,]*(\p{Lu}[\p{L}'-]*)/gu;

/** Text right before a token that marks it as some OTHER number: a P.O. box
 *  ("Postboks 4594 Nydalen"), a copyright line, a phone/org/supplier number,
 *  a clock time ("kl. 1200"), or a preposition/verb that introduces a year
 *  ("i 1998", "sidan 1952", "etablert 1985"). */
const POSTCODE_NOT_AFTER_RE = new RegExp(
  "(?:" +
    "post\\s?boks|boks|pb\\.?|postbox|p\\.?\\s?o\\.?\\s?box|©|\\(c\\)|copyright|" +
    "nummer|nr\\.?|no\\.|tlf\\.?|telefon|mob(?:il)?\\.?|fax|kl\\.?|klokka|klokken|" +
    "(?<![\\p{L}\\p{N}])(?:i|år|året|siden|sidan|sia|fra|frå|in|since|from|innen|før|etter|til|anno|ca\\.?|" +
    "etablert|etablerte|grunnlagt|grunnla|starta|startet|sesong(?:en)?|sommeren|hausten|høsten|våren|vinteren)" +
  ")\\s*(?:er|is)?\\s*[:.]?\\s*$",
  "iu",
);

/** The token is the year of a date ("03.06.2020", glued, no space), the end
 *  of a year range ("2011–2024", "2011 - 2024"), or the second group of a
 *  4+4 digit phone number ("4163 4422", "+47 9758 8479", "Tlf: 41 63 4422").
 *  (A postal code right after a 4-DIGIT house number is skipped too — rare;
 *  every exclusion here can only MISS a page's postal code, never invent one.) */
const DATE_RANGE_OR_PHONE_BEFORE_RE = new RegExp(
  "(?:" +
    "(?<!\\d)\\d{1,2}[./-]|" +
    "(?<!\\d)\\d{4}\\s?[-–—/]\\s?|" +
    "(?<!\\d)\\d{4}\\s?|" +
    "(?<!\\p{L})(?:tlf|telefon|tel|mob(?:il)?|phone|ring|fax)\\.?\\s*(?:nr\\.?)?\\s*:?\\s*(?:\\+\\s?47)?[\\d .]*|" +
    "\\+\\s?\\d{1,3}[\\d .]*" +
  ")$",
  "iu",
);

/** A postal-code label right before the token ("Postnr: 5776", "Postnummer
 *  5776") — a postal code even without a place word after it. */
const POSTCODE_LABEL_BEFORE_RE = /post\s?(?:nr|nummer)\.?\s*:?\s*$/iu;

/** "<street> <house number>" right before the token ("Fistervegen 64 4139
 *  FISTER", "Storgata 1, 2000 Lillestrøm"). */
const STREET_NUMBER_BEFORE_RE = /\p{L}{2,}\.?\s+\d{1,4}\s?[a-hA-H]?\s*[,.;|·–—-]?\s*$/u;

/** Words that follow a 4-digit AMOUNT, not a postal code ("1250 NOK"). */
const POSTCODE_NOT_BEFORE_RE =
  /^(?:nok|kr|kroner|kg|g|gram|stk|liter|l|ml|cl|dl|moh|m|km|mil|kcal|kj|år|timer|min|pers|personer|daa|dekar|mål)$/iu;

/** 1700–2099 are real postal codes (Østfold, Romerike, …) AND the years a
 *  producer page is full of; a token in this range counts as a postal code
 *  only with a strong signal (an "N-" prefix, a street + number or a
 *  postal-code label right before it, or schema.org markup). */
function isYearLikeCode(code: string): boolean {
  const n = Number(code);
  return n >= 1700 && n <= 2099;
}

/** Case-preserved page text for the postal-code scan: script/style/noscript
 *  bodies dropped (JSON-LD is read separately, structurally), tags -> spaces,
 *  entities decoded, accents folded, whitespace collapsed. PURE. */
function pageTextForPostcodes(sourceText: string): string {
  return foldAccentsForComparison(
    decodeHtmlEntities(
      sourceText
        .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
        .replace(/<[^>]+>/g, " "),
    ),
  )
    .normalize("NFC")
    .replace(/\s+/g, " ");
}

/** The postal codes a page gives as part of an address, anywhere on it:
 *  "<code> <Place>" tokens (see PAGE_POSTCODE_RE and the exclusions above),
 *  "Postnr: <code>", and schema.org postalCode in JSON-LD or microdata.
 *  PURE. Exported for tests. */
export function findPagePostalCodes(sourceText: string | null | undefined): Set<string> {
  const found = new Set<string>();
  const src = sourceText ?? "";
  if (!src.trim()) return found;
  for (const m of src.matchAll(/"postalCode"\s*:\s*"\s*(?:no?\s?-\s?)?(\d{4})\s*"/giu)) found.add(m[1]!);
  for (const m of src.matchAll(/itemprop=["']postalCode["'][^>]*>\s*(?:no?\s?-\s?)?(\d{4})\s*</giu)) found.add(m[1]!);
  const text = pageTextForPostcodes(src);
  for (const m of text.matchAll(PAGE_POSTCODE_RE)) {
    const code = m[2]!;
    const before = text.slice(Math.max(0, m.index! - 40), m.index!);
    // An "N-"/"NO-" prefix or a postal-code label is a postal code outright.
    if (m[1] || POSTCODE_LABEL_BEFORE_RE.test(before)) {
      found.add(code);
      continue;
    }
    if (POSTCODE_NOT_AFTER_RE.test(before) || DATE_RANGE_OR_PHONE_BEFORE_RE.test(before)) continue;
    if (POSTCODE_NOT_BEFORE_RE.test(m[3]!)) continue;
    if (isYearLikeCode(code) && !STREET_NUMBER_BEFORE_RE.test(before)) continue;
    found.add(code);
  }
  for (const m of text.matchAll(/post\s?(?:nr|nummer)\.?\s*:?\s*(?:no?\s?-\s?)?(\d{4})(?!\d)/giu)) found.add(m[1]!);
  return found;
}

/** Does the page give the stored postal code anywhere? Either as one of
 *  findPagePostalCodes' codes, or — outside the year-like range, where a
 *  bare token is not ambiguous — as a standalone 4-digit token in the
 *  visible text (not glued to letters or to a longer digit group). PURE. */
function storedPostcodeOnPage(code: string, pageCodes: ReadonlySet<string>, sourceText: string): boolean {
  if (pageCodes.has(code)) return true;
  if (isYearLikeCode(code)) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${code}(?![\\p{L}\\p{N}])(?![.,:]?\\s?\\d)`, "u").test(
    pageTextForPostcodes(sourceText),
  );
}

/** Address-specific substantiation (W40 false-positive fix, b4). The
 *  default text check (>= 70% significant-word overlap) both MISSES real
 *  matches (house numbers under 4 digits never count as significant words,
 *  formatting/label noise counts against the value) and can PASS wrong ones
 *  (a different house number on the same street is invisible to it). This
 *  compares the parts that identify a place instead. The page must have the
 *  stored street name immediately followed by the stored house number
 *  (whole number — "186" never matches "1860" or "186b"); then:
 *    match    = the page gives the SAME postal code right after it; or the
 *               stored value has no postal code; or no occurrence has a
 *               postal code right after it and the stored postal code still
 *               appears elsewhere on the page.
 *    weak match (`weak: true`) = no postal code right after it AND the page
 *               gives no postal code anywhere (e.g. a terms page's
 *               "Vindhella 717, borgundchili@gmail.com"). computeFieldSpotCheck
 *               keeps walking the other pages after a weak match, and a
 *               conflict on any of them outranks it.
 *    mismatch, `conflict: true` = the page gives a DIFFERENT postal code
 *               right after it, or (none right after it) gives one or more
 *               postal codes elsewhere and never the stored one (Kvestad:
 *               "Reisetevegen 83." in prose, "N-5776 NÅ" in the footer vs a
 *               stored 5777) — see findPagePostalCodes.
 *    mismatch = street + number not on the page. If the page still gives
 *               postal code(s) and never the stored one, the mismatch also
 *               carries `postcodeContradiction: true` + `postcodes`: alone it
 *               decides nothing, but computeFieldSpotCheck will not let a
 *               WEAK match on another page become a match over it (a site
 *               that writes "Vindhella 717" on its terms page and "6888
 *               Borgund" only in its root footer does not substantiate a
 *               stored 6889).
 *  An occurrence right after a street-name modifier word ("lille", "nedre",
 *  "søndre", … — STREET_NAME_MODIFIER_WORDS) is a different street and does
 *  not count. A stored value with no street + house number (farm-name-only, or a road
 *  designation like "Fv109, 5776 Nå") cannot be compared structurally and
 *  falls back, unchanged, to the default text check — so "Fv109, 5776 Nå"
 *  against a page saying "Reisetevegen 83, 5776 NÅ" stays a mismatch. PURE.
 *  Exported for tests. */
export function checkAddressSubstantiatedBySource(
  candidate: string | null | undefined,
  sourceText: string | null | undefined,
  opts: { ownName?: string | null } = {},
): FieldSpotCheckVerdict {
  const parsed = parseStoredStreetAddress(candidate, opts.ownName);
  if (!parsed) {
    const fallback = checkAboutCandidateSubstantiatedBySource(candidate, sourceText);
    return {
      substantiated: fallback.substantiated,
      reason: `no street + house number in stored address — text check: ${fallback.reason}`,
    };
  }
  const src = (sourceText ?? "").trim();
  if (!src) {
    return { substantiated: false, reason: "no source text available to verify against — cannot verify, fail-closed" };
  }
  const normSrc = normalizeSourceForAddress(src);
  const streetPattern = parsed.street.split(/\s+/).map(escapeRegExp).join("\\s*");
  const numberVariants = parsed.houseNumber.includes("/")
    ? [parsed.houseNumber, ...parsed.houseNumber.split("/")]
    : [parsed.houseNumber];
  // Whole house number only: "186" never matches "1860" or "186b", and a
  // bare number never matches one the page writes with a separate house
  // letter ("20 B" — letters a-h only, so the preposition "i" in "… 717 i
  // Borgund" is not mistaken for one). "20b" matches "20b" and "20 b".
  const numberPattern = numberVariants
    .map((n) => {
      const m = /^(\d+)([a-zæøå]?)$/.exec(n);
      if (!m) return `${escapeRegExp(n)}(?![\\p{L}\\p{N}])`;
      return m[2]
        ? `${m[1]}\\s?${m[2]}(?![\\p{L}\\p{N}])`
        : `${m[1]}(?![\\p{L}\\p{N}])(?!\\s[a-h](?![\\p{L}\\p{N}]))`;
    })
    .join("|");
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${streetPattern}\\s*,?\\s*(?:${numberPattern})`, "gu");
  const label = `${parsed.street} ${parsed.houseNumber}`;
  let found = 0;
  const conflicting = new Set<string>();
  for (const m of normSrc.matchAll(re)) {
    // "lille storgata 5" is another street than a stored "storgata 5".
    const wordBefore = /(\p{L}+)\s*$/u.exec(normSrc.slice(Math.max(0, m.index! - 16), m.index!))?.[1];
    if (wordBefore && STREET_NAME_MODIFIER_WORDS.has(wordBefore)) continue;
    found++;
    const after = normSrc.slice(m.index! + m[0].length, m.index! + m[0].length + 40);
    const pc = ADJACENT_POSTCODE_RE.exec(after)?.[1] ?? null;
    if (pc === null) continue;
    if (parsed.postcode === null || pc === parsed.postcode) {
      return {
        substantiated: true,
        reason: `address match: street + house number "${label}" with postal code ${pc} found on page`,
      };
    }
    conflicting.add(pc);
  }
  if (found === 0) {
    // Not on this page — but the page may still give a postal code, which a
    // WEAK match on another page must not be allowed to ignore (review fix:
    // root footer "Borgund Chili · 6888 Borgund", terms page "Vindhella 717,
    // post@…", stored 6889 — the site gives a postal code and never the
    // stored one). computeFieldSpotCheck weighs this flag across pages.
    if (parsed.postcode !== null) {
      const pageCodes = findPagePostalCodes(src);
      if (pageCodes.size > 0 && !storedPostcodeOnPage(parsed.postcode, pageCodes, src)) {
        const codes = [...pageCodes].sort();
        return {
          substantiated: false,
          postcodeContradiction: true,
          postcodes: codes,
          reason:
            `address mismatch: street + house number "${label}" not found on page, ` +
            `and the page gives postal code ${codes.join(", ")} and never the stored ${parsed.postcode}`,
        };
      }
    }
    return {
      substantiated: false,
      reason: `address mismatch: street + house number "${label}" not found on page`,
    };
  }
  if (conflicting.size > 0) {
    return {
      substantiated: false,
      conflict: true,
      reason:
        `address mismatch: "${label}" found on page but only with a different postal code ` +
        `(${[...conflicting].join(", ")}; stored ${parsed.postcode})`,
    };
  }
  // No occurrence has a postal code right after it: look at the whole page.
  if (parsed.postcode === null) {
    return {
      substantiated: true,
      reason: `address match: street + house number "${label}" found on page (stored value has no postal code)`,
    };
  }
  const pageCodes = findPagePostalCodes(src);
  if (storedPostcodeOnPage(parsed.postcode, pageCodes, src)) {
    return {
      substantiated: true,
      reason:
        `address match: street + house number "${label}" found on page, ` +
        `and the stored postal code ${parsed.postcode} elsewhere on it`,
    };
  }
  pageCodes.delete(parsed.postcode);
  if (pageCodes.size > 0) {
    return {
      substantiated: false,
      conflict: true,
      reason:
        `address mismatch: "${label}" found on page, but the page gives postal code ` +
        `${[...pageCodes].join(", ")} and never the stored ${parsed.postcode}`,
    };
  }
  return {
    substantiated: true,
    weak: true,
    reason:
      `address match: street + house number "${label}" found on page ` +
      `(page gives no postal code anywhere; stored ${parsed.postcode})`,
  };
}

/** Whitelisted spot-checkable fields -> their agent_knowledge column. Only
 *  fields this codebase actually tracks per-field provenance for (see
 *  cross-source-validator.ts's FieldName union plus "about", the field
 *  computeFieldSpotCheck's own Vollan Gård repro exercises) are exposed —
 *  never an arbitrary caller-supplied column name. */
const FIELD_COLUMN_MAP: Readonly<Record<string, string>> = Object.freeze({
  phone: "phone",
  address: "address",
  about: "about",
});

interface AgentRow {
  url: string | null;
  name: string;
}

interface KnowledgeRow {
  website: string | null;
  phone: string | null;
  address: string | null;
  about: string | null;
  field_provenance?: string | null;
}

/** field_provenance keys to read per field: RFB writes the field name;
 *  dental writes its own column names (telefon / adresse / om_oss). */
const PROVENANCE_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  phone: ["phone", "telefon"],
  address: ["address", "adresse"],
  about: ["about", "om_oss"],
});

function parseProvenance(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * address / phone: does field_provenance (what the enrichment jobs record)
 * have an entry for the stored value?
 *   "for_value"     — an entry records this value;
 *   "not_for_value" — the field has entries, none recording this value;
 *   "none"          — no entry for the field: the value was not written by a
 *                     job that records its source (e.g. the catalogue import).
 * null for about. Informational only: the verdict does not depend on it. The
 * weekly report can count values without an entry separately. Phone numbers
 * are compared as national digits, addresses as the address check reads them.
 */
export type ValueProvenance = "for_value" | "not_for_value" | "none";

export function valueProvenance(
  fieldName: SpotCheckFieldName,
  storedValue: string | null,
  provenance: Record<string, unknown> | null,
): ValueProvenance | null {
  if (fieldName === "about") return null;
  const values = fieldSourceValues(provenance, PROVENANCE_KEYS[fieldName]!);
  if (values.length === 0) return "none";
  const norm = (v: string): string =>
    (fieldName === "phone" ? normalizePhoneToNationalDigits(v) : null) ?? normalizeSourceForAddress(v);
  return storedValue && values.some((v) => v !== null && norm(v) === norm(storedValue)) ? "for_value" : "not_for_value";
}

export type SpotCheckFieldName = "phone" | "address" | "about";

/** Input of spotCheckStoredField: everything the route resolves from the DB. */
export interface SpotCheckStoredFieldInput {
  fieldName: SpotCheckFieldName;
  /** The value judged (the stored one, or the route's `candidate`). */
  fieldValue: string | null;
  /** The value on file (picks the field's source record in field_provenance). */
  storedValue: string | null;
  rootUrl: string;
  ownName: string;
  provenance: Record<string, unknown> | null;
  /** about LLM judge; defaults to the route's (test-seam aware) judge. */
  judge?: typeof judgeAboutAgainstPages;
  /** about second reading of rejected claims (recheckRejectedClaims). Opt-in:
   *  only POST /admin/field-spot-check passes it. The stock count does not —
   *  its judge-call cap counts at most two calls per check. */
  reread?: typeof rereadUnsupportedClaims;
}

export interface SpotCheckStoredFieldOutput {
  result: AboutSpotCheckOutcome;
  mismatchKind: MismatchKind | null;
  sourceUrl: string | null;
}

/** The judge POST /admin/field-spot-check uses (honours the test seam). */
export function currentFieldSpotCheckJudge(): typeof judgeAboutAgainstPages {
  return judgeOverride ?? judgeAboutAgainstPages;
}

/**
 * The field spot-check itself (fetch + compare + about judge + same-site
 * search + mismatch_kind), shared by POST /admin/field-spot-check and the
 * read-only stock count (services/rfb-stock-field-check.ts). Writes nothing.
 */
export async function spotCheckStoredField(input: SpotCheckStoredFieldInput): Promise<SpotCheckStoredFieldOutput> {
  const { fieldName, fieldValue, rootUrl } = input;

  // Per-field judgment of the stored value against each fetched page:
  //   about   — write-guard check first, fact-level check
  //             (about-fact-substantiation.ts, dev-request
  //             2026-09-24-stikkproeve-undersider-og-faktanivaa-about Del B)
  //             as an extra chance (checkAboutSpotCheckSubstantiated);
  //             a deterministic mismatch then goes to the LLM judge
  //             (resolveAboutSpotCheck, about-spot-check-judge.ts).
  //   phone   — normalized 8-digit national number (#933).
  //   address — street name + house number + postal code
  //             (checkAddressSubstantiatedBySource), the producer's own
  //             name stripped from the front of the stored value.
  // W40 false-positive fix: 12 of 14 W40 "mismatches" were this route
  // judging/fetching wrongly, not bad data — see each function's comment.
  const ownName = input.ownName;
  const substantiate =
    fieldName === "about"
      ? checkAboutSpotCheckSubstantiated
      : fieldName === "phone"
        ? checkPhoneSubstantiatedBySource
        : fieldName === "address"
          ? (candidate: string | null | undefined, sourceText: string | null | undefined) =>
              checkAddressSubstantiatedBySource(candidate, sourceText, { ownName })
          : undefined; // unreachable today (FIELD_COLUMN_MAP whitelist) — computeFieldSpotCheck's default
  // The field's latest recorded source (field_provenance). Fetched with
  // the walk only when it is on the producer's own site; an off-site
  // source is never fetched (it only sets mismatch_kind).
  const startedAt = Date.now();
  const deadline = startedAt + FIELD_SPOT_CHECK_BUDGET_MS;
  const storedValue = input.storedValue;
  const sourceUrl = latestFieldSourceUrl(
    input.provenance,
    PROVENANCE_KEYS[fieldName] ?? [fieldName],
    storedValue,
  );
  const siteKeys = new Set<string>();
  const rootKey = sameSiteHostKey(rootUrl);
  if (rootKey) siteKeys.add(rootKey);
  const sourceOnSite = sourceUrl !== null && isSameSiteUrl(sourceUrl, siteKeys);

  // Keep the pages the walk fetched: the about LLM judge reuses them, and
  // the same-site search discovers further links on them.
  const fetchedPages: SpotCheckFetchedPage[] = [];
  const deterministic = await computeFieldSpotCheck(
    {
      field_value: fieldValue,
      root_url: rootUrl,
      extraPages: sourceOnSite ? [{ url: sourceUrl!, kind: "source" }] : [],
    },
    { substantiate, onPage: (p) => fetchedPages.push(p) },
  );
  // A root that redirected to another host (apex -> other domain) makes
  // that host the producer's site too, as the subpage walk already treats it.
  const rootPage = fetchedPages.find((p) => p.kind === "root");
  const finalRootKey = rootPage ? sameSiteHostKey(rootPage.url) : null;
  if (finalRootKey) siteKeys.add(finalRootKey);

  const judge = input.judge ?? currentFieldSpotCheckJudge();
  let result: AboutSpotCheckOutcome =
    fieldName === "about"
      ? await resolveAboutSpotCheck(fieldValue, deterministic, fetchedPages, { judge })
      : { ...deterministic, judge: "deterministic", unsupported_claims: [], judge_failure: null };
  if (result.status === "mismatch" && fetchedPages.length > 0) {
    if (fieldName === "about" && result.judge === "llm" && result.unsupported_claims.length > 0) {
      const about = String(fieldValue ?? "").trim();
      const extraPages: SpotCheckFetchedPage[] = [];
      result = await expandAboutMismatch(about, result, fetchedPages, {
        siteKeys, deadline, judge, onExtraPages: (p) => extraPages.push(...p),
      });
      if (result.status === "mismatch" && input.reread) {
        result = await recheckRejectedClaims(about, result, [...fetchedPages, ...extraPages], input.reread);
      }
    } else if (fieldName === "phone") {
      result = await expandPhoneMismatch(fieldValue, result, fetchedPages, { siteKeys, deadline });
    }
  }
  const mismatchKind: MismatchKind | null =
    result.status === "mismatch" ? classifyMismatchKind(sourceUrl, siteKeys) : null;
  return { result, mismatchKind, sourceUrl };
}

router.post("/", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const body = (req.body ?? {}) as { agent_id?: unknown; field_name?: unknown; candidate?: unknown };
  const agentId = typeof body.agent_id === "string" ? body.agent_id.trim() : "";
  const fieldName = typeof body.field_name === "string" ? body.field_name.trim() : "";
  // Optional `candidate`: check this value instead of the stored one (still
  // read-only — nothing is written). Lets an operator test a proposed
  // correction, or a deliberately wrong text as a negative control for the
  // about judge, against the producer's live pages before any write.
  if (
    body.candidate !== undefined &&
    (typeof body.candidate !== "string" || !body.candidate.trim() || body.candidate.length > 3000)
  ) {
    res.status(400).json({ success: false, error: "candidate must be a non-blank string of at most 3000 characters" });
    return;
  }
  const candidateOverride = typeof body.candidate === "string" ? body.candidate : null;

  if (!agentId) {
    res.status(400).json({ success: false, error: "agent_id (string) is required" });
    return;
  }
  if (!fieldName) {
    res.status(400).json({ success: false, error: "field_name (string) is required" });
    return;
  }
  // hasOwnProperty.call (not a plain `FIELD_COLUMN_MAP[fieldName]` index)
  // so an inherited Object.prototype property name ("constructor",
  // "toString", "hasOwnProperty", "__proto__") can never pass this
  // whitelist check via prototype-chain lookup.
  const column = Object.prototype.hasOwnProperty.call(FIELD_COLUMN_MAP, fieldName)
    ? FIELD_COLUMN_MAP[fieldName]
    : undefined;
  if (!column) {
    res.status(400).json({
      success: false,
      error: `unsupported field_name "${fieldName}" — supported: ${Object.keys(FIELD_COLUMN_MAP).join(", ")}`,
    });
    return;
  }

  try {
    const db = getDb();

    let agent = db.prepare(`SELECT url AS url, name AS name FROM agents WHERE id = ?`).get(agentId) as
      | AgentRow
      | undefined;
    let knowledge: KnowledgeRow | undefined;
    let homepageSource = "agent_knowledge.website and agents.url both blank";

    if (agent) {
      knowledge = db
        .prepare(`SELECT website AS website, phone AS phone, address AS address, about AS about, field_provenance AS field_provenance FROM agent_knowledge WHERE agent_id = ?`)
        .get(agentId) as KnowledgeRow | undefined;
    } else {
      // dev-request 2026-09-28-dental-field-spot-check-404-endepunkt-mangler:
      // dental clinics live in dental_agents (separate dental DB), not
      // agents. Only reached when the RFB lookup found nothing, so RFB
      // behaviour is unchanged. Column mapping: hjemmeside -> website,
      // telefon -> phone, adresse -> address, om_oss -> about. Read-only.
      let dental: { navn: string; hjemmeside: string | null; telefon: string | null; adresse: string | null; om_oss: string | null; field_provenance: string | null } | undefined;
      try {
        dental = getVerticalDb("dental")
          .prepare(`SELECT navn AS navn, hjemmeside AS hjemmeside, telefon AS telefon, adresse AS adresse, om_oss AS om_oss, field_provenance AS field_provenance FROM dental_agents WHERE id = ?`)
          .get(agentId) as typeof dental;
      } catch (err) {
        console.warn(`[field-spot-check] dental lookup failed for ${agentId}:`, (err as Error)?.message);
        dental = undefined; // dental DB unavailable -> treat as not found
      }
      if (dental) {
        agent = { url: null, name: dental.navn };
        knowledge = { website: dental.hjemmeside, phone: dental.telefon, address: dental.adresse, about: dental.om_oss, field_provenance: dental.field_provenance };
        homepageSource = "dental_agents.hjemmeside blank";
      }
    }
    if (!agent) {
      res.status(404).json({ success: false, error: `agent not found: ${agentId}` });
      return;
    }

    const rootUrl = (knowledge?.website && knowledge.website.trim()) || (agent.url && agent.url.trim()) || null;
    if (!rootUrl) {
      res.status(400).json({
        success: false,
        error: `no homepage_url on file for this agent (${homepageSource}) — cannot spot-check`,
      });
      return;
    }

    const fieldValue = candidateOverride ?? (knowledge as any)?.[column] ?? null;
    const provenance = parseProvenance(knowledge?.field_provenance);
    const { result, mismatchKind, sourceUrl } = await spotCheckStoredField({
      fieldName: fieldName as SpotCheckFieldName,
      fieldValue,
      storedValue: (knowledge as any)?.[column] ?? null,
      rootUrl,
      ownName: agent.name,
      provenance,
      reread: rereadUnsupportedClaims,
    });

    res.json({
      success: true,
      agent_id: agentId,
      field_name: fieldName,
      field_value: fieldValue,
      // "request" when the caller supplied `candidate`, else "stored".
      candidate_source: candidateOverride !== null ? "request" : "stored",
      root_url: rootUrl,
      status: result.status,
      checked_url: result.checked_url,
      urls_tried: result.urls_tried,
      reason: result.reason,
      // On a match, else null: "root" (homepage) | "about_contact" (om/
      // kontakt-type subpage) | "terms_privacy" (salgsvilkår/personvern) |
      // "source" (the field's recorded source page) | "other" (any other
      // same-site page — the claims/phone search). Lets the weekly report
      // tell these matches apart.
      matched_page_kind: result.matched_page_kind ?? null,
      // On a mismatch, else null: "not_on_site" | "third_party_source" |
      // "no_source" (see MismatchKind).
      mismatch_kind: mismatchKind,
      // The field's latest recorded source URL (field_provenance), or null.
      source_url: sourceUrl,
      // phone/address: does field_provenance record the STORED value?
      // "for_value" | "not_for_value" | "none" (see valueProvenance); null
      // for about. Does not affect `status`.
      value_provenance: valueProvenance(fieldName as SpotCheckFieldName, (knowledge as any)?.[column] ?? null, provenance),
      // "llm" when the about LLM judge rendered the verdict, else
      // "deterministic" (every phone/address check; about matches and
      // judge-unavailable fallbacks).
      judge: result.judge,
      // about + judge "llm" + mismatch: the claims the pages do not support.
      unsupported_claims: result.unsupported_claims,
      // about only: "unavailable" | "timeout" | "error" when the judge was
      // asked but could not answer; null otherwise.
      judge_failure: result.judge_failure,
      // about: second reading of the rejected claims — "answered" | "failed",
      // null when it was not asked — and the claims it cleared, each with the
      // verified page quote or the fact that the stored text never makes it.
      second_reading: result.second_reading ?? null,
      cleared_claims: (result.cleared_claims ?? []).map((c) => ({ claim: c.claim, because: c.because, quote: c.quote })),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

export default router;
