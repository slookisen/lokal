/**
 * experience-content-judge.ts — dev-request 2026-07-12-experiences-
 * enrichment-supply-and-aggregator-hygiene, item 5 ("wrong_content_rate
 * holdout"), slice claimed 2026-08-07T05:56Z.
 *
 * Makes charters/experiences-enrichment.yaml's `wrong_content_rate`
 * guardrail (status: not_computable_yet, threshold 0.02, since 2026-06-17)
 * actually computable: sample enriched `experiences` rows and grade the
 * written description/category/price against the page they were actually
 * enriched from.
 *
 * FIX (2026-08-25, wrong_content_rate = 0.25 root-cause): this module used to
 * re-fetch `experiences.evidence_url` and treat it as "the live source page
 * it was enriched from" — that is exactly the claim `applyExperienceContent`'s
 * own doc comment (src/services/experience-store.ts) warns is false:
 * `evidence_url` is DISCOVERY-time provenance, written ONCE at
 * createExperience() from the ORIGINAL harvest row and never updated again by
 * either the twice-daily content-refresh writer or a richer re-harvest merge.
 * The page actually used to WRITE a field's current value is recorded
 * PER-FIELD in `content_field_evidence` (JSON: field -> source URL), stamped
 * by applyExperienceContent on every write. The two can point at completely
 * different pages — a row harvested from one listing, then enriched months
 * later from its real homepage — and comparing the enriched fields against
 * the wrong (stale, discovery-time) page produces exactly the false-mismatch
 * pattern the 2026-08-25 holdout run (0.25, 12x threshold) hit: e.g. an
 * experience's stored content re-graded against a completely unrelated page
 * that happens to be the ORIGINAL discovery source, not the enrichment
 * source. `resolveHoldoutEvidenceUrl()` below fixes this by preferring the
 * per-field `content_field_evidence` URL for whichever judged field actually
 * carries one (description, then category, then price_from — the fields
 * content-refresh writes and this judge grades), falling back to the legacy
 * `evidence_url` only when NO field carries genuine per-field provenance
 * (rows written before content_field_evidence existed). A row with neither is
 * excluded from the holdout pool entirely (see sampleEnrichedExperiencesFor
 * Holdout) rather than graded against a citation known to be untrustworthy.
 *
 * Two pieces:
 *   - sampleEnrichedExperiencesForHoldout(db, n): pure-ish DB read, the
 *     candidate pool for the holdout.
 *   - judgeExperienceContentMatch(row, pageText): the fail-closed LLM judge.
 *     Mirrors judgeGardssalgAboutCandidate's EXACT sentinel/fail-closed
 *     contract (src/routes/opplevelser.ts, ~line 11178) — direct fetch to
 *     https://api.anthropic.com/v1/messages, ANTHROPIC_API_KEY from env,
 *     model claude-haiku-4-5, NEVER throws.
 *
 * IMPORTANT deviation from a plain boolean "approved" verdict (unlike
 * judgeGardssalgAboutCandidate): this judge's caller (POST /admin/
 * experiences-wrong-content-rate) needs to tell a genuinely-rendered
 * MISMATCH verdict apart from "the judge itself failed to produce a
 * trustworthy opinion" (missing key / network error / non-200 / unparseable
 * JSON / ambiguous verdict text) — the dev-request's own design section is
 * explicit that BOTH judge failure and fetchPage() failure must exclude the
 * row from BOTH numerator and denominator ("unresolved", never silently
 * counted as a match, and — just as important for an honest rate — never
 * silently counted as a mismatch either, since a judge outage is not a
 * content-quality signal). A bare boolean cannot distinguish "LLM said
 * MISMATCH" from "LLM call itself failed", so this module returns a
 * discriminated union: `{ ok: true, verdict, reasoning }` on a genuine
 * rendered verdict, `{ ok: false, reasoning }` on any failure. `ok: false`
 * IS the fail-closed sentinel — the function still never throws and never
 * fabricates a verdict on doubt, exactly the same discipline as
 * judgeGardssalgAboutCandidate, just surfaced through a shape the caller can
 * route to "unresolved" instead of misreading as a match.
 */

