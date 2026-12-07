// dental-verifier-scheduler.ts — pure helpers for the in-process hourly
// dental-verifier scheduler wired up in src/index.ts (dev-request
// 2026-09-02-dental-verifier-website-ownership, scheduler slice).
//
// Kept in its own tiny module (no DB/network imports at load time) so the
// gate, the batch-size resolution and the tick can be unit-tested without
// booting index.ts. The tick's real dependencies are required lazily.
//
// The scheduler only runs when BOTH DENTAL_VERIFIER_SCHEDULER_ENABLED === "1"
// AND ENABLE_DENTAL === "1" (the dental.db handle is only open when the dental
// vertical is enabled). fly.toml [env] sets the flag (slice V9, Daniel's
// decision 2026-12-06); rollback is removing that line or setting it to '0'.
//
// Each hourly tick (runDentalVerifierSchedulerTick, slice V9):
//   1. skips the run while the dental enrichment write-pause is on (the same
//      dentalEnrichmentWritePauseBlock() check every other dental writer uses;
//      a failed lookup fails closed and also skips);
//   2. counts the clinics the verifier set is_inactive today (UTC); at
//      DENTAL_VERIFIER_DAILY_INACTIVE_CAP it does not run for the rest of the
//      day and records an alert in the run ledger (/admin/runs, which the daily
//      brief reads; status 'partial', one row per UTC day);
//   3. otherwise runs one batch, told to stop before the next row once the
//      cap would be reached, and raises the same alert if this run reached it.

/** Batch size used when DENTAL_VERIFIER_BATCH_SIZE is missing/invalid/<=0. */
export const DENTAL_VERIFIER_SCHEDULER_DEFAULT_BATCH_SIZE = 30;
/** Hard upper cap on DENTAL_VERIFIER_BATCH_SIZE for the scheduler. */
export const DENTAL_VERIFIER_SCHEDULER_MAX_BATCH_SIZE = 200;
/** Scheduler interval: hourly. */
export const DENTAL_VERIFIER_SCHEDULER_INTERVAL_MS = 60 * 60_000;

import type { RunEnvelope } from "../types/run-envelope";
import type { EnrichmentWritePausedBody } from "./enrichment-write-pause";

/** Clinics the verifier may set is_inactive per UTC day before the scheduler stops for the day. */
export const DENTAL_VERIFIER_DAILY_INACTIVE_CAP = 10;
/** Run-ledger agent name for the scheduler's alert rows. */
export const DENTAL_VERIFIER_SCHEDULER_AGENT = "dental-verifier-scheduler";

type Env = Record<string, string | undefined>;

/** True only when both env flags are exactly "1". */
export function shouldRunDentalVerifierScheduler(env: Env = process.env): boolean {
  return env.DENTAL_VERIFIER_SCHEDULER_ENABLED === "1" && env.ENABLE_DENTAL === "1";
}

/**
 * Resolves the scheduler's batch size from DENTAL_VERIFIER_BATCH_SIZE:
 * a positive integer, capped at DENTAL_VERIFIER_SCHEDULER_MAX_BATCH_SIZE;
 * anything missing/unparseable/<=0 falls back to the conservative default.
 */
export function resolveDentalVerifierSchedulerBatchSize(env: Env = process.env): number {
  const raw = env.DENTAL_VERIFIER_BATCH_SIZE;
  if (raw === undefined || raw.trim() === "" || !/^\s*\d+\s*$/.test(raw)) {
    return DENTAL_VERIFIER_SCHEDULER_DEFAULT_BATCH_SIZE;
  }
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return DENTAL_VERIFIER_SCHEDULER_DEFAULT_BATCH_SIZE;
  return Math.min(n, DENTAL_VERIFIER_SCHEDULER_MAX_BATCH_SIZE);
}

/** The inactive_reason values runDentalVerifierBatch writes (dental-verifier.ts). */
const DENTAL_VERIFIER_INACTIVE_REASONS = ["brreg_dissolved", "brreg_bankrupt", "brreg_inactive_other"] as const;

