/**
 * boot-job-gate.ts — dev-request 2026-10-02-boot-jobber-event-loop-stall-etter-deploy.
 *
 * Right after every deploy three heavy boot jobs (boot-trust-recalc,
 * url-backfill, postal-backfill) collided on the single Node thread and
 * stalled the event loop for up to 11 s. This module holds the small shared
 * pieces that spread them out:
 *
 *   - yieldToEventLoop() / runChunked(): process a list in short slices with
 *     a macrotask yield (and optional pause) between slices.
 *   - runExclusiveBootJob(): a FIFO gate so boot jobs never run concurrently.
 *   - persisted "last completed" timestamps (table boot_job_state, created in
 *     database/init.ts) + shouldSkipRecentRun(): lets url-backfill skip a
 *     restart that happens soon after its last completed run. The two daily
 *     outreach ticks use the same table (resolveDailyJobLastRunAt) so a
 *     restart inside their send window does not run them twice in one day.
 *
 * Nothing here changes what a job computes — only when and in what slices.
 */

export const URL_BACKFILL_JOB = "url-backfill";
export const URL_BACKFILL_DEFAULT_MIN_INTERVAL_HOURS = 12;
/** url-backfill starts this long after boot (was 5 s). */
export const URL_BACKFILL_BOOT_DELAY_MS = 5 * 60 * 1000;

// ── Boot staggering (dev-request 2026-10-08-serverheng-hovedtraad-oppstart-
//    statistikk-samtaler, slice 2). Spread the heavy boot work so a deploy no
//    longer produces one long stall right after listen. Only WHEN things start
//    changes — never what they compute.
export const TRUST_RECALC_JOB = "boot-trust-recalc";
/** boot-trust-recalc starts this long after listen (was 2 s). Before url-backfill (5 min). */
export const TRUST_RECALC_BOOT_DELAY_MS = 4 * 60 * 1000;
/** boot-trust-recalc is skipped when the same formula version completed within this many hours (persisted in boot_job_state). */
export const TRUST_RECALC_MIN_INTERVAL_HOURS = 24;
/** First prewarm of the three off-thread traffic-stats scans (was immediately). */
export const TRAFFIC_PREWARM_BOOT_DELAY_MS = 60 * 1000;
/** First geocode ticks, staggered so they never start together (were all +30 s). The agents worker
// owns its +9 min constant (AGENTS_GEOCODE_BOOT_DELAY_MS). */
export const DENTAL_GEOCODE_BOOT_DELAY_MS = 3 * 60 * 1000;
export const EXPERIENCES_GEOCODE_BOOT_DELAY_MS = 6 * 60 * 1000;
/** First GSC/Bing connectivity check (services/search-console-fetch.ts, A2A 2026-10-16-gsc-bing-ai-rapporter):
 *  a few small HTTPS calls in the free slot before the 3 min geocode. It waits for runExclusiveBootJob,
 *  then makes the calls outside the gate (network waits, almost no CPU). */
export const SEARCH_CONSOLE_BOOT_DELAY_MS = 2 * 60 * 1000;
/** First check of the weekly AI citation panel (services/ai-citation/panel-job.ts, A2A
 *  2026-10-16-siteringspanel), well after every boot job above; behind AI_CITATION_PANEL_ENABLED.
 *  Like the GSC/Bing check it waits for runExclusiveBootJob, then makes its calls outside the gate. */
export const AI_CITATION_PANEL_BOOT_DELAY_MS = 15 * 60 * 1000;
/** Search Console per query and page (services/search-insights.ts, A2A 2026-12-24-sokeinnsikt-per-sok-og-side),
 *  in the free slot between the agents geocode (9 min) and the citation panel. Same pattern: waits for
 *  runExclusiveBootJob, then makes its calls outside the gate. */
export const SEARCH_INSIGHTS_BOOT_DELAY_MS = 12 * 60 * 1000;
/** Google numbers per profile for three whole months (services/profile-google-numbers.ts), right after
 *  the job above and before the citation panel. Same pattern. */
export const PROFILE_GOOGLE_BOOT_DELAY_MS = 13 * 60 * 1000;

/** Resolve on the next macrotask so queued I/O and timers can run. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function pause(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : yieldToEventLoop();
}

/**
 * Run `processSlice` over `items` in slices of at most `chunkSize` items,
 * yielding to the event loop (plus `pauseMs`, default 0 = setImmediate only)
 * between slices. `processSlice` is synchronous work and may be async.
 */
export async function runChunked<T>(
  items: readonly T[],
  processSlice: (slice: T[], startIndex: number) => void | Promise<void>,
  opts: { chunkSize: number; pauseMs?: number }
): Promise<{ chunks: number }> {
  const size = Math.max(1, Math.floor(opts.chunkSize));
  let chunks = 0;
  for (let i = 0; i < items.length; i += size) {
    if (i > 0) await pause(opts.pauseMs ?? 0);
    await processSlice(items.slice(i, i + size) as T[], i);
    chunks++;
  }
  return { chunks };
}

// ── Exclusive gate ───────────────────────────────────────────────────
let gateTail: Promise<unknown> = Promise.resolve();

/**
 * Run `fn` only after every previously queued boot job has settled. A failing
 * job never blocks the queue; its error propagates to the caller only.
 */
