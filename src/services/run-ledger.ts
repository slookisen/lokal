// ─── Run Ledger Service ─────────────────────────────────────────
//
// One-stop API for writing and reading platform run-envelopes.
//
// Writers: every scheduled-agent calls `record()` at end of run.
// Readers: platform-verifier (find pending), orchestrator (find recent
// completions, decide what to spawn next), Daniel (morning rollup).
//
// SQLite backing — see src/database/init.ts for schema. JSON columns
// are stored as TEXT and parsed on read.

import Database from "better-sqlite3";
import { getDb } from "../database/init";
import type {
  RunEnvelope,
  RunRecord,
  VerifierFinding,
  VerifierState,
} from "../types/run-envelope";

interface RunRow {
  run_id: string;
  vertical: string;
  agent: string;
  trigger_source: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  claims: string;
  evidence: string;
  next_suggested: string | null;
  errors: string | null;
  notes: string | null;
  verifier_state: string;
  verifier_checked_at: string | null;
  verifier_findings: string | null;
  created_at: string;
}

function rowToRecord(row: RunRow): RunRecord {
  return {
    run_id: row.run_id,
    vertical: row.vertical,
    agent: row.agent,
    trigger_source: row.trigger_source as RunEnvelope["trigger_source"],
    started_at: row.started_at,
    finished_at: row.finished_at ?? row.started_at,
    status: row.status as RunEnvelope["status"],
    claims: JSON.parse(row.claims),
    evidence: JSON.parse(row.evidence),
    next_suggested: row.next_suggested
      ? JSON.parse(row.next_suggested)
      : undefined,
    errors: row.errors ? JSON.parse(row.errors) : undefined,
    notes: row.notes ?? undefined,
    verifier_state: (row.verifier_state || "pending") as VerifierState,
    verifier_checked_at: row.verifier_checked_at ?? undefined,
    verifier_findings: row.verifier_findings
      ? JSON.parse(row.verifier_findings)
      : undefined,
  };
}

/**
 * Write an envelope to the ledger. Idempotent on `run_id` — re-recording
 * the same run_id is a no-op (we trust the first write). This means an
 * agent that crashes mid-write and retries cannot corrupt the ledger.
 *
 * Verifier columns (verifier_state, etc.) are the platform-verifier's domain
 * and default to 'pending'. The one exception is `opts.verifierState`, an
 * insert-time initial state the POST /admin/runs handler sets to 'skipped' for
 * claim-less envelopes (nothing to verify — see admin-runs.ts). Omitted → the
 * column default; the INSERT is then byte-identical to before.
 */
export function recordRun(
  envelope: RunEnvelope,
  db?: Database.Database,
  opts: { verifierState?: VerifierState } = {},
): void {
  const conn = db ?? getDb();
  const vs = opts.verifierState;
  const stmt = conn.prepare(`
    INSERT INTO runs (
      run_id, vertical, agent, trigger_source,
      started_at, finished_at, status,
      claims, evidence, next_suggested, errors, notes${vs ? ", verifier_state" : ""}
    ) VALUES (
      @run_id, @vertical, @agent, @trigger_source,
      @started_at, @finished_at, @status,
      @claims, @evidence, @next_suggested, @errors, @notes${vs ? ", @verifier_state" : ""}
    )
    ON CONFLICT(run_id) DO NOTHING
  `);
  stmt.run({
    ...(vs ? { verifier_state: vs } : {}),
    run_id: envelope.run_id,
    vertical: envelope.vertical,
    agent: envelope.agent,
    trigger_source: envelope.trigger_source,
    started_at: envelope.started_at,
    finished_at: envelope.finished_at,
    status: envelope.status,
    claims: JSON.stringify(envelope.claims),
    evidence: JSON.stringify(envelope.evidence),
    next_suggested: envelope.next_suggested
      ? JSON.stringify(envelope.next_suggested)
      : null,
    errors: envelope.errors ? JSON.stringify(envelope.errors) : null,
    notes: envelope.notes ?? null,
  });
}

/**
 * Read recent runs for a vertical (default: rfb). Used by orchestrator's
 * morning rollup to summarise yesterday for Daniel.
 */
