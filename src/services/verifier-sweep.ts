// ─── verifier-sweep.ts — Bulk pending_verify drain orchestrator ─────────────
//
// Problem: The hourly /admin/run-verifier picks at most 100 agents per run
// via pickBatchBiased. With ~843 agents in `pending_verify`, clearing the
// backlog would take ~28 hourly cycles (≈28 hours, night-gated to boot).
// This module enables a single admin-triggered sweep that drains the whole
// `pending_verify` pool in one background job without blocking the HTTP
// response (Fly/client would time out at ~30s for a 15-40 min operation).
//
// Design decisions:
//   - In-memory job state (singleton): no schema migration needed. If the
//     process restarts mid-sweep, the job is lost (see risk notes below).
//   - Fire-and-forget background loop: startSweep() launches an async IIFE
//     that is NOT awaited. The HTTP response returns within ~1ms.
//   - All dependencies (runBatch, db, sleep) are injectable so tests can
//     verify behavior without network I/O or real delays.
//   - 3-consecutive-error circuit-breaker: one transient I/O error doesn't
//     kill the whole sweep; 3 back-to-back errors indicate a systemic
//     problem and the loop aborts with status='error'.
//   - Sleep between chunks (default 400ms) to be gentle on Brreg rate limits.
//
// RISK — process restart mid-sweep:
//   If Fly restarts the process while a sweep is running, the background loop
//   is killed immediately. The job state is lost (reverts to 'idle' on the
//   new process). Agents whose chunks were processed before the restart have
//   already had their verification_status written to SQLite, so no data is
//   lost — the sweep just stops early. An operator can re-trigger via
//   POST /admin/run-verifier/sweep; it will pick up where it left off because
//   pickPendingVerifyBatch always selects the oldest un-processed pending_verify
//   agents first. The sweep is therefore restartable without double-processing.

import {
  runVerifierBatch,
  pickPendingVerifyBatch,
  countPendingVerify,
  resolveBrregLookup,
  countOutreachPoolAdded,
  OUTREACH_POOL_ADDED_DETAIL,
  newSecondLineJudgeRunState,
  secondLineJudgeOutageClaim,
} from "../agents/lokal-agent-verifier";
import type { VerifierResult, BrregFn, SecondLineJudgeRunState } from "../agents/lokal-agent-verifier";
import { getDb } from "../database/init";
import { recordRun } from "./run-ledger";

// ─── Types ───────────────────────────────────────────────────────────────────

export type SweepStatus = "idle" | "running" | "done" | "error";

export interface SweepJobState {
  jobId: string | null;
  status: SweepStatus;
  /** "pending_verify" — the only scope for now; extensible later */
  scope: "pending_verify";
  startedAt: string | null;
  finishedAt: string | null;
  chunkSize: number;
  /** Total agents processed so far (sum across all chunks) */
  processed: number;
  verified: number;
  /**
   * Of `verified`, the agents whose prior verification_status was not
   * `verified` (same definition as the full run's `agents_newly_verified`).
   * Tracked separately because the explicit `agentIds` path (pickByIds) can
   * re-process already-verified rows, so `verified` is not always growth.
   */
  newly_verified: number;
  /**
   * Agents that entered outreach_ready_pool this sweep — the same rule
   * (countOutreachPoolAdded) as the hourly run's `outreach_pool_added` claim.
   */
  outreach_pool_added: number;
  review_required: number;
  data_insufficient: number;
  /** Agents that remain pending_verify after processing (re-verified but still pending) */
  still_pending: number;
  /** Number of chunk-level errors (network failures, runBatch throws) */
  errors: number;
  lastError: string | null;
  lastChunkAt: string | null;
  // orch-pr-20260614-4: flag-level counters for observability.
  // Lets operators measure the free-mail exemption effect and thin-content
  // prevalence across the bulk sweep without querying the DB directly.
  email_domain_mismatch: number;
  thin_content: number;
  // orchestrator-pr-16: factual fields sourced solely from AI inference
  // (category_inference/seasonal_knowledge/name_analysis/web_search) — these
  // agents were quarantined from the pool, not promoted.
  inference_only_field: number;
  // orchestrator-pr-16: website-ownership unverified (homepage name-mismatch)
  // surfaced by Guard #1 at crawl time; counted here when the flag is present.
  website_ownership_unverified: number;
  // dev-request 2026-11-25-dommerfeil-skal-ikke-nedgradere-verifiserte-
  // profiler (punkt 4): second-line judge outage across the whole sweep (one
  // tracker shared by every chunk). >0 makes the sweep's envelope `partial`.
  judge_infra_failures: number;
  judge_unavailable: number;
  judge_first_error: string | null;
}

