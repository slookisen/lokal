// ─── RFB stock count: old «om oss» texts and phone numbers (read-only) ──────
//
// A2A dev-request 2026-11-30-rfb-gammelt-lager-om-oss-og-telefon-repareres,
// spec points 1 and 3 (AK1). The real deviations in the W49 spot-check were
// OLD values, and no job goes through that stock. This job counts it: it runs
// the existing field spot-check (spotCheckStoredField — the code behind
// POST /admin/field-spot-check) over
//   about  — stored text with NO recorded source, an undated source, or a
//            latest source before 2026-10-05;
//   phone  — stored number whose latest source is before 2026-08-11, or whose
//            only recorded source type is google_places,
// and stores the outcome per profile and field in rfb_stock_field_checks
// (match | mismatch + mismatch_kind | unverifiable).
//
// "Latest source" is picked exactly as the spot-check sample's fresh/stock
// marking picks it (latestFieldSourceRecord with requireSourceUrl:false —
// routes/recently-enriched-sample.ts computeFieldFreshness): the record for
// the stored value wins, then the latest fetched_at.
//
// READ-ONLY towards profiles: it never writes agents, agent_knowledge, any
// audit/revision table or anything else but its own table. Owner-claimed
// profiles are counted like the rest (nothing is written to them). RFB only:
// producers, no umbrella agents, vertical rfb — the dod-bulk population plus
// the verifier's RFB scope (dental and Opplevagent live elsewhere).
//
// Caps per run: at most STOCK_FIELD_CHECK_MAX_ITEMS_PER_RUN profile-fields,
// at most STOCK_FIELD_CHECK_MAX_JUDGE_CALLS_PER_RUN about-judge calls (an
// about check can ask the judge twice, so a check only starts while two calls
// are left), and STOCK_FIELD_CHECK_MAX_RUNTIME_MS. Judge failures: an outage
// ("unavailable", or JUDGE_FAILURE_STREAK_HALT timeout/error failures in a
// row) stops the about checks for the run and stores nothing for those
// items, so an outage never lands in the count; a timeout/error on single
// items (no page text, an ambiguous answer, a 4xx on one prompt) is stored as
// unverifiable with the judge's reason, so it cannot stall later runs. Only a
// real judge answer (result.judge === "llm") proves the judge is up: it
// releases the held failures and breaks the streak. Deterministic about
// results (the judge was never asked) are stored but neither release nor
// reset, and held failures left at the end of a run are stored only if the
// judge answered at least once in that run (else retried next night). Rows
// already counted for the same stored value are skipped (resume); a changed
// value is a candidate again.

import { randomUUID } from "crypto";
import { getDb } from "../database/init";
import {
  currentFieldSpotCheckJudge,
  spotCheckStoredField,
  type SpotCheckStoredFieldOutput,
} from "../routes/admin-field-spot-check";
import { fieldSourceTypes, latestFieldSourceRecord } from "./field-spot-check-site-search";
import { getJobLastCompletedAt, markJobCompleted } from "./boot-job-gate";
import { isRfbEnrichmentNightlyEnabled } from "./rfb-enrichment-nightly";
import { stockValueHash, summarizeAboutRepair, type AboutRepairSummary } from "./rfb-stock-about-repair";

export const STOCK_FIELD_CHECK_JOB = "rfb-stock-field-check";
/** about: a latest source before this is "old". */
export const STOCK_ABOUT_SOURCE_CUTOFF = "2026-10-05T00:00:00Z";
/** phone: a latest source before this is "old". */
export const STOCK_PHONE_SOURCE_CUTOFF = "2026-08-11T00:00:00Z";
export const STOCK_FIELD_CHECK_MAX_ITEMS_PER_RUN = 120;
export const STOCK_FIELD_CHECK_MAX_JUDGE_CALLS_PER_RUN = 150;
export const STOCK_FIELD_CHECK_MAX_RUNTIME_MS = 25 * 60_000;
/** Night slot (UTC) for the tick: after the nightly enrichment (00–01Z). */
export const STOCK_FIELD_CHECK_HOURS_UTC: readonly number[] = [3, 4];
export const STOCK_FIELD_CHECK_MIN_HOURS_BETWEEN_RUNS = 20;
/** An about check may ask the judge this many times (first look + second look). */
const MAX_JUDGE_CALLS_PER_ABOUT_CHECK = 2;
/** This many about judge failures (timeout/error) in a row = an outage. */
export const JUDGE_FAILURE_STREAK_HALT = 3;