export function listRecentRuns(opts: {
  vertical?: string;
  agent?: string;
  sinceHours?: number;
  /**
   * When > 0, also return runs that STARTED before the sinceHours cutoff but FINISHED
   * within the last N minutes (`started_at >= ? OR finished_at >= ?`). Used by the
   * loop-dispatcher, whose freshness is finished_at-based: a long run (started >1h ago)
   * that just finished carries the next_suggested that keeps the chain alive.
   * Unset/0 = original behaviour (started_at only).
   */
  finishedSinceMinutes?: number;
  limit?: number;
  db?: Database.Database;
} = {}): RunRecord[] {
  const conn = opts.db ?? getDb();
  const sinceHours = opts.sinceHours ?? 24;
  const limit = Math.min(opts.limit ?? 200, 1000);
  const sinceISO = new Date(Date.now() - sinceHours * 3600_000).toISOString();

  const where: string[] = ["started_at >= ?"];
  const params: unknown[] = [sinceISO];
  if (opts.finishedSinceMinutes && opts.finishedSinceMinutes > 0) {
    const finishedISO = new Date(Date.now() - opts.finishedSinceMinutes * 60_000).toISOString();
    where[0] = "(started_at >= ? OR finished_at >= ?)";
    params.push(finishedISO);
  }
  if (opts.vertical) {
    where.push("vertical = ?");
    params.push(opts.vertical);
  }
  if (opts.agent) {
    where.push("agent = ?");
    params.push(opts.agent);
  }
  const sql = `
    SELECT * FROM runs
    WHERE ${where.join(" AND ")}
    ORDER BY started_at DESC
    LIMIT ?
  `;
  params.push(limit);
  const rows = conn.prepare(sql).all(...params) as RunRow[];
  return rows.map(rowToRecord);
}

/**
 * Find runs whose verifier hasn't checked them yet. Caller is the
 * platform-verifier scheduled task.
 *
 * Why we DON'T re-include `verifier_state = 'failed'`:
 * Originally we included `failed` so the verifier could retry. In practice
 * that meant the same row got re-probed every cycle, the probe failed for
 * the same upstream reason (e.g. agent's review_queue_appended claim doesn't
 * match disk), and the row stayed `failed` forever — wasting ~3 HTTP calls
 * per cycle for a problem the verifier already reported in `next_suggested`.
 * Verifier T1216/T1311/T1412/T1512 (2026-05-03) flagged this as a persistent
 * issue. Decision: `failed` is terminal until a write op (orchestrator
 * resolves the issue, or manual review re-queues) clears it. Retrying a
 * deterministic upstream failure on a 1h cadence is just billable noise.
 *
 * Claim-less runs are excluded too (2026-10-04): loop-dispatcher wakes,
 * daniel-manual-trigger and fire-markers carry zero claims, so there is nothing
 * to probe — yet they were ~40% of envelopes and ate the verifier's 20-run cap
 * while real claim-bearing runs aged out of the 48h window unverified. New
 * claim-less POSTs are stored as 'skipped' (admin-runs.ts); this filter also
 * drains the existing 'pending' ones without a data migration.
 */
export function listPendingVerification(opts: {
  vertical?: string;
  maxAgeHours?: number;
  limit?: number;
  db?: Database.Database;
} = {}): RunRecord[] {
  const conn = opts.db ?? getDb();
  const maxAge = opts.maxAgeHours ?? 48;
  const limit = Math.min(opts.limit ?? 50, 500);
  const cutoff = new Date(Date.now() - maxAge * 3600_000).toISOString();

  const { where, params } = pendingWhere(opts.vertical);
  where.push("started_at >= ?");
  params.push(cutoff);
  const sql = `
    SELECT * FROM runs
    WHERE ${where.join(" AND ")}
    ORDER BY started_at ASC
    LIMIT ?
  `;
  params.push(limit);
  const rows = conn.prepare(sql).all(...params) as RunRow[];
  return rows.map(rowToRecord);
}

/**
 * How many verifiable runs fell OUT of listPendingVerification's window
 * unverified (same predicate, started_at older than maxAgeHours). Surfaced as
 * `aged_out_count` on GET /admin/runs/pending so the verifier backlog is
 * visible instead of silently expiring. Bounded by the run-ledger prune (30d).
 */