import type Database from "better-sqlite3";
import { parseContentFieldEvidence, PUBLISH_GATE_SQL } from "./experience-store";
import { fetchPage, visibleTextOf, type FetchPageOptions } from "./fetch-page";
import { summarizeAbout } from "./search-enrich";
import { describeJudgeHttpError } from "./judge-error-body";
// Reused, not reinvented (dev-request 2026-09-14-opplevagent-falske-
// karantener-doede-sider-gjenopprett, spec item 1): the SAME hostname-list
// "parked domain" classification dental_agents.hjemmeside cleanup already
// uses (KNOWN_PARKING_HOSTNAMES). See judgeExperienceEvidencePage() below.
import { classifyHjemmeside } from "./dental-hjemmeside-classifier";

export interface HoldoutExperienceRow {
  id: string;
  title: string;
  description: string | null;
  category: string | null;
  price_band: string | null;
  price_from: number | null;
  // Legacy discovery-time citation — see the module header. Never fetched
  // directly by the caller any more; resolveHoldoutEvidenceUrl() below is the
  // only sanctioned way to turn a row into a URL to check content against.
  // Nullable despite the SQL below still filtering NOT NULL rows in the
  // common case: content_field_evidence-only rows (no legacy evidence_url at
  // all) are now also eligible, so the type must not lie about that.
  evidence_url: string | null;
  content_field_evidence: string | null;
}

// Judged fields, in priority order, that content-refresh actually writes and
// this holdout actually grades (title is never touched by content-refresh —
// see applyExperienceContent — so it has no per-field evidence entry and is
// deliberately not in this list). The first field that carries a genuine
// (non-sentinel) per-field source URL wins; in the overwhelming common case
// all fields written by the SAME content-refresh pass share one URL anyway,
// so the choice among them rarely matters — this only breaks ties when a
// row's fields were filled by different passes over time.
const HOLDOUT_JUDGED_FIELDS = ["description", "category", "price_from"] as const;

/**
 * Resolve the actual page a holdout row's graded content should be checked
 * against. Prefers the PER-FIELD provenance in `content_field_evidence`
 * (stamped by applyExperienceContent at write time — the true "what page did
 * this field's value come from") over the row's `evidence_url` column, which
 * is DISCOVERY-time provenance frozen at insert and never updated by
 * enrichment (see module header). Falls back to `evidence_url` only when NO
 * judged field carries genuine per-field provenance at all (older rows
 * written before content_field_evidence existed) — never silently prefers
 * the known-untrustworthy column when a trustworthy one is available.
 * Returns null when there is truly nothing fetchable to check against (no
 * per-field evidence AND no evidence_url) — the caller must treat that as
 * unresolved, never fabricate a comparison.
 *
 * FIX (2026-08-25 review round 2): a per-field provenance value is rejected
 * by SHAPE (must look like an http(s) URL), not by enumerating known
 * sentinel constants. An enumerated check missed a real, actively-written
 * third sentinel (`generated:katalogfelt-llm`, the LLM description-backfill
 * endpoint's provenance marker) and would silently miss any FUTURE sentinel
 * too. It also threw on a non-string field value (`src.trim is not a
 * function`) since the outer JSON-shape guard in parseContentFieldEvidence
 * doesn't type-check each value — one malformed row anywhere in the holdout
 * pool crashed the entire endpoint. The `typeof`/regex guard below rejects
 * both classes of bad input the same way a plain string field is rejected:
 * fall through to the next judged field, then to legacy evidence_url, then
 * null — never throw, never fabricate a comparison against garbage.
 */
export function resolveHoldoutEvidenceUrl(row: HoldoutExperienceRow): string | null {
  const evidence = parseContentFieldEvidence(row.content_field_evidence);
  for (const field of HOLDOUT_JUDGED_FIELDS) {
    const src = evidence[field];
    if (typeof src !== "string") continue;
    const trimmed = src.trim();
    if (!/^https?:\/\//i.test(trimmed)) continue;
    return trimmed;
  }
  const legacy = row.evidence_url?.trim();
  return legacy || null;
}

// Pool cap for the initial SQL read — avoids ORDER BY RANDOM() on a
// potentially large table (per the dev-request's own design note). The pool
// is read most-recently-updated-first, then shuffled in JS and sliced to the
// caller's requested `n`.
const HOLDOUT_POOL_CAP = 500;

/**
 * Selects up to `n` rows from `experiences` eligible for the wrong_content_
 * rate holdout: enrichment_state='enriched' AND content_source='provider_
 * site' AND (evidence_url IS NOT NULL OR content_field_evidence IS NOT
 * NULL) — the SQL-level pass admits either citation source, then the pool is
 * filtered (in JS) to rows resolveHoldoutEvidenceUrl() can actually resolve
 * to a real, non-sentinel URL — a row with no genuinely-checkable citation at
 * all carries no signal for the holdout and must not be sampled into it (see
 * resolveHoldoutEvidenceUrl's doc comment). Read-only — a single SELECT, zero
 * writes. `n` is used as-is (the caller — the admin route — is responsible
 * for clamping the requested sample_size to its own cap before calling
 * this).
 */
export function sampleEnrichedExperiencesForHoldout(
  db: Database.Database,
  n: number,
): HoldoutExperienceRow[] {
  const safeN = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  if (safeN <= 0) return [];

  const rawPool = db
    .prepare(
      `SELECT id, title, description, category, price_band, price_from,
              evidence_url, content_field_evidence
         FROM experiences
        WHERE enrichment_state = 'enriched'
          AND content_source = 'provider_site'
          AND (evidence_url IS NOT NULL OR content_field_evidence IS NOT NULL)
        ORDER BY updated_at DESC
        LIMIT ?`,
    )
    .all(HOLDOUT_POOL_CAP) as HoldoutExperienceRow[];

  const pool = rawPool.filter((row) => resolveHoldoutEvidenceUrl(row) !== null);

  // Fisher-Yates shuffle in JS — the pool is already capped by the SQL LIMIT
  // above, so this never touches more than HOLDOUT_POOL_CAP rows.
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }

  return pool.slice(0, Math.min(safeN, pool.length));
}