// ─── Singleton state ─────────────────────────────────────────────────────────

// Module-level singleton. Accessible through getSweepJob() / mutated in-loop.
// In-memory only — process restart resets to idle (see module docstring).
let _sweepJob: SweepJobState = {
  jobId: null,
  status: "idle",
  scope: "pending_verify",
  startedAt: null,
  finishedAt: null,
  chunkSize: 50,
  processed: 0,
  verified: 0,
  newly_verified: 0,
  outreach_pool_added: 0,
  review_required: 0,
  data_insufficient: 0,
  still_pending: 0,
  errors: 0,
  lastError: null,
  lastChunkAt: null,
  email_domain_mismatch: 0,
  thin_content: 0,
  inference_only_field: 0,
  website_ownership_unverified: 0,
  judge_infra_failures: 0,
  judge_unavailable: 0,
  judge_first_error: null,
};

/**
 * Claims for the bulk sweep's summary run-envelope.
 *
 * dev-request 2026-10-26-lokal-agent-verifier-snapshot-drift-toleranse, slice 2:
 * the values here are this sweep's own per-run tallies. platform-verifier probes
 * the global kinds `agents_review_required` / `agents_data_insufficient` as
 * SNAPSHOTS (DB-wide count via claim-counts?mode=snapshot), so posting a per-sweep
 * tally under those names failed verification on every sweep. Only the full
 * lokal-agent-verifier run posts the global names (with snapshot values). The
 * sweep therefore uses its own `bulk_sweep_*` kinds; `agents_verified` stays,
 * as it is a genuine per-run delta.
 *
 * dev-request 2026-11-11-verifier-ny-verifisering-og-delta-ledd (slice A): the
 * sweep posts under the same agent as the full run, so it also always carries
 * `agents_newly_verified` (per-run delta, from the separate `newly_verified`
 * counter — not `verified`, because the explicit-agentIds path can re-process
 * already-verified rows) and the `verifier_slots_verified_fill` /
 * `verifier_slots_verified_recheck` custom claims, always 0 here: the sweep
 * picks via pickPendingVerifyBatch/pickByIds, never pickBatchBiased slots.
 *
 * dev-request 2026-11-15-verifier-timelane-ny-verifisering-gap: the sweep does
 * most of the new verifications, so it also posts `outreach_pool_added`, with
 * the hourly run's rule and detail string. Always emitted (0 when none), as
 * the hourly run does.
 */
export function buildSweepRunEnvelopeClaims(
  job: Pick<
    SweepJobState,
    "verified" | "newly_verified" | "outreach_pool_added" | "review_required" | "data_insufficient" | "processed"
  >,
): Array<{ type: "db_state_change" | "custom"; value: number; meta: { kind: string; detail?: string; metric?: true } }> {
  return [
    { type: "db_state_change", value: job.verified, meta: { kind: "agents_verified" } },
    { type: "db_state_change", value: job.newly_verified, meta: { kind: "agents_newly_verified", metric: true } },
    { type: "db_state_change", value: job.review_required, meta: { kind: "bulk_sweep_review_required", metric: true } },
    { type: "db_state_change", value: job.data_insufficient, meta: { kind: "bulk_sweep_data_insufficient", metric: true } },
    { type: "db_state_change", value: job.processed, meta: { kind: "bulk_sweep_processed", metric: true } },
    {
      type: "db_state_change",
      value: job.outreach_pool_added,
      meta: { kind: "outreach_pool_added", detail: OUTREACH_POOL_ADDED_DETAIL, metric: true },
    },
    { type: "custom", value: 0, meta: { kind: "verifier_slots_verified_fill", metric: true } },
    { type: "custom", value: 0, meta: { kind: "verifier_slots_verified_recheck", metric: true } },
  ];
}