export function countAgedOutPending(opts: {
  vertical?: string;
  maxAgeHours?: number;
  db?: Database.Database;
} = {}): number {
  const conn = opts.db ?? getDb();
  const maxAge = opts.maxAgeHours ?? 48;
  const cutoff = new Date(Date.now() - maxAge * 3600_000).toISOString();

  const { where, params } = pendingWhere(opts.vertical);
  where.push("started_at < ?");
  params.push(cutoff);
  return (conn
    .prepare(`SELECT COUNT(*) AS c FROM runs WHERE ${where.join(" AND ")}`)
    .get(...params) as { c: number }).c;
}

// json_valid() guard: json_array_length() throws on malformed JSON; in a WHERE
// clause the AND short-circuits (see POOL_CONTENT_THRESHOLD_SQL in database/init.ts).
const HAS_CLAIMS_SQL = "(json_valid(claims) AND json_array_length(claims) > 0)";

/** Shared "awaiting the verifier" predicate (everything except the age bound). */
function pendingWhere(vertical?: string): { where: string[]; params: unknown[] } {
  const where: string[] = [
    "verifier_state = 'pending'",
    "(verifier_checked_at IS NULL OR verifier_checked_at < started_at)",
    "run_id NOT LIKE 'firemarker-%'",
    HAS_CLAIMS_SQL,
  ];
  const params: unknown[] = [];
  if (vertical) {
    where.push("vertical = ?");
    params.push(vertical);
  }
  return { where, params };
}

/**
 * Find runs that look stale: claimed completed but verifier never touched
 * them, beyond a grace period. Caller is the stale-detector scheduled task.
 * Claim-less runs are excluded for the same reason as in
 * listPendingVerification: the verifier never picks them up, so they would
 * otherwise sit here as permanent "stale" noise until the 30-day prune.
 */
export function listStaleRuns(opts: {
  graceMinutes?: number;
  vertical?: string;
  db?: Database.Database;
} = {}): RunRecord[] {
  const conn = opts.db ?? getDb();
  const grace = opts.graceMinutes ?? 30;
  const cutoff = new Date(Date.now() - grace * 60_000).toISOString();

  const where: string[] = [
    "status = 'completed'",
    "verifier_state = 'pending'",
    "finished_at < ?",
    "run_id NOT LIKE 'firemarker-%'",
    HAS_CLAIMS_SQL,
  ];
  const params: unknown[] = [cutoff];
  if (opts.vertical) {
    where.push("vertical = ?");
    params.push(opts.vertical);
  }
  const sql = `
    SELECT * FROM runs
    WHERE ${where.join(" AND ")}
    ORDER BY finished_at ASC
    LIMIT 200
  `;
  const rows = conn.prepare(sql).all(...params) as RunRow[];
  return rows.map(rowToRecord);
}

/**
 * Platform-verifier writes back here after probing each claim.
 * findings cover every claim that was probed (not necessarily all claims
 * — some may be `skipped`).
 */
export function recordVerifierResult(args: {
  run_id: string;
  state: VerifierState;
  findings: VerifierFinding[];
  db?: Database.Database;
}): { rowsAffected: number } {
  const conn = args.db ?? getDb();
  const info = conn
    .prepare(
      `UPDATE runs
       SET verifier_state = ?,
           verifier_checked_at = ?,
           verifier_findings = ?
       WHERE run_id = ?`,
    )
    .run(
      args.state,
      new Date().toISOString(),
      JSON.stringify(args.findings),
      args.run_id,
    );
  // Phase 4.10: caller can detect run-not-found (silent UPDATE no-op was the
  // original verifier-write-bug — POST returned 200 success even when run_id
  // didn't match any row, so the verifier thought it had recorded findings
  // but nothing persisted).
  return { rowsAffected: info.changes };
}

/**
 * Aggregate counts for the morning rollup / verifier-dashboard.
 */