export interface PublishedHoldoutPool {
  rows: HoldoutExperienceRow[];
  considered: number; // published-gate rows examined (pool, capped at HOLDOUT_POOL_CAP)
  checkable: number; // of those, how many resolveHoldoutEvidenceUrl() actually resolves for
}

/**
 * Selects up to `n` rows from the rows that ACTUALLY PASS PUBLISH_GATE_SQL —
 * the same predicate /discover, the detail page, and getPublishedExperience
 * ById()/BySlug() use to decide what is genuinely served to the public.
 *
 * dev-request 2026-08-25-wcr-holdout-pool-dekker-ikke-publisert-flate: a
 * 2026-08-25 production measurement found sampleEnrichedExperiencesForHoldout
 * (above) — filtered to enrichment_state='enriched' AND content_source=
 * 'provider_site' — essentially NEVER returns a row that is actually
 * published: of the catalog's 558 published experiences, almost none were
 * filled by the enrichment pass; most are harvest-filled. So the wrong_
 * content_rate guardrail's `published` stratum always came back sample_size:
 * 0 — the holdout measured the internal enriched-but-unpublished backlog,
 * never what real users/agents are actually served. Unlike its sibling, this
 * function does NOT filter on enrichment_state/content_source at all — it
 * pulls straight from PUBLISH_GATE_SQL, because the point of THIS pool is to
 * measure what is SERVED, not what the enrichment pass has touched.
 *
 * Published rows can lack `content_field_evidence` (harvest-filled, never
 * touched by applyExperienceContent) — resolveHoldoutEvidenceUrl()'s fallback
 * to the legacy `evidence_url` column covers most of those. Rows with
 * NEITHER are still honestly excluded from `rows` (same discipline as the
 * sibling sampler — no fabricated comparison against garbage), but silently
 * dropping them here would let a pool where e.g. 90% of published rows carry
 * no checkable citation at all read as "measured green" once the pool is
 * mostly filtered away. `considered` (rows the publish gate actually admits,
 * pool-capped) vs `checkable` (of those, how many resolveHoldoutEvidenceUrl()
 * resolves for) lets the caller report that exclusion rate honestly instead
 * of it disappearing into an empty-looking `rows` array.
 */
export function samplePublishedExperiencesForHoldout(
  db: Database.Database,
  n: number,
): PublishedHoldoutPool {
  const safeN = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  if (safeN <= 0) return { rows: [], considered: 0, checkable: 0 };

  const rawPool = db
    .prepare(
      `SELECT e.id, e.title, e.description, e.category, e.price_band, e.price_from,
              e.evidence_url, e.content_field_evidence
         FROM experiences e
         LEFT JOIN experience_providers p ON p.id = e.provider_id
        WHERE ${PUBLISH_GATE_SQL}
        ORDER BY e.updated_at DESC
        LIMIT ?`,
    )
    .all(HOLDOUT_POOL_CAP) as HoldoutExperienceRow[];

  const pool = rawPool.filter((row) => resolveHoldoutEvidenceUrl(row) !== null);

  // Same Fisher-Yates shuffle as sampleEnrichedExperiencesForHoldout above —
  // the pool is already capped by the SQL LIMIT, so this never touches more
  // than HOLDOUT_POOL_CAP rows.
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }

  return {
    rows: pool.slice(0, Math.min(safeN, pool.length)),
    considered: rawPool.length,
    checkable: pool.length,
  };
}