export function runExclusiveBootJob<R>(fn: () => R | Promise<R>): Promise<R> {
  const run = gateTail.then(() => fn());
  gateTail = run.then(() => undefined, () => undefined);
  return run;
}

// ── Persisted last-completed timestamp ───────────────────────────────
function ensureTable(db: any): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS boot_job_state (
       job TEXT PRIMARY KEY,
       last_completed_at TEXT NOT NULL
     )`
  );
}

export function getJobLastCompletedAt(db: any, job: string): Date | null {
  try {
    ensureTable(db);
    const row = db.prepare("SELECT last_completed_at FROM boot_job_state WHERE job = ?").get(job) as
      | { last_completed_at: string }
      | undefined;
    if (!row) return null;
    const t = Date.parse(row.last_completed_at);
    return Number.isNaN(t) ? null : new Date(t);
  } catch {
    return null; // unknown state must never block a job from running
  }
}

export function markJobCompleted(db: any, job: string, at: Date = new Date()): void {
  try {
    ensureTable(db);
    db.prepare(
      `INSERT INTO boot_job_state (job, last_completed_at) VALUES (?, ?)
       ON CONFLICT(job) DO UPDATE SET last_completed_at = excluded.last_completed_at`
    ).run(job, at.toISOString());
  } catch (err) {
    console.error(`[boot-job-state] could not persist completion of ${job} (non-fatal):`, err);
  }
}

/**
 * A once-a-day cron tick's effective "last run": the later of this process's
 * in-memory stamp and the persisted one, so a restart or deploy inside the
 * job's window does not run a job again that already ran today (the two
 * daily outreach sends, src/index.ts). A persisted stamp in the future (clock
 * skew) is not trusted, same rule as shouldSkipRecentRun.
 */
export function resolveDailyJobLastRunAt(db: any, job: string, inMemory: Date | null, now: Date): Date | null {
  const persisted = getJobLastCompletedAt(db, job);
  const trusted = persisted && persisted.getTime() <= now.getTime() ? persisted : null;
  if (!trusted) return inMemory;
  if (!inMemory) return trusted;
  return trusted.getTime() > inMemory.getTime() ? trusted : inMemory;
}

/** Parse the min-interval env value (hours); falls back to the default on junk. 0 disables skipping. */
export function resolveMinIntervalHours(raw: string | undefined, fallback = URL_BACKFILL_DEFAULT_MIN_INTERVAL_HOURS): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** True when the last completed run is younger than `minIntervalHours`. */
export function shouldSkipRecentRun(opts: { lastCompletedAt: Date | null; now: Date; minIntervalHours: number }): boolean {
  if (!opts.lastCompletedAt || opts.minIntervalHours <= 0) return false;
  const ageMs = opts.now.getTime() - opts.lastCompletedAt.getTime();
  if (ageMs < 0) return false; // clock skew / future stamp: do not trust it
  return ageMs < opts.minIntervalHours * 3600_000;
}

/**
 * boot_job_state key of boot-trust-recalc for one trust formula version
 * (TRUST_SCORE_FORMULA_VERSION in trust-score-service.ts). A new version has
 * no stamp yet, so the first boot after it is deployed recalculates every
 * score even when the previous version completed within the skip window.
 */
export function trustRecalcJobKey(formulaVersion: string): string {
  return `${TRUST_RECALC_JOB}@${formulaVersion}`;
}

/**
 * Schedule boot-trust-recalc: runs after `delayMs`, inside the exclusive boot
 * gate, and is skipped when the persisted last completion of the same
 * `formulaVersion` is younger than `minIntervalHours`. Completion is stamped
 * only after a successful run, so a failed recalculation is retried on the
 * next boot. Returns the timer handle.
 */
export function scheduleBootTrustRecalc(deps: {
  getDb: () => any;
  /** trust-score-service's TRUST_SCORE_FORMULA_VERSION; part of the stamp key (trustRecalcJobKey). */
  formulaVersion: string;
  recalc: () => Promise<unknown>;
  log?: (msg: string) => void;
  now?: () => Date;
  setTimeoutFn?: (fn: () => void, ms: number) => any;
  delayMs?: number;
  minIntervalHours?: number;
}): any {
  const log = deps.log ?? ((m: string) => console.log(m));
  const now = deps.now ?? (() => new Date());
  const st = deps.setTimeoutFn ?? setTimeout;
  const minHours = deps.minIntervalHours ?? TRUST_RECALC_MIN_INTERVAL_HOURS;
  const job = trustRecalcJobKey(deps.formulaVersion);
  return st(() => {
    void runExclusiveBootJob(async () => {
      const last = getJobLastCompletedAt(deps.getDb(), job);
      if (shouldSkipRecentRun({ lastCompletedAt: last, now: now(), minIntervalHours: minHours })) {
        log(`[boot-trust-recalc] skipped — last completed run ${last!.toISOString()} of formula ${deps.formulaVersion} is < ${minHours}h old`);
        return;
      }
      await deps.recalc();
      markJobCompleted(deps.getDb(), job, now());
    }).catch((err: unknown) => {
      console.error("Trust recalc failed (non-fatal):", err);
    });
  }, deps.delayMs ?? TRUST_RECALC_BOOT_DELAY_MS);
}