export type StockField = "about" | "phone";
export type StockSelectionReason = "no_source" | "undated_source" | "old_source" | "places_only";
export type StockOutcome = "match" | "mismatch" | "unverifiable";

export const RFB_STOCK_POPULATION_SQL =
  `a.role = 'producer' AND a.umbrella_type IS NULL AND COALESCE(a.vertical_id, 'rfb') = 'rfb'`;

/**
 * Why a stored value is in the stock to count, or null when it is not (blank,
 * or freshly sourced). PURE.
 *   about: no source record -> no_source; record without a date ->
 *          undated_source; latest dated before 2026-10-05 -> old_source.
 *   phone: every recorded source type is google_places -> places_only;
 *          latest dated before 2026-08-11 -> old_source. A phone with no
 *          (dated) source is not in the spec's phone criteria and is left out.
 */
export function classifyStockCandidate(
  field: StockField,
  storedValue: string | null | undefined,
  provenance: Record<string, unknown> | null,
): { reason: StockSelectionReason; source_date: string | null; source_url: string | null } | null {
  if (typeof storedValue !== "string" || !storedValue.trim()) return null;
  const rec = latestFieldSourceRecord(provenance, [field], storedValue, { requireSourceUrl: false });
  const sourceDate = rec?.fetched_at ?? null;
  const sourceUrl = rec?.source_url ?? null;
  const at = sourceDate ? Date.parse(sourceDate) : NaN;
  if (field === "about") {
    if (!rec) return { reason: "no_source", source_date: null, source_url: null };
    if (!Number.isFinite(at)) return { reason: "undated_source", source_date: null, source_url: sourceUrl };
    if (at < Date.parse(STOCK_ABOUT_SOURCE_CUTOFF)) return { reason: "old_source", source_date: sourceDate, source_url: sourceUrl };
    return null;
  }
  const types = fieldSourceTypes(provenance, ["phone"]);
  if (types.length > 0 && types.every((t) => t.toLowerCase() === "google_places")) {
    return { reason: "places_only", source_date: sourceDate, source_url: sourceUrl };
  }
  if (Number.isFinite(at) && at < Date.parse(STOCK_PHONE_SOURCE_CUTOFF)) {
    return { reason: "old_source", source_date: sourceDate, source_url: sourceUrl };
  }
  return null;
}

/** sha256 of the trimmed value (one definition, shared with the nightly repair). */
export { stockValueHash };

export interface StockCandidate {
  agent_id: string;
  name: string;
  field: StockField;
  reason: StockSelectionReason;
  value: string;
  value_hash: string;
  root_url: string | null;
  provenance: Record<string, unknown> | null;
  source_date: string | null;
  source_url: string | null;
  /** A row for this agent+field with the same value_hash already exists. */
  counted: boolean;
}