export function summariseRuns(opts: {
  vertical?: string;
  sinceHours?: number;
  db?: Database.Database;
} = {}): {
  total: number;
  by_status: Record<string, number>;
  by_verifier: Record<string, number>;
  by_agent: Record<string, number>;
} {
  const conn = opts.db ?? getDb();
  const sinceHours = opts.sinceHours ?? 24;
  const sinceISO = new Date(Date.now() - sinceHours * 3600_000).toISOString();

  const where = ["started_at >= ?", "run_id NOT LIKE 'firemarker-%'"];
  const params: unknown[] = [sinceISO];
  if (opts.vertical) {
    where.push("vertical = ?");
    params.push(opts.vertical);
  }
  const whereSql = where.join(" AND ");

  const total =
    (conn
      .prepare(`SELECT COUNT(*) AS c FROM runs WHERE ${whereSql}`)
      .get(...params) as { c: number }).c;

  const aggregate = (col: string): Record<string, number> => {
    const rows = conn
      .prepare(
        `SELECT ${col} AS k, COUNT(*) AS c
         FROM runs
         WHERE ${whereSql}
         GROUP BY ${col}`,
      )
      .all(...params) as Array<{ k: string; c: number }>;
    return Object.fromEntries(rows.map((r) => [r.k, r.c]));
  };

  return {
    total,
    by_status: aggregate("status"),
    by_verifier: aggregate("verifier_state"),
    by_agent: aggregate("agent"),
  };
}

// ─── Orchestrator run-lock ──────────────────────────────────────
//
// orch-pr-20260724-wake-mutex: server-side mutex for the platform-orchestrator
// build lane (fleet-wide WIP limit of 1). Two independent Claude Code sessions
// can start within the same minute (cron spine-tick racing a manual/signal
// trigger) and both pass the existing dev-request lease + fire-marker dedup
// before either commits anything — this closes that specific double-fire
// class. Backed by the `orchestrator_locks` table (see database/init.ts):
// one row per agent name, holding the current holder if any.
//
// Deliberately separate from the `runs` table/functions above — this is a
// transient session lock, not part of the permanent audit ledger.

/**
 * Acquire the orchestrator run-lock for `agent`. Atomic: a single
 * INSERT ... ON CONFLICT ... DO UPDATE ... WHERE statement, not a SELECT
 * followed by a separate write — that read-then-write gap is exactly the
 * TOCTOU race this lock exists to close (two independent sessions have no
 * other shared state, so this HTTP surface + SQLite's per-statement
 * atomicity is the only mutex available). SQLite executes the entire
 * INSERT...ON CONFLICT...DO UPDATE...WHERE as ONE atomic operation against
 * the DB file — there is no window between "check current holder" and
 * "write new holder" for a second caller to land in.
 *
 * Staleness is computed against wall-clock time (Date.now()), NOT SQLite's
 * own datetime('now'): `staleMinutes` is converted into an ISO-8601 UTC
 * cutoff timestamp in JS, then compared lexicographically against the
 * stored `locked_at` inside the SQL WHERE guard. That's safe because
 * ISO-8601 UTC timestamps ("...Z") sort lexicographically in the same
 * order as chronologically — so "existing row is older than N minutes" is
 * a numeric wall-clock comparison expressed as a string-range predicate,
 * not a DB-clock comparison (existing precedent: listRecentRuns/
 * summariseRuns above use the identical sinceISO-cutoff pattern).
 *
 * IMPORTANT — the staleness clock is `locked_at`, a value THIS FUNCTION
 * stamps itself (`new Date().toISOString()`, right below), never the
 * caller-supplied `started_at`. `started_at` is still stored and returned
 * as-is (useful metadata — e.g. surfaced in the `holder` object on a 409 so
 * a caller can log/display when the winning session actually started its
 * work), but it MUST NOT be used to decide staleness: it arrives verbatim
 * from the request body with no format validation beyond "non-empty
 * string" (see admin-runs.ts), so a malformed or non-standard value
 * ("not-a-date", a far-future date, a non-"Z"-suffixed offset timestamp, an
 * epoch number as a string, ...) could make a lexicographic comparison
 * behave unpredictably — in the worst case, sort as "never stale" and
 * permanently wedge the platform's one build lane. The mutex's own
 * correctness must never depend on unvalidated caller input, so the trust
 * boundary here is 100% server-controlled: `locked_at`, only.
 *
 * Returns {acquired:true} when this call now holds the lock — either a
 * fresh acquire (no prior row) or the prior holder was stale and got
 * replaced. Returns {acquired:false, holder} with the CURRENT (untouched)
 * holder's run_id/started_at when an active, non-stale lock is already
 * held by someone else — the existing row is never overwritten in that case.
 */