export function getSweepJob(): Readonly<SweepJobState> {
  return { ..._sweepJob };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeJobId(): string {
  return `sweep-${new Date().toISOString().replace(/[:.]/g, "").slice(0, 15)}`;
}

// Default sleep — injectable for tests so they don't add real delays.
export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── startSweep ──────────────────────────────────────────────────────────────

export interface StartSweepOpts {
  /** Agents per runVerifierBatch call. Default: 50. */
  chunkSize?: number;
  /**
   * Hard cap on total agents processed this run. Useful for partial drains
   * or testing. Default: unlimited (safety cap of 5000 still applies).
   */
  maxAgents?: number;
  /**
   * Milliseconds to sleep between chunks. Injectable for tests. Default: 400.
   */
  sleepMs?: number;
  /**
   * Injectable runBatch — defaults to runVerifierBatch.
   * Signature matches runVerifierBatch's opts subset we need.
   */
  runBatch?: (opts: {
    batchSize: number;
    pickFn: (db: any, limit?: number) => any[];
    db?: any;
    agentIds?: string[];
    brregLookup?: BrregFn | null;
    secondLineJudgeRunState?: SecondLineJudgeRunState;
  }) => Promise<{ run_id: string; started_at: string; finished_at: string; results: VerifierResult[] }>;
  /**
   * Injectable sleep — defaults to defaultSleep. Pass `() => Promise.resolve()`
   * in tests.
   */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable DB — defaults to getDb(). */
  db?: any;
  /**
   * dev-request 2026-10-10-rfb-verifier-kapasitet-til-fulle-profiler (point
   * 4): the Brreg lookup passed to every runVerifierBatch chunk. Defaults to
   * resolveBrregLookup — the same lookup the scheduled path
   * (routes/admin-run-verifier.ts) passes — so Brreg name-match as an
   * identity source and the NACE/Brreg flags work in the sweep too. Tests
   * inject a mock (no network).
   */
  brregLookup?: BrregFn | null;
  /**
   * dev-request 2026-09-16-run-verifier-agentids-og-pool-blocker-explain-
   * gate-felt: optional explicit id filter. When set (non-empty), REPLACES
   * the default `pending_verify`-scoped `pickPendingVerifyBatch` selection
   * with the given ids, consumed in `chunkSize`-sized slices (same gentle
   * pacing/sleep-between-chunks as the default scope) until every id has
   * been processed exactly once — then the sweep stops. This does NOT reuse
   * the default loop's "stop when a chunk comes back empty" exhaustion
   * signal: that signal only works because rows leave `pending_verify` as
   * they're processed, and an explicit id filter has no such natural
   * exhaustion (the same ids would just keep matching forever). Every other
   * control (chunkSize, maxAgents, the safety cap, the consecutive-error
   * breaker, sleepMs) is unchanged and composes normally. Default
   * undefined — every existing caller/test is byte-for-byte unaffected.
   */
  agentIds?: string[];
}

export interface StartSweepResult {
  started: boolean;
  jobId?: string;
  reason?: string;
}

/**
 * Launch a background bulk-verification sweep over all `pending_verify` agents.
 *
 * Returns immediately ({started: true, jobId}) while the loop runs in the
 * background. The HTTP response returns in <1ms; the loop runs for 15-40 min.
 *
 * If a sweep is already running returns {started: false, reason: 'already_running'}.
 */
export function startSweep(opts: StartSweepOpts = {}): StartSweepResult {
  // Concurrency guard — only one sweep at a time.
  if (_sweepJob.status === "running") {
    return { started: false, reason: "already_running" };
  }

  const chunkSize = opts.chunkSize ?? 50;
  const maxAgents = opts.maxAgents ?? Infinity;
  const sleepMs = opts.sleepMs ?? 400;
  const runBatchFn = opts.runBatch ?? runVerifierBatch;
  const sleepFn = opts.sleep ?? defaultSleep;
  const db = opts.db ?? getDb();
  const agentIds = opts.agentIds && opts.agentIds.length > 0 ? [...opts.agentIds] : undefined;
  const brregLookup = opts.brregLookup === undefined ? resolveBrregLookup : opts.brregLookup;

  const jobId = makeJobId();
  const startedAt = new Date().toISOString();

  // Initialise job state (reset counters from any prior run).
  _sweepJob = {
    jobId,
    status: "running",
    scope: "pending_verify",
    startedAt,
    finishedAt: null,
    chunkSize,
    processed: 0,
    verified: 0,
    newly_verified: 0,
    outreach_pool_added: 0,
    review_required: 0,
    data_insufficient: 0,
    still_pending: 0,
    errors: 0,
    lastError: null,
    lastChunkAt: null,
    email_domain_mismatch: 0,
    thin_content: 0,
    inference_only_field: 0,
    website_ownership_unverified: 0,
    judge_infra_failures: 0,
    judge_unavailable: 0,
    judge_first_error: null,
  };
  // One judge outage tracker for the whole sweep, so "three in a row" spans chunks.
  const judgeRunState = newSecondLineJudgeRunState();

  // ── Background loop (fire-and-forget) ──────────────────────────────────────
  // NOT awaited — the loop runs after startSweep() returns. This is the key
  // mechanism that keeps the HTTP response fast while the sweep takes minutes.
  (async () => {
    const HARD_SAFETY_CAP = 5000; // never process more than this in one sweep
    const MAX_CONSECUTIVE_ERRORS = 3;
    let consecutiveErrors = 0;
    // Only used when `agentIds` is set — see its doc comment above for why
    // the explicit-id path can't rely on the default loop's
    // empty-chunk-from-DB exhaustion signal.
    let idCursor = 0;

    try {
      while (true) {
        // Check stop conditions before each chunk.
        if (_sweepJob.processed >= HARD_SAFETY_CAP) {
          console.log(`[verifier-sweep] ${jobId}: safety cap (${HARD_SAFETY_CAP}) reached, stopping`);
          break;
        }
        if (_sweepJob.processed >= maxAgents) {
          console.log(`[verifier-sweep] ${jobId}: maxAgents (${maxAgents}) reached, stopping`);
          break;
        }
        if (agentIds && idCursor >= agentIds.length) {
          console.log(`[verifier-sweep] ${jobId}: explicit agentIds exhausted after ${_sweepJob.processed} agents`);
          break;
        }

        const chunkAgentIds = agentIds ? agentIds.slice(idCursor, idCursor + chunkSize) : undefined;

        let chunkResult: Awaited<ReturnType<typeof runBatchFn>>;
        try {
          chunkResult = chunkAgentIds
            ? await runBatchFn({
                batchSize: chunkAgentIds.length,
                pickFn: pickPendingVerifyBatch,
                agentIds: chunkAgentIds,
                db,
                brregLookup,
                secondLineJudgeRunState: judgeRunState,
              })
            : await runBatchFn({
                batchSize: chunkSize,
                pickFn: pickPendingVerifyBatch,
                db,
                brregLookup,
                secondLineJudgeRunState: judgeRunState,
              });
          // Advance the cursor only after a successful chunk, so a failed
          // chunk (caught below) is retried on the same slice of ids rather
          // than being silently skipped.
          if (chunkAgentIds) idCursor += chunkAgentIds.length;
        } catch (err: unknown) {
          consecutiveErrors++;
          _sweepJob.errors++;
          _sweepJob.lastError = err instanceof Error ? err.message : String(err);
          console.error(`[verifier-sweep] ${jobId}: chunk error (consecutive=${consecutiveErrors}):`, _sweepJob.lastError);

          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            console.error(`[verifier-sweep] ${jobId}: ${MAX_CONSECUTIVE_ERRORS} consecutive errors — aborting sweep`);
            try { _sweepJob.still_pending = countPendingVerify(db); } catch { /* best-effort */ }
            _sweepJob.status = "error";
            _sweepJob.finishedAt = new Date().toISOString();
            return; // exits the async IIFE
          }
          // Short backoff before retry after a single error.
          await sleepFn(sleepMs);
          continue;
        }

        // Successful chunk — reset consecutive-error counter.
        consecutiveErrors = 0;

        const { results } = chunkResult;

        // Empty chunk: for the default pending_verify scope this means the
        // backlog is exhausted, so stop. For the explicit-agentIds scope an
        // empty chunk just means none of that particular id slice matched a
        // row (e.g. already-deleted ids) — idCursor already advanced above,
        // so loop again to try the next slice instead of stopping early.
        if (results.length === 0) {
          if (chunkAgentIds) {
            await sleepFn(sleepMs);
            continue;
          }
          console.log(`[verifier-sweep] ${jobId}: empty chunk — backlog exhausted after ${_sweepJob.processed} agents`);
          break;
        }

        // Aggregate counts into job state.
        _sweepJob.processed += results.length;
        _sweepJob.verified += results.filter((r) => r.new_verification_status === "verified").length;
        _sweepJob.newly_verified += results.filter(
          (r) => r.new_verification_status === "verified" && r.prior_verification_status !== "verified",
        ).length;
        _sweepJob.outreach_pool_added += countOutreachPoolAdded(results);
        _sweepJob.review_required += results.filter((r) => r.new_verification_status === "review_required").length;
        _sweepJob.data_insufficient += results.filter((r) => r.new_verification_status === "data_insufficient").length;
        // orch-pr-20260614-4: flag-level counters (single source of truth in VerifierResult.flags).
        _sweepJob.email_domain_mismatch += results.filter((r) => r.flags.includes("email_domain_mismatch")).length;
        _sweepJob.thin_content += results.filter((r) => r.flags.includes("thin_content")).length;
        _sweepJob.inference_only_field += results.filter((r) => r.flags.some((f) => f.startsWith("inference_only_field"))).length;
        _sweepJob.website_ownership_unverified += results.filter((r) => r.flags.includes("website_ownership_unverified")).length;
        for (const r of results) {
          if (r.second_line_judge_infra_failure) {
            _sweepJob.judge_infra_failures++;
            if (_sweepJob.judge_first_error === null) {
              const sl = r.cross_source_reason?.second_line as { judge_reason?: unknown } | undefined;
              _sweepJob.judge_first_error = typeof sl?.judge_reason === "string" ? sl.judge_reason : "(ingen feiltekst)";
            }
          }
          if (r.second_line_judge_unavailable) _sweepJob.judge_unavailable++;
        }
        _sweepJob.lastChunkAt = new Date().toISOString();

        console.log(
          `[verifier-sweep] ${jobId}: chunk done — processed=${_sweepJob.processed} ` +
          `verified=${_sweepJob.verified} review=${_sweepJob.review_required} ` +
          `data_insuff=${_sweepJob.data_insufficient} errors=${_sweepJob.errors}`
        );

        // Gentle pause between chunks to avoid hammering Brreg rate limits.
        await sleepFn(sleepMs);
      }

      // Finished normally — record final pending count.
      _sweepJob.still_pending = countPendingVerify(db);
      _sweepJob.status = "done";
      _sweepJob.finishedAt = new Date().toISOString();

      console.log(
        `[verifier-sweep] ${jobId}: COMPLETE — processed=${_sweepJob.processed} ` +
        `verified=${_sweepJob.verified} still_pending=${_sweepJob.still_pending} ` +
        `took=${Math.round((Date.now() - new Date(startedAt).getTime()) / 1000)}s`
      );

      // Record a summary run-envelope so the orchestrator's daily rollup
      // can see the bulk sweep in the runs ledger.
      try {
        const judgeOutageClaim = secondLineJudgeOutageClaim({
          infra_failures: _sweepJob.judge_infra_failures,
          judge_unavailable: _sweepJob.judge_unavailable,
          first_error: _sweepJob.judge_first_error,
        });
        const fakeEnvelope = {
          run_id: jobId,
          vertical: "rfb",
          agent: "lokal-agent-verifier",
          trigger_source: "manual" as const,
          started_at: startedAt,
          finished_at: _sweepJob.finishedAt,
          status: judgeOutageClaim ? ("partial" as const) : ("completed" as const),
          claims: [...buildSweepRunEnvelopeClaims(_sweepJob), ...(judgeOutageClaim ? [judgeOutageClaim] : [])],
          evidence: [],
          notes: `Bulk pending_verify sweep: processed ${_sweepJob.processed} agents, ${_sweepJob.verified} verified, ${_sweepJob.still_pending} still_pending`,
        };
        recordRun(fakeEnvelope, db);
      } catch (e: unknown) {
        // Non-fatal: ledger write failure doesn't invalidate the sweep results.
        console.error(`[verifier-sweep] ${jobId}: run-ledger record failed:`, e instanceof Error ? e.message : String(e));
      }
    } catch (outerErr: unknown) {
      // Unexpected error outside the chunk try/catch.
      try { _sweepJob.still_pending = countPendingVerify(db); } catch { /* best-effort */ }
      _sweepJob.status = "error";
      _sweepJob.finishedAt = new Date().toISOString();
      _sweepJob.lastError = outerErr instanceof Error ? outerErr.message : String(outerErr);
      console.error(`[verifier-sweep] ${jobId}: unexpected outer error:`, _sweepJob.lastError);
    }
  })(); // <-- fire-and-forget: NOT awaited

  return { started: true, jobId };
}