export type ExperienceContentJudgeVerdict =
  | { ok: true; verdict: "MATCH" | "MISMATCH"; reasoning: string }
  | {
      ok: false;
      reasoning: string;
      /**
       * Set ONLY when no model answer was obtained (missing API key, network
       * error, non-2xx response, unreadable response JSON or envelope). Absent
       * when the model did answer but the verdict token was ambiguous. A caller
       * must not stamp a row as "checked" on an infra failure (an empty API
       * credit once quarantined and stamped every new row as checked).
       */
      infraFailure?: true;
    };

const JUDGE_MATCH_TOKEN = "MATCH";
const JUDGE_MISMATCH_TOKEN = "MISMATCH";
// Same cap style as GARDSSALG_JUDGE_CANDIDATE_CHAR_CAP
// (src/routes/opplevelser.ts) — bounds LLM spend per row. The WCR route
// prepends the page's labeled meta-description block (see its doc comment)
// BEFORE the visible text, so this combined-text cap can only ever truncate
// the visible-text tail — the meta content is never silently cut away.
const JUDGE_PAGE_TEXT_CHAR_CAP = 4000;

/**
 * Fail-closed LLM judge: does the written experience content (title/
 * description/category/price) plausibly match what the live evidence_url
 * page actually says? Same never-throw/fail-closed contract as
 * judgeGardssalgAboutCandidate — missing ANTHROPIC_API_KEY, network failure,
 * non-200, unparseable JSON, or an ambiguous/unexpected verdict token all
 * resolve to `{ ok: false }`, NEVER a thrown error and NEVER a fabricated
 * MATCH/MISMATCH verdict on doubt.
 */
export async function judgeExperienceContentMatch(
  row: HoldoutExperienceRow,
  pageText: string,
): Promise<ExperienceContentJudgeVerdict> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { ok: false, reasoning: "ANTHROPIC_API_KEY mangler — avvist fail-closed", infraFailure: true };
  }

  const cappedPageText = (pageText || "").slice(0, JUDGE_PAGE_TEXT_CHAR_CAP);
  const priceLine =
    row.price_band || row.price_from != null
      ? `Prisklasse: ${row.price_band ?? "ukjent"}${row.price_from != null ? `, fra ${row.price_from} kr` : ""}`
      : "Prisklasse: (ikke satt)";

  const prompt = `Du er en kvalitetsdommer som sjekker om innhold skrevet om en opplevelse faktisk stemmer med kildesiden det ble hentet fra. Under er (1) innholdet som er lagret i databasen for opplevelsen "${row.title}", og (2) tekst fra kildesiden (evidence_url) innholdet skal være hentet fra. Kildeteksten kan innledes med sidens egen meta-beskrivelse (merket «Sidens meta-beskrivelse:») etterfulgt av synlig sidetekst — meta-beskrivelsen er fullverdig sideinnhold og en vanlig primærkilde for lagrede beskrivelser, så innhold som stemmer med den regnes som å stemme med kilden.

Lagret innhold:
Tittel: ${row.title}
Beskrivelse: ${row.description ?? "(ingen)"}
Kategori: ${row.category ?? "(ingen)"}
${priceLine}

Tekst fra kildesiden:
${cappedPageText}

Vurder om det lagrede innholdet plausibelt stemmer overens med kildesiden — samme tilbyder/aktivitet, ikke åpenbart hentet fra feil side eller fabrikkert. Dette er IKKE en kvalitetsvurdering av hvor godt teksten er skrevet, kun om innholdet faktisk stemmer med kilden.

Svar med EKSAKT ett av disse to ordene alene på første linje, etterfulgt av en kort norsk begrunnelse på én setning på neste linje:
${JUDGE_MATCH_TOKEN}
<kort begrunnelse>

eller

${JUDGE_MISMATCH_TOKEN}
<kort begrunnelse>

Ved minste tvil, svar ${JUDGE_MISMATCH_TOKEN}.`;

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 200,
        messages: [{ role: "user", content: prompt }],
      }),
    });
  } catch {
    return { ok: false, reasoning: "nettverksfeil under dommer-kall — avvist fail-closed", infraFailure: true }; // never fabricate
  }

  if (!response.ok) {
    return { ok: false, reasoning: `dommer-API svarte status ${await describeJudgeHttpError("judgeExperienceContent", response)} — avvist fail-closed`, infraFailure: true };
  }

  let result: any;
  try {
    result = await response.json();
  } catch {
    return { ok: false, reasoning: "ikke-parsbar JSON fra dommer-API — avvist fail-closed", infraFailure: true };
  }

  const contentArr = Array.isArray(result?.content) ? result.content : [];
  const text = contentArr.find((c: any) => c?.type === "text")?.text;
  if (typeof text !== "string") {
    return { ok: false, reasoning: "uventet svarformat fra dommer-API — avvist fail-closed", infraFailure: true };
  }

  const lines = text.trim().split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  const verdictToken = (lines[0] || "").toUpperCase();
  const reasoning = lines.slice(1).join(" ").trim();

  // Only the EXACT token approves either verdict. Anything else — garbage, a
  // token merely CONTAINING one of the two words inside a longer sentence,
  // an empty response — is fail-closed (ok: false), never a guessed verdict.
  if (verdictToken === JUDGE_MATCH_TOKEN) {
    return { ok: true, verdict: "MATCH", reasoning: reasoning || "vurdert som treff av LLM-dommer" };
  }
  if (verdictToken === JUDGE_MISMATCH_TOKEN) {
    return { ok: true, verdict: "MISMATCH", reasoning: reasoning || "vurdert som avvik av LLM-dommer" };
  }
  return { ok: false, reasoning: "uventet/tvetydig dommersvar — avvist fail-closed" };
}