function parseProvenance(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Every stock candidate (about and phone), ordered by agent id then field. Read-only. */
export function listStockCandidates(db: any): StockCandidate[] {
  const rows = db
    .prepare(
      `SELECT a.id AS agent_id, a.name AS name, a.url AS url, k.website AS website,
              k.about AS about, k.phone AS phone, k.field_provenance AS field_provenance
         FROM agents a
         JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE ${RFB_STOCK_POPULATION_SQL}
        ORDER BY a.id ASC`,
    )
    .all() as Array<{
      agent_id: string; name: string; url: string | null; website: string | null;
      about: string | null; phone: string | null; field_provenance: string | null;
    }>;
  const counted = new Set<string>(
    (db.prepare(`SELECT agent_id, field_name, value_hash FROM rfb_stock_field_checks`).all() as Array<{
      agent_id: string; field_name: string; value_hash: string;
    }>).map((r) => `${r.agent_id}\u0000${r.field_name}\u0000${r.value_hash}`),
  );
  const out: StockCandidate[] = [];
  for (const r of rows) {
    const provenance = parseProvenance(r.field_provenance);
    const rootUrl = (r.website && r.website.trim()) || (r.url && r.url.trim()) || null;
    for (const field of ["about", "phone"] as const) {
      const value = r[field];
      const sel = classifyStockCandidate(field, value, provenance);
      if (!sel || typeof value !== "string") continue;
      const hash = stockValueHash(value);
      out.push({
        agent_id: r.agent_id,
        name: r.name,
        field,
        reason: sel.reason,
        value,
        value_hash: hash,
        root_url: rootUrl,
        provenance,
        source_date: sel.source_date,
        source_url: sel.source_url,
        counted: counted.has(`${r.agent_id}\u0000${field}\u0000${hash}`),
      });
    }
  }
  return out;
}

export interface StockFieldCheckReport {
  run_id: string;
  dry_run: boolean;
  started_at: string;
  finished_at: string;
  candidates_total: number;
  already_counted: number;
  remaining_before: number;
  limit: number;
  judge_cap: number;
  judge_calls: number;
  /** dry run: the items the next run would take, in order. */
  selected: Array<{ agent_id: string; field: StockField; reason: StockSelectionReason }>;
  checked: number;
  stored: { match: number; mismatch: number; unverifiable: number };
  /** about items left for a later run because the judge budget / judge was out. */
  about_deferred: number;
  stopped_reason: "limit" | "runtime" | null;
  about_halted_reason: "judge_cap" | "judge_unavailable" | "judge_failure_streak" | null;
  /** about items whose judge failed on that item (timeout/error), stored as unverifiable. */
  about_judge_item_failures: number;
  errors: number;
  remaining_after: number;
}

export interface StockFieldCheckDeps {
  check?: (input: Parameters<typeof spotCheckStoredField>[0]) => Promise<SpotCheckStoredFieldOutput>;
  judge?: ReturnType<typeof currentFieldSpotCheckJudge>;
  nowMs?: () => number;
}

let running = false;
export function isStockFieldCheckRunning(): boolean {
  return running;
}

/**
 * One batch. dryRun: lists the next items, checks and stores nothing.
 * Otherwise checks up to `limit` uncounted items (capped by the per-run
 * constants) and upserts one row each into rfb_stock_field_checks.
 */
export async function runStockFieldCheckBatch(
  opts: { dryRun: boolean; limit?: number; judgeCap?: number; db?: any } = { dryRun: true },
  deps: StockFieldCheckDeps = {},
): Promise<StockFieldCheckReport> {
  const db = opts.db ?? getDb();
  const nowMs = deps.nowMs ?? Date.now;
  const startedMs = nowMs();
  const limit = Math.max(
    1,
    Math.min(STOCK_FIELD_CHECK_MAX_ITEMS_PER_RUN, Math.floor(opts.limit ?? STOCK_FIELD_CHECK_MAX_ITEMS_PER_RUN) || 1),
  );
  const judgeCap = Math.max(
    0,
    Math.min(STOCK_FIELD_CHECK_MAX_JUDGE_CALLS_PER_RUN, Math.floor(opts.judgeCap ?? STOCK_FIELD_CHECK_MAX_JUDGE_CALLS_PER_RUN)),
  );
  const candidates = listStockCandidates(db);
  const pending = candidates.filter((c) => !c.counted);
  const report: StockFieldCheckReport = {
    run_id: `stock-field-check-${new Date(startedMs).toISOString().replace(/[:.]/g, "")}-${randomUUID().slice(0, 6)}`,
    dry_run: opts.dryRun,
    started_at: new Date(startedMs).toISOString(),
    finished_at: "",
    candidates_total: candidates.length,
    already_counted: candidates.length - pending.length,
    remaining_before: pending.length,
    limit,
    judge_cap: judgeCap,
    judge_calls: 0,
    selected: [],
    checked: 0,
    stored: { match: 0, mismatch: 0, unverifiable: 0 },
    about_deferred: 0,
    stopped_reason: null,
    about_halted_reason: null,
    about_judge_item_failures: 0,
    errors: 0,
    remaining_after: pending.length,
  };

  if (opts.dryRun) {
    report.selected = pending.slice(0, limit).map((c) => ({ agent_id: c.agent_id, field: c.field, reason: c.reason }));
    report.finished_at = new Date(nowMs()).toISOString();
    return report;
  }
  if (running) throw new Error("stock field check already running");
  running = true;
  try {
    const check = deps.check ?? spotCheckStoredField;
    const baseJudge = deps.judge ?? currentFieldSpotCheckJudge();
    const countingJudge: typeof baseJudge = async (input) => {
      report.judge_calls++;
      return baseJudge(input);
    };
    const upsert = db.prepare(
      `INSERT INTO rfb_stock_field_checks
         (agent_id, field_name, selection_reason, outcome, mismatch_kind, judge, value_hash,
          source_date, source_url, checked_url, matched_page_kind, reason, run_id, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, field_name) DO UPDATE SET
         selection_reason = excluded.selection_reason, outcome = excluded.outcome,
         mismatch_kind = excluded.mismatch_kind, judge = excluded.judge, value_hash = excluded.value_hash,
         source_date = excluded.source_date, source_url = excluded.source_url,
         checked_url = excluded.checked_url, matched_page_kind = excluded.matched_page_kind,
         reason = excluded.reason, run_id = excluded.run_id, checked_at = excluded.checked_at,
         repair_status = NULL, repair_reason = NULL, repair_attempted_at = NULL,
         repair_attempts = 0, repaired_at = NULL, repair_run_id = NULL`,
    );
    const store = (
      c: StockCandidate,
      outcome: StockOutcome,
      extra: { mismatch_kind?: string | null; judge?: string | null; checked_url?: string | null; matched_page_kind?: string | null; reason: string },
    ): void => {
      upsert.run(
        c.agent_id, c.field, c.reason, outcome, extra.mismatch_kind ?? null, extra.judge ?? null, c.value_hash,
        c.source_date, c.source_url, extra.checked_url ?? null, extra.matched_page_kind ?? null,
        extra.reason.slice(0, 2000), report.run_id, new Date(nowMs()).toISOString(),
      );
      report.stored[outcome]++;
    };

    const heldJudgeFailures: Array<{ c: StockCandidate; reason: string }> = [];
    /** A real LLM judge answer arrived in this run (the judge is up). */
    let judgeAnsweredThisRun = false;
    const releaseHeldJudgeFailures = (): void => {
      for (const h of heldJudgeFailures.splice(0)) {
        report.checked++;
        report.about_judge_item_failures++;
        store(h.c, "unverifiable", { judge: "deterministic", reason: `judge failed on this item: ${h.reason}` });
      }
    };

    for (const c of pending) {
      if (report.checked + heldJudgeFailures.length >= limit) { report.stopped_reason = "limit"; break; }
      if (nowMs() - startedMs >= STOCK_FIELD_CHECK_MAX_RUNTIME_MS) { report.stopped_reason = "runtime"; break; }
      if (c.field === "about") {
        if (report.about_halted_reason) { report.about_deferred++; continue; }
        if (report.judge_calls + MAX_JUDGE_CALLS_PER_ABOUT_CHECK > judgeCap) {
          report.about_halted_reason = "judge_cap";
          report.about_deferred++;
          continue;
        }
      }
      report.checked++;
      if (!c.root_url) {
        store(c, "unverifiable", { reason: "no homepage_url on file (agent_knowledge.website and agents.url both blank)" });
        continue;
      }
      try {
        const { result, mismatchKind } = await check({
          fieldName: c.field,
          fieldValue: c.value,
          storedValue: c.value,
          rootUrl: c.root_url,
          ownName: c.name,
          provenance: c.provenance,
          judge: countingJudge,
        });
        if (c.field === "about" && result.judge_failure) {
          if (result.judge_failure === "unavailable") {
            // Outage (no API key): store nothing, stop the about checks.
            report.checked--;
            report.about_halted_reason = "judge_unavailable";
            report.about_deferred++;
            continue;
          }
          // timeout / error: may be this item only (no page text, an
          // ambiguous answer, a 4xx on one prompt) or an outage. Hold the
          // item; a later REAL judge answer (judge === "llm") releases the
          // held ones as unverifiable. Deterministic results in between do
          // not break the streak: JUDGE_FAILURE_STREAK_HALT failures without
          // a judge answer between them is an outage (held items dropped,
          // nothing stored).
          report.checked--;
          heldJudgeFailures.push({ c, reason: String(result.reason ?? "") });
          if (heldJudgeFailures.length >= JUDGE_FAILURE_STREAK_HALT) {
            report.about_halted_reason = "judge_failure_streak";
            report.about_deferred += heldJudgeFailures.length;
            heldJudgeFailures.length = 0;
          }
          continue;
        }
        if (c.field === "about" && result.judge === "llm") {
          judgeAnsweredThisRun = true;
          releaseHeldJudgeFailures();
        }
        store(c, result.status as StockOutcome, {
          mismatch_kind: mismatchKind,
          judge: result.judge,
          checked_url: result.checked_url ?? null,
          matched_page_kind: result.matched_page_kind ?? null,
          reason: String(result.reason ?? ""),
        });
      } catch (err: any) {
        report.errors++;
        store(c, "unverifiable", { reason: `spot-check error: ${String(err?.message || err)}` });
      }
    }
    // Fewer than JUDGE_FAILURE_STREAK_HALT failures at the end of the run:
    // per-item failures, counted so the same item cannot stall later runs —
    // but only when the judge answered at least once this run. Without any
    // judge answer they may be an outage: store nothing, retry next night.
    if (judgeAnsweredThisRun) releaseHeldJudgeFailures();
    else {
      report.about_deferred += heldJudgeFailures.length;
      heldJudgeFailures.length = 0;
    }
  } finally {
    running = false;
  }
  report.remaining_after = listStockCandidates(db).filter((c) => !c.counted).length;
  report.finished_at = new Date(nowMs()).toISOString();
  return report;
}

export interface StockFieldSummary {
  candidates: number;
  counted: number;
  remaining: number;
  remaining_by_reason: Record<string, number>;
  outcomes: {
    match: number;
    mismatch: { total: number; by_kind: Record<string, number> };
    unverifiable: number;
  };
  /** Stored rows whose value has changed since or that are no longer candidates. */
  rows_not_current: number;
}

/** Counts per field × outcome × mismatch kind, and what is left. Read-only. */
export function summarizeStockFieldChecks(db: any = getDb()): {
  fields: Record<StockField, StockFieldSummary>;
  last_checked_at: string | null;
  /** Spec point 4 (AK2): the nightly content step's repair of `about` mismatches. */
  about_repair: AboutRepairSummary;
} {
  const candidates = listStockCandidates(db);
  const currentKeys = new Set(candidates.map((c) => `${c.agent_id}\u0000${c.field}\u0000${c.value_hash}`));
  const rows = db
    .prepare(`SELECT agent_id, field_name, outcome, mismatch_kind, value_hash, checked_at FROM rfb_stock_field_checks`)
    .all() as Array<{ agent_id: string; field_name: StockField; outcome: StockOutcome; mismatch_kind: string | null; value_hash: string; checked_at: string }>;
  const empty = (): StockFieldSummary => ({
    candidates: 0, counted: 0, remaining: 0, remaining_by_reason: {},
    outcomes: { match: 0, mismatch: { total: 0, by_kind: {} }, unverifiable: 0 },
    rows_not_current: 0,
  });
  const fields: Record<StockField, StockFieldSummary> = { about: empty(), phone: empty() };
  for (const c of candidates) {
    const f = fields[c.field];
    f.candidates++;
    if (c.counted) f.counted++;
    else {
      f.remaining++;
      f.remaining_by_reason[c.reason] = (f.remaining_by_reason[c.reason] ?? 0) + 1;
    }
  }
  let last: string | null = null;
  for (const r of rows) {
    const f = fields[r.field_name];
    if (!f) continue;
    if (!currentKeys.has(`${r.agent_id}\u0000${r.field_name}\u0000${r.value_hash}`)) f.rows_not_current++;
    if (r.outcome === "mismatch") {
      f.outcomes.mismatch.total++;
      const kind = r.mismatch_kind ?? "unknown";
      f.outcomes.mismatch.by_kind[kind] = (f.outcomes.mismatch.by_kind[kind] ?? 0) + 1;
    } else if (r.outcome === "match") f.outcomes.match++;
    else f.outcomes.unverifiable++;
    if (!last || r.checked_at > last) last = r.checked_at;
  }
  return { fields, last_checked_at: last, about_repair: summarizeAboutRepair(db) };
}

/** Is the night tick due? PURE. */
export function isStockFieldCheckDue(now: Date, lastCompletedAt: Date | null): boolean {
  if (!STOCK_FIELD_CHECK_HOURS_UTC.includes(now.getUTCHours())) return false;
  if (!lastCompletedAt) return true;
  return now.getTime() - lastCompletedAt.getTime() >= STOCK_FIELD_CHECK_MIN_HOURS_BETWEEN_RUNS * 3600_000;
}

/**
 * The night tick (src/index.ts): only while the nightly RFB enrichment flag is
 * on (the same switch as the job whose content step it feeds), once a night in
 * STOCK_FIELD_CHECK_HOURS_UTC, persisted in boot_job_state.
 */
export async function tickStockFieldCheck(now: Date = new Date()): Promise<StockFieldCheckReport | null> {
  if (!isRfbEnrichmentNightlyEnabled()) return null;
  if (running) return null;
  const db = getDb();
  if (!isStockFieldCheckDue(now, getJobLastCompletedAt(db, STOCK_FIELD_CHECK_JOB))) return null;
  const report = await runStockFieldCheckBatch({ dryRun: false, db });
  markJobCompleted(db, STOCK_FIELD_CHECK_JOB);
  return report;
}