/**
 * Default staleness window (minutes) for an orchestrator_locks row, measured on the
 * server-stamped `locked_at`. Shared by acquireLock (a stale row may be taken over)
 * and getActiveLock (a stale row no longer counts as held), so both agree on when a
 * lease has expired.
 */
export const ORCHESTRATOR_LOCK_STALE_MINUTES = 90;

export function acquireLock(args: {
  agent: string;
  run_id: string;
  started_at: string;
  staleMinutes?: number;
  db?: Database.Database;
}): { acquired: true } | { acquired: false; holder: { run_id: string; started_at: string } } {
  const conn = args.db ?? getDb();
  const staleMinutes = args.staleMinutes ?? ORCHESTRATOR_LOCK_STALE_MINUTES;
  const staleCutoff = new Date(Date.now() - staleMinutes * 60_000).toISOString();
  const lockedAt = new Date().toISOString();

  const info = conn
    .prepare(
      `INSERT INTO orchestrator_locks (agent, run_id, started_at, locked_at)
       VALUES (@agent, @run_id, @started_at, @locked_at)
       ON CONFLICT(agent) DO UPDATE SET
         run_id = excluded.run_id,
         started_at = excluded.started_at,
         locked_at = excluded.locked_at
       WHERE orchestrator_locks.locked_at < @staleCutoff`,
    )
    .run({
      agent: args.agent,
      run_id: args.run_id,
      started_at: args.started_at,
      locked_at: lockedAt,
      staleCutoff,
    });

  if (info.changes > 0) {
    // Either a brand-new row (no prior holder) or the prior holder was
    // stale and the DO UPDATE's WHERE guard let the overwrite through.
    return { acquired: true };
  }

  // ON CONFLICT fired but the WHERE guard blocked the write: an active,
  // non-stale lock is held by someone else and was left untouched. Reading
  // it back here is safe — it's reporting, not deciding; the atomic
  // statement above already made the acquire/reject decision, so this
  // SELECT cannot reintroduce the race it's just describing the outcome of.
  const holder = conn
    .prepare(`SELECT run_id, started_at FROM orchestrator_locks WHERE agent = ?`)
    .get(args.agent) as { run_id: string; started_at: string } | undefined;

  // Defensive only — unreachable in practice: ON CONFLICT DO UPDATE only
  // no-ops when a conflicting row already exists, so `holder` is always
  // found here.
  return { acquired: false, holder: holder ?? { run_id: args.run_id, started_at: args.started_at } };
}

/**
 * Read-only: the CURRENT, non-stale holder of the lock for `agent`, or null when no
 * row exists or the row's `locked_at` is older than the stale window (same clock and
 * same cutoff rule as acquireLock — a row acquireLock would take over is not held).
 * Never writes. Throws on DB errors (e.g. table missing); callers decide how to fail.
 */
export function getActiveLock(args: {
  agent: string;
  staleMinutes?: number;
  db?: Database.Database;
}): { run_id: string; locked_at: string } | null {
  const conn = args.db ?? getDb();
  const staleMinutes = args.staleMinutes ?? ORCHESTRATOR_LOCK_STALE_MINUTES;
  const staleCutoff = new Date(Date.now() - staleMinutes * 60_000).toISOString();
  const row = conn
    .prepare(`SELECT run_id, locked_at FROM orchestrator_locks WHERE agent = ? AND locked_at >= ?`)
    .get(args.agent, staleCutoff) as { run_id: string; locked_at: string } | undefined;
  return row ?? null;
}

/**
 * Release the orchestrator run-lock for `agent`, but ONLY if `run_id`
 * matches the CURRENT holder — a stale/late release from a session that
 * already lost the race to a newer holder must not be able to clobber the
 * new holder's lock. Returns whether a row was actually deleted; releasing
 * a lock you don't hold (already released, or already lost to someone
 * else) is a no-op, not an error — same idempotent-friendly spirit as
 * recordRun() above.
 */
export function releaseLock(args: {
  agent: string;
  run_id: string;
  db?: Database.Database;
}): { released: boolean } {
  const conn = args.db ?? getDb();
  const info = conn
    .prepare(`DELETE FROM orchestrator_locks WHERE agent = ? AND run_id = ?`)
    .run(args.agent, args.run_id);
  return { released: info.changes > 0 };
}