/**
 * FIX (2026-09-14, dev-request 2026-09-14-opplevagent-falske-karantener-
 * doede-sider-gjenopprett): root cause of the 2026-09-13 mass-apply's false
 * quarantines. Both callers of judgeExperienceContentMatch that re-check an
 * EXISTING row's evidence_url (POST /admin/experiences-content-judge-sweep
 * and, before this fix, nowhere else re-judges existing rows) used to fetch
 * the page and, on ANY successful fetch — including a page that is DEAD in
 * substance but not in HTTP terms (a lapsed domain now serving a registrar's
 * parking lander, HTTP 200) — hand the page straight to the LLM judge, whose
 * own prompt says "ved minste tvil, svar MISMATCH". A parking lander's text
 * has nothing to do with the stored experience, so the judge reliably (and,
 * per its own fail-closed contract, "correctly" given what it was shown)
 * answered MISMATCH — a content-quality verdict about a page that carries NO
 * content-quality signal at all. A hard fetch failure (4xx/5xx/timeout/DNS)
 * was already routed to `unresolved` by both callers' own fetchPage()-result
 * check (fetchPage() never throws — see fetch-page.ts), so that half of the
 * bug was actually a pre-existing UNRESOLVED path, not a MISMATCH path; this
 * function still classifies it explicitly (`evidence_page_dead`) so BOTH
 * halves of the fix live in the SAME place with the SAME machine-readable
 * reason-code contract, and so a future caller cannot reintroduce the parked-
 * page half by fetching+judging inline again the way the sweep used to.
 *
 * This is the ONE place a caller should go from "I have a row and an
 * evidence_url" to "I have a verdict" from now on — it owns fetch, the two
 * unresolved classifications, and the LLM call, in that order, and NEVER
 * calls the LLM for a dead or parked page (stated acceptance criterion —
 * saves judge budget, not just correctness). A live page with genuinely
 * wrong content still reaches the LLM and can still come back MISMATCH
 * exactly as before — this function changes NOTHING about that path.
 *
 * Parked-page detection reuses classifyHjemmeside() (dental-hjemmeside-
 * classifier.ts) UNCHANGED — same KNOWN_PARKING_HOSTNAMES list, same
 * hostname-suffix match — checked against BOTH the requested evidenceUrl and
 * fetchPage()'s post-redirect finalUrl, since the common real-world shape is
 * a lapsed producer domain whose DNS/redirect now lands on the registrar's
 * own parking domain (finalUrl) rather than the evidence_url's own hostname
 * literally being a parking host.
 *
 * `pageText` is returned on every non-dead outcome (parked included is
 * `null`, since there is no genuine page content to hand back) so a caller
 * that also needs the raw page text for something unrelated to the judge
 * verdict (the sweep's boilerplate-description check) does not have to
 * fetch the same URL twice.
 *
 * `currentSummary` is `summarizeAbout(fetchResult.html)` — the extractive
 * summary (meta-description-first, capped ~300 chars) a content-refresh
 * writer would store for this page — computed from the html already in
 * scope, no re-fetch; `null` for the dead/parked/empty-url branches.
 * Informational only: the content-judge sweep's boilerplate-description
 * nulling does NOT compare against it (a description equal to the page's
 * meta summary is the owner's own genuine text); it nulls only a full copy
 * of `pageText`.
 */