/** "YYYY-MM-DD" of the UTC day `nowMs` falls on. */
export function utcDayOf(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * How many clinics the dental verifier set is_inactive on the given UTC day.
 * The verifier stamps inactive_since and last_verified_at with the same ISO
 * timestamp in the same UPDATE, and never picks an inactive row again, so
 * `inactive_since = last_verified_at` with one of its own reasons marks a row
 * it took out. Other writers (dental triage, POST /admin/dental/mark-inactive)
 * do not set last_verified_at there. A manual POST /admin/run-dental-verifier
 * run uses the same verifier and counts too.
 */
export function countDentalVerifierInactivationsOnUtcDay(db: any, day: string): number {
  const start = `${day}T00:00:00.000Z`;
  const end = new Date(Date.parse(start) + 86_400_000).toISOString();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM dental_agents
        WHERE is_inactive = 1
          AND inactive_reason IN (${DENTAL_VERIFIER_INACTIVE_REASONS.map(() => "?").join(", ")})
          AND inactive_since = last_verified_at
          AND inactive_since >= ? AND inactive_since < ?`,
    )
    .get(...DENTAL_VERIFIER_INACTIVE_REASONS, start, end) as { n: number } | undefined;
  return row?.n ?? 0;
}

/**
 * The run-ledger row that tells the daily brief the cap was reached. The
 * run_id is fixed per UTC day, and recordRun ignores a second row with the
 * same run_id, so each day gets one alert however many ticks hit the cap.
 */
export function buildDentalVerifierDailyCapAlert(day: string, count: number, nowIso: string): RunEnvelope {
  const cap = DENTAL_VERIFIER_DAILY_INACTIVE_CAP;
  return {
    run_id: `run-${day}-${DENTAL_VERIFIER_SCHEDULER_AGENT}-daily-cap-dental`,
    vertical: "dental",
    agent: DENTAL_VERIFIER_SCHEDULER_AGENT,
    trigger_source: "cron",
    started_at: nowIso,
    finished_at: nowIso,
    status: "partial",
    claims: [
      { type: "db_state_change", value: count, meta: { kind: "dental_verifier_daily_inactive_cap", cap, day, metric: true } },
    ],
    evidence: [],
    errors: [{ message: `daily inactive cap reached: ${count} >= ${cap}`, meta: { day, cap, count } }],
    notes:
      `Døgntaket nådd: tannlegeverifiseringen har satt ${count} klinikker inaktive ${day} (UTC), taket er ${cap}. ` +
      `Timesjobben står over resten av døgnet. Se over klinikkene før den fortsetter i morgen.`,
  };
}

export type DentalVerifierTickOutcome =
  | { kind: "paused"; reason: string | null; fail_closed: boolean }
  | { kind: "capped"; day: string; inactivated_today: number }
  | { kind: "ran"; day: string; run_id: string; processed: number; verified: number; newly_inactive: number; inactivated_today: number; cap_reached: boolean };

export interface DentalVerifierTickDeps {
  batchSize: number;
  now?: () => number;
  /** Defaults to dentalEnrichmentWritePauseBlock (dental-enrichment-write-pause.ts). */
  pauseBlock?: () => EnrichmentWritePausedBody | null;
  /** Defaults to countDentalVerifierInactivationsOnUtcDay on the dental db. */
  countInactivatedOnDay?: (day: string) => number;
  /** Defaults to runDentalVerifierBatch (dental-verifier.ts). */
  runBatch?: (opts: { batchSize: number; maxNewInactive: number }) => Promise<{
    run_id: string;
    results: Array<{ new_verification_status: string; new_is_inactive: boolean }>;
  }>;
  /** Defaults to recordRun (run-ledger.ts) on the main db. */
  recordAlert?: (envelope: RunEnvelope) => void;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

/** One hourly tick: write-pause check, daily cap, then one batch. */
export async function runDentalVerifierSchedulerTick(deps: DentalVerifierTickDeps): Promise<DentalVerifierTickOutcome> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(m));
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  const pauseBlock =
    deps.pauseBlock ??
    (require("./dental-enrichment-write-pause") as typeof import("./dental-enrichment-write-pause")).dentalEnrichmentWritePauseBlock;
  const countInactivatedOnDay =
    deps.countInactivatedOnDay ??
    ((day: string) => {
      const { getDb } = require("../database/db-factory") as typeof import("../database/db-factory");
      return countDentalVerifierInactivationsOnUtcDay(getDb("dental"), day);
    });
  const runBatch =
    deps.runBatch ??
    ((opts: { batchSize: number; maxNewInactive: number }) =>
      (require("./dental-verifier") as typeof import("./dental-verifier")).runDentalVerifierBatch(opts));
  const recordAlert =
    deps.recordAlert ??
    ((envelope: RunEnvelope) => (require("./run-ledger") as typeof import("./run-ledger")).recordRun(envelope));

  const tag = "[dental-verifier-scheduler]";
  const raiseAlert = (day: string, count: number): void => {
    warn(`${tag} daily inactive cap reached: ${count} clinics set inactive on ${day} (cap ${DENTAL_VERIFIER_DAILY_INACTIVE_CAP}); no more runs today`);
    try {
      recordAlert(buildDentalVerifierDailyCapAlert(day, count, new Date(now()).toISOString()));
    } catch (err) {
      warn(`${tag} run-ledger alert failed: ${String((err as Error)?.message ?? err)}`);
    }
  };

  const pause = pauseBlock();
  if (pause) {
    log(`${tag} skipped: dental enrichment write-pause is on (fail_closed=${pause.fail_closed}): ${pause.reason ?? "no reason"}`);
    return { kind: "paused", reason: pause.reason ?? null, fail_closed: pause.fail_closed };
  }

  const day = utcDayOf(now());
  const before = countInactivatedOnDay(day);
  if (before >= DENTAL_VERIFIER_DAILY_INACTIVE_CAP) {
    raiseAlert(day, before);
    return { kind: "capped", day, inactivated_today: before };
  }

  const r = await runBatch({ batchSize: deps.batchSize, maxNewInactive: DENTAL_VERIFIER_DAILY_INACTIVE_CAP - before });
  const verified = r.results.filter((x) => x.new_verification_status === "verified").length;
  const newlyInactive = r.results.filter((x) => x.new_is_inactive === true).length;
  const today = before + newlyInactive;
  log(
    `${tag} run_id=${r.run_id} processed=${r.results.length} verified=${verified} ` +
    `newly_inactive=${newlyInactive} inactive_today=${today} batch_size=${deps.batchSize}`,
  );
  const capReached = today >= DENTAL_VERIFIER_DAILY_INACTIVE_CAP;
  if (capReached) raiseAlert(day, today);
  return { kind: "ran", day, run_id: r.run_id, processed: r.results.length, verified, newly_inactive: newlyInactive, inactivated_today: today, cap_reached: capReached };
}