export type EvidencePageUnresolvedReason = "evidence_page_dead" | "evidence_page_parked" | "judge_failed";

export type EvidenceJudgeOutcome =
  | { verdict: "MATCH" | "MISMATCH"; reason: string; pageText: string; currentSummary: string | null }
  | {
      verdict: "unresolved";
      reason: string;
      unresolvedReason: EvidencePageUnresolvedReason;
      /** Set only when `unresolvedReason` is judge_failed and the judge got no model answer (see ExperienceContentJudgeVerdict.infraFailure). */
      infraFailure?: true;
      pageText: string | null;
      currentSummary: string | null;
    };

export async function judgeExperienceEvidencePage(
  row: HoldoutExperienceRow,
  evidenceUrl: string,
  fetchOpts: FetchPageOptions,
): Promise<EvidenceJudgeOutcome> {
  const trimmed = (evidenceUrl || "").trim();
  if (!trimmed) {
    // Row selection at every call site guarantees evidence_url IS NOT NULL,
    // but never trust a stored value to be non-blank sight-unseen — an empty
    // STRING (distinct from NULL) must fail closed exactly like a genuine
    // dead page, never silently skip the row or crash the caller. Filed
    // under `evidence_page_dead`: there is nothing fetchable either way.
    return {
      verdict: "unresolved",
      reason: "evidence_url er en tom streng — ingenting å hente, avvist fail-closed",
      unresolvedReason: "evidence_page_dead",
      pageText: null,
      currentSummary: null,
    };
  }

  const fetchResult = await fetchPage(trimmed, fetchOpts);
  if (!fetchResult.ok) {
    return {
      verdict: "unresolved",
      reason: `henting av evidensside feilet: ${fetchResult.reason} (${fetchResult.detail})`,
      unresolvedReason: "evidence_page_dead",
      pageText: null,
      currentSummary: null,
    };
  }

  return judgeFetchedEvidencePage(row, trimmed, fetchResult.html, fetchResult.finalUrl);
}

/**
 * The post-fetch half of judgeExperienceEvidencePage() above, factored out
 * (dev-request 2026-08-14-fetch-vegg-headless-fallback, slice R1) so a caller
 * that already HAS the page content from a different fetch path — POST
 * /admin/experiences-rejected-rejudge renders the evidence page headless via
 * the render-worker instead of fetchPage() — runs the EXACT same parked-
 * domain classification and LLM judge, never a second copy of either.
 * judgeExperienceEvidencePage() itself delegates here unchanged, so its
 * behaviour is byte-for-byte what it was before the split.
 *
 * Contract: `html`/`finalUrl` come from a SUCCESSFUL fetch — the caller owns
 * the dead-page (fetch failure / HTTP >= 400) classification, since only the
 * caller knows its own fetch mechanism's failure shape. `requestedUrl` is the
 * (already trimmed) URL that was asked for; BOTH it and `finalUrl` are
 * checked against classifyHjemmeside()'s parking-host list, same as before.
 * Never throws (judgeExperienceContentMatch is never-throw).
 */
export async function judgeFetchedEvidencePage(
  row: HoldoutExperienceRow,
  requestedUrl: string,
  html: string,
  finalUrl: string,
): Promise<EvidenceJudgeOutcome> {
  const parkedByRequestedUrl = classifyHjemmeside(requestedUrl).reason === "parked";
  const parkedByFinalUrl = classifyHjemmeside(finalUrl).reason === "parked";
  if (parkedByRequestedUrl || parkedByFinalUrl) {
    return {
      verdict: "unresolved",
      reason: `evidenssiden er en parkert domeneside (${finalUrl})`,
      unresolvedReason: "evidence_page_parked",
      pageText: null,
      currentSummary: null,
    };
  }

  const pageText = visibleTextOf(html);
  const currentSummary = summarizeAbout(html);
  const judged = await judgeExperienceContentMatch(row, pageText);
  if (!judged.ok) {
    return { verdict: "unresolved", reason: judged.reasoning, unresolvedReason: "judge_failed", ...(judged.infraFailure ? { infraFailure: true as const } : {}), pageText, currentSummary };
  }
  return { verdict: judged.verdict, reason: judged.reasoning, pageText, currentSummary };
}
