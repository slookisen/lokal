'use strict';
/**
 * deploy-drift.js — pure decision logic for `.github/workflows/deploy-drift-sweep.yml`.
 *
 * Problem (dev-request 2026-11-16-fleet-gate-dispatch-sen-automerge): a merge
 * done under GITHUB_TOKEN (the fleet gate's auto-merge) fires no `push` event,
 * so fly-deploy.yml only runs if the gate itself sees the merge land within
 * its ~12 s poll and dispatches it. A later auto-merge never deploys, and prod
 * stays on an old commit until some unrelated merge dispatches a deploy.
 *
 * Safety net: on workflow_run (PR CI / gate completion, with a bounded
 * wait-and-re-evaluate loop driven by shouldKeepWaiting) and on a cron
 * backstop, compare main's head with prod's
 * /health.git_sha and dispatch fly-deploy.yml on main when main has been
 * ahead of prod for longer than GRACE_MINUTES and either
 *   - no push/workflow_dispatch run of fly-deploy.yml exists for that head sha, or
 *   - every such run only waited for a deploy window (its Deploy step was
 *     skipped), a window is open and GitHub never started the scheduled run:
 *     then one catch-up per window (dev-request 2026-12-22-deploy-drift-sweep-
 *     venter-leses-som-utfort).
 * A head whose Deploy step ever ran is never redeployed (it may have been
 * rolled back at Fly level). All decisions fail closed: anything unexpected
 * means "do nothing and say why".
 *
 * Dependency-free CommonJS so the workflow can require() it straight from the
 * checkout without `npm ci`. Unit tests: tests/deploy-drift.test.ts (wired
 * into `npm test`).
 */

/** Minutes main's head must be older than before the sweep dispatches. In the
 *  event-driven (workflow_run) mode the run re-evaluates every POLL_SECONDS, so
 *  a dispatch follows ~GRACE + 1 min after the merge; the 5-min cron is only a
 *  backstop (GitHub drops most scheduled runs). */
const GRACE_MINUTES = 10;

/** After a successful fly-deploy run for the head sha, wait this long for
 *  /health to report it before treating prod as still stale. */
const POST_DEPLOY_SETTLE_MINUTES = GRACE_MINUTES;

const SHA_RE = /^[0-9a-f]{40}$/;

/** Events that dispatch or push a specific commit for deploy (pull_request runs
 *  only build). Schedule runs count for main's head too, unless they skipped. */
const DEPLOY_EVENTS = new Set(['push', 'workflow_dispatch']);

/** Job and step names in fly-deploy.yml that tell a deploy from a wait. */
const DEPLOY_JOB = 'Deploy to Fly.io';
const DEPLOY_STEP = 'Deploy';

/** run-name of a catch-up run in fly-deploy.yml. The run list exposes no
 *  inputs, so this display_title is how a catch-up is recognised. */
const CATCHUP_TITLE = 'Fly Deploy (window catch-up)';

/** UTC hours of fly-deploy.yml's schedule. */
const WINDOW_HOURS = [0, 3, 6, 12, 15, 18, 21];

/** Minutes the scheduled run gets to start before a catch-up may replace it. */
const WINDOW_LATE_MINUTES = 20;

/** Send window, minutes of the UTC day: 06:30. It ends 09:30, but there is no
 *  09:00 window, so the 06:00 window closes here and the next opens 12:20. */
const SEND_WINDOW_START = 6 * 60 + 30;

/**
 * Catch-up window at `now` (UTC). Open from WINDOW_LATE_MINUTES after a window
 * hour until the next one; the 06:00 window closes at 06:30. No window crosses
 * midnight, since 00:00 is itself a window hour.
 * @param {number} nowMs
 * @returns {{ open: boolean, startMs: number, opensInMinutes: number }}
 *          startMs: the latest window hour; an unusable clock gives open=false, NaN.
 */
function catchupWindow(nowMs) {
  const d = new Date(nowMs);
  if (!Number.isFinite(d.getTime())) return { open: false, startMs: NaN, opensInMinutes: NaN };
  const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const minute = (nowMs - dayStart) / 60000;
  const hour = WINDOW_HOURS.filter((h) => h * 60 <= minute).pop();
  const opensAt = hour * 60 + WINDOW_LATE_MINUTES;
  const open = minute >= opensAt && !(hour === 6 && minute >= SEND_WINDOW_START);
  const nextHour = WINDOW_HOURS.find((h) => h > hour) ?? 24;
  const nextOpen = minute < opensAt ? opensAt : nextHour * 60 + WINDOW_LATE_MINUTES;
  return { open, startMs: dayStart + hour * 3600000, opensInMinutes: open ? 0 : nextOpen - minute };
}

/**
 * Did the Deploy step run in a fly-deploy run? Input: body of
 * GET actions/runs/{id}/jobs?filter=all (every attempt).
 *   'ran'     — the step ran in some attempt, whatever its conclusion
 *   'skipped' — it was skipped in every attempt that reached the deploy job
 *   'unknown' — anything else (API failure, missing job/step, truncated list);
 *               callers treat it as 'ran'
 * @returns {'ran'|'skipped'|'unknown'}
 */
function deriveDeployState(payload) {
  const jobs = payload && Array.isArray(payload.jobs) ? payload.jobs.filter(Boolean) : null;
  if (!jobs) return 'unknown';
  let skipped = false;
  let unclear = !(payload.total_count <= jobs.length);
  for (const job of jobs.filter((j) => j.name === DEPLOY_JOB)) {
    // The attempt's build-check failed: the deploy job never started.
    if (job.conclusion === 'skipped') continue;
    const steps = (Array.isArray(job.steps) ? job.steps : []).filter((st) => st && st.name === DEPLOY_STEP);
    if (steps.length === 0) unclear = true;
    for (const st of steps) {
      if (st.conclusion === 'skipped') skipped = true;
      else if (st.conclusion) return 'ran';
      else unclear = true;
    }
  }
  return skipped && !unclear ? 'skipped' : 'unknown';
}

/**
 * How far back a newest-first page of the run list is complete, in ms.
 * 0 = the page holds every run; Infinity = nothing can be proven.
 * @param {{ total_count?: number, workflow_runs?: Array<{created_at?: string}> }} page
 */
function runsCompleteSince(page) {
  const runs = page && page.workflow_runs;
  if (!Array.isArray(runs)) return Infinity;
  if (page.total_count <= runs.length) return 0;
  const oldest = Math.min(...runs.map((r) => Date.parse(r.created_at)));
  return Number.isFinite(oldest) ? oldest : Infinity;
}

const isActive = (r) => r.event !== 'pull_request' && r.status !== 'completed';
const isForSha = (r, sha) => String(r.head_sha || '').toLowerCase() === sha;
/** The run (or a later attempt of it) started at or after `ms`; missing dates count as yes. */
const startedSince = (r, ms) => !(Math.max(Date.parse(r.created_at), Date.parse(r.run_started_at || r.created_at)) < ms);
/** As startedSince, but also true for a run that was still going at `ms`. */
const touchedSince = (r, ms) => startedSince(r, ms) || !(Date.parse(r.updated_at) < ms);

/**
 * The completed runs whose deploy_state decideDeployDrift() needs: those for
 * main's head and, while a window is open, those touched since its hour.
 * Empty while a run is active (the answer is deploy_underway anyway).
 */
function runsNeedingDeployState(runs, mainSha, now) {
  const all = Array.isArray(runs) ? runs.filter(Boolean) : [];
  if (all.some(isActive)) return [];
  const win = catchupWindow(Number(now));
  const sha = String(mainSha || '').toLowerCase();
  return all.filter(
    (r) => r.event !== 'pull_request' && (isForSha(r, sha) || (win.open && touchedSince(r, win.startMs))),
  );
}

/**
 * Parse the body of GET https://rettfrabonden.com/health.
 * @param {string|null|undefined} text
 * @returns {{ ok: true, sha: string } | { ok: false, error: string }}
 */
function parseHealth(text) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, error: 'empty /health body' };
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, error: '/health is not JSON' };
  }
  const sha = body && typeof body === 'object' ? body.git_sha : undefined;
  if (typeof sha !== 'string' || !SHA_RE.test(sha.trim().toLowerCase())) {
    return { ok: false, error: '/health has no valid 40-hex git_sha' };
  }
  return { ok: true, sha: sha.trim().toLowerCase() };
}

/**
 * Decide whether the sweep should dispatch fly-deploy.yml on main.
 *
 * @param {object} input
 * @param {string} input.mainSha               main's head sha
 * @param {string|null} input.mainCommittedAt  ISO committer date of main's head
 * @param {{ok:boolean, sha?:string, error?:string}} input.health  parseHealth() result
 *        (or {ok:false, error} when the fetch itself failed)
 * @param {string|null} input.compareStatus    status of GET compare/{prod}...{main}
 *        ('ahead' | 'identical' | 'behind' | 'diverged'), null if the call failed
 * @param {Array<{event:string, status:string, conclusion:string|null, head_sha:string, display_title?:string,
 *   created_at?:string, run_started_at?:string, updated_at?:string, deploy_state?:string}>} input.runs
 *        recent fly-deploy.yml runs (any event; pull_request runs are ignored).
 *        deploy_state is deriveDeployState() of the run; missing counts as 'ran'.
 *        Once the head's Deploy step has run (any conclusion), prod lagging
 *        behind it is a failure or a deliberate rollback, which a human
 *        resolves — the sweep never redeploys over it.
 * @param {boolean} [input.headRunsComplete]   input.runs holds every run for main's head
 * @param {number} [input.runsCompleteSince]   input.runs holds every deploying run created after this (ms)
 * @param {Date|number} input.now
 * @param {number} [input.graceMinutes]
 * @returns {{ action: 'dispatch'|'noop', reason: string, level: 'info'|'warning', code: string }}
 *          `code` is a stable machine tag for the branch taken (used by shouldKeepWaiting).
 *          Code `dispatch_catchup`: dispatch with the window_catchup input.
 *          Code `awaiting_window` also carries opensInMinutes.
 */
function decideDeployDrift(input) {
  const grace = typeof input.graceMinutes === 'number' ? input.graceMinutes : GRACE_MINUTES;
  const nowMs = input.now instanceof Date ? input.now.getTime() : Number(input.now);
  const mainSha = String(input.mainSha || '').toLowerCase();
  const noop = (reason, level = 'info', code = 'other') => ({ action: 'noop', reason, level, code });

  if (!SHA_RE.test(mainSha)) return noop(`main head sha unknown (${input.mainSha || 'empty'})`, 'warning', 'main_sha_unknown');

  const health = input.health || { ok: false, error: 'no /health result' };
  if (!health.ok) return noop(`prod /health unusable: ${health.error || 'unknown error'} — fail closed`, 'warning', 'health_unusable');
  const prodSha = String(health.sha).toLowerCase();

  if (prodSha === mainSha) return noop(`prod runs main head ${short(mainSha)} — in sync`, 'info', 'in_sync');

  const status = input.compareStatus;
  if (status === 'identical') return noop(`compare says ${short(prodSha)}...${short(mainSha)} identical`, 'info', 'identical');
  if (status !== 'ahead') {
    return noop(
      `compare ${short(prodSha)}...${short(mainSha)} is "${status || 'unavailable'}" — main is not strictly ahead of prod; never deploy backwards or over a rollback`,
      'warning',
      'not_ahead',
    );
  }

  // Any non-pull_request run that is not finished counts as a deploy underway
  // (pull_request runs are build-checks and never deploy).
  const allRuns = Array.isArray(input.runs) ? input.runs.filter(Boolean) : [];
  const active = allRuns.find(isActive);
  if (active) {
    return noop(`a fly-deploy run (${active.event}) is already ${active.status} for ${short(active.head_sha)} — deploy underway`, 'info', 'deploy_underway');
  }

  // Completed runs for main's head. A run that only waited for a window is
  // green with its Deploy step skipped; every other run counts as a deploy.
  const onHead = allRuns.filter((r) => r.event !== 'pull_request' && isForSha(r, mainSha));
  const onlyWaited = (r) => r.deploy_state === 'skipped' && r.conclusion === 'success';
  const forHead = onHead.filter((r) => (DEPLOY_EVENTS.has(r.event) || r.event === 'schedule') && !onlyWaited(r));
  const waited = onHead.some((r) => DEPLOY_EVENTS.has(r.event) && onlyWaited(r));
  if (forHead.length > 0) {
    // Settle window first: right after a deploy (e.g. the gate's own dispatch),
    // /health may simply not have caught up yet — no warning noise.
    const recentSuccess = forHead.find(
      (r) => r.conclusion === 'success' && r.updated_at &&
        nowMs - Date.parse(r.updated_at) < POST_DEPLOY_SETTLE_MINUTES * 60000,
    );
    if (recentSuccess) {
      return noop(
        `fly-deploy (${recentSuccess.event}) for ${short(mainSha)} succeeded <${POST_DEPLOY_SETTLE_MINUTES} min ago — waiting for /health to catch up`,
        'info',
        'settling',
      );
    }
    const bad = forHead.find((r) => r.conclusion !== 'success');
    if (bad) {
      return noop(
        `fly-deploy (${bad.event}) for ${short(mainSha)} already concluded "${bad.conclusion}" — not redispatching (no loop); needs a human`,
        'warning',
        'head_deploy_failed',
      );
    }
    // A successful deploy of the head exists, yet prod reports an older
    // ancestor: most likely a Fly-level rollback (`fly releases rollback` /
    // `fly deploy --image`). Redeploying would undo the rollback.
    return noop(
      `prod ${short(prodSha)} is behind main ${short(mainSha)}, which was already deployed once (${forHead[0].event}, "${forHead[0].conclusion}", Deploy step ${forHead[0].deploy_state === 'ran' ? 'ran' : 'state unknown, counted as run'}) — either that deploy never took effect or prod was rolled back (possible Fly rollback); not redispatching, a human decides`,
      'warning',
      'head_already_deployed',
    );
  }

  const win = catchupWindow(nowMs);
  if (waited) {
    if (!win.open) {
      return {
        ...noop(`main ${short(mainSha)} waits for a deploy window — no catch-up now (next opens in ${Math.ceil(win.opensInMinutes)} min)`, 'info', 'awaiting_window'),
        opensInMinutes: win.opensInMinutes,
      };
    }
    const since = `${new Date(win.startMs).toISOString().slice(11, 16)}Z`;
    if (input.headRunsComplete !== true || !(input.runsCompleteSince < win.startMs)) {
      return noop(`main ${short(mainSha)} waits for a deploy window, but the run list does not reach back to ${since} — fail closed`, 'warning', 'runs_incomplete');
    }
    const used = allRuns.find((r) => r.event !== 'pull_request' && (
      ((r.event === 'schedule' || r.display_title === CATCHUP_TITLE) && startedSince(r, win.startMs)) ||
      (r.deploy_state !== 'skipped' && touchedSince(r, win.startMs))));
    if (used) {
      const what = used.display_title === CATCHUP_TITLE ? 'catch-up' : used.event;
      return noop(`main ${short(mainSha)} waits for the next deploy window — the ${since} one already had a ${what} run (${short(used.head_sha)}, deploy ${used.deploy_state || 'unknown'})`, 'info', 'window_used');
    }
  }

  const committedMs = input.mainCommittedAt ? Date.parse(input.mainCommittedAt) : NaN;
  if (!Number.isFinite(committedMs)) return noop('main head commit date unknown — fail closed', 'warning', 'commit_date_unknown');
  const ageMin = (nowMs - committedMs) / 60000;
  if (ageMin < grace) {
    return noop(`main ${short(mainSha)} is ahead of prod ${short(prodSha)} but only ${ageMin.toFixed(1)} min old (grace ${grace} min) — letting the normal deploy path win`, 'info', 'within_grace');
  }

  if (waited) {
    return {
      action: 'dispatch',
      reason: `main ${short(mainSha)} ahead of prod ${short(prodSha)} has only waited for a deploy window, and the one open since ${new Date(win.startMs).toISOString()} got no scheduled run — dispatching one catch-up of fly-deploy.yml on main`,
      level: 'warning',
      code: 'dispatch_catchup',
    };
  }

  return {
    action: 'dispatch',
    reason: `main ${short(mainSha)} ahead of prod ${short(prodSha)} for ${ageMin.toFixed(1)} min (> grace ${grace} min) with no deploy run ever for that sha — dispatching fly-deploy.yml on main`,
    level: 'warning',
    code: 'dispatch',
  };
}

/** Event-driven (workflow_run) mode: hard cap on how long one sweep run keeps
 *  re-evaluating. Sized so a merge landing at the start of the wait is
 *  dispatched within GRACE_MINUTES + one poll. Job timeout-minutes is above it. */
const MAX_WAIT_MINUTES = 18;

/** While prod == main and an open PR into main has auto-merge enabled, keep
 *  waiting for that merge to land for at most this long. A merge landing
 *  inside this window still has GRACE_MINUTES (+ one poll) of budget left
 *  under MAX_WAIT_MINUTES, so the same run can dispatch it. */
const AUTO_MERGE_WAIT_MINUTES = MAX_WAIT_MINUTES - GRACE_MINUTES - 1;

/** Seconds between re-evaluations in event-driven mode. */
const POLL_SECONDS = 60;

/**
 * Count open PRs into main that have auto-merge enabled (GET /pulls items).
 * Pure: takes the list the workflow fetched.
 * @param {Array<{state?:string, draft?:boolean, auto_merge?:object|null, base?:{ref?:string}}>|null|undefined} pulls
 * @returns {number}
 */
function countPendingAutoMerge(pulls) {
  if (!Array.isArray(pulls)) return 0;
  return pulls.filter(
    (p) => p && (p.state === undefined || p.state === 'open') && p.auto_merge != null &&
      (!p.base || p.base.ref === undefined || p.base.ref === 'main'),
  ).length;
}

/**
 * Event-driven mode loop control: after a decideDeployDrift() result, should
 * the sweep run sleep POLL_SECONDS and evaluate again?
 *
 * Only three states are worth waiting on; everything else is terminal:
 *   - `within_grace`: main is ahead of prod but younger than the grace period —
 *     re-evaluating later turns this into `dispatch` (or the normal deploy path
 *     catches up, giving `in_sync` / `deploy_underway`).
 *   - `in_sync` with an open auto-merge PR into main: the merge may land
 *     without any event; wait (at most AUTO_MERGE_WAIT_MINUTES) to see it.
 *   - `awaiting_window`, when the window opens before the wait budget runs out.
 * Terminal: `dispatch` / `dispatch_catchup` (caller dispatches once), `deploy_underway` (that run's
 * completion re-triggers the sweep via workflow_run), already deployed /
 * settling / failed, `window_used`, behind/diverged, and every fail-closed error.
 *
 * @param {{action:string, code?:string, opensInMinutes?:number}} decision
 * @param {object} ctx
 * @param {number} ctx.pendingAutoMerge  countPendingAutoMerge() result
 * @param {Date|number} ctx.startedAt    when this sweep run started evaluating
 * @param {Date|number} ctx.now
 * @param {number} [ctx.maxWaitMinutes]
 * @param {number} [ctx.autoMergeWaitMinutes]
 * @param {number} [ctx.pollSeconds]
 * @returns {{ wait: boolean, reason: string }}
 */
function shouldKeepWaiting(decision, ctx) {
  const c = ctx || {};
  const toMs = (v) => (v instanceof Date ? v.getTime() : Number(v));
  const maxWait = typeof c.maxWaitMinutes === 'number' ? c.maxWaitMinutes : MAX_WAIT_MINUTES;
  const mergeWait = typeof c.autoMergeWaitMinutes === 'number' ? c.autoMergeWaitMinutes : AUTO_MERGE_WAIT_MINUTES;
  const poll = typeof c.pollSeconds === 'number' ? c.pollSeconds : POLL_SECONDS;
  const startedMs = toMs(c.startedAt);
  const nowMs = toMs(c.now);
  if (!decision || typeof decision !== 'object') return { wait: false, reason: 'no decision — stop' };
  if (decision.action === 'dispatch') return { wait: false, reason: 'dispatch decided — stop and dispatch once' };
  if (!Number.isFinite(startedMs) || !Number.isFinite(nowMs)) return { wait: false, reason: 'clock unknown — stop' };
  const elapsedMin = (nowMs - startedMs) / 60000;
  // Only wait if one more poll still fits under the cap.
  if (elapsedMin + poll / 60 > maxWait) {
    return { wait: false, reason: `wait budget ${maxWait} min used up (${elapsedMin.toFixed(1)} min) — stop; schedule backstop remains` };
  }
  if (decision.code === 'within_grace') {
    return { wait: true, reason: 'main ahead of prod but within grace — re-evaluate' };
  }
  if (decision.code === 'awaiting_window' && elapsedMin + decision.opensInMinutes + poll / 60 <= maxWait) {
    return { wait: true, reason: 'a deploy window opens within the wait budget — re-evaluate' };
  }
  if (decision.code === 'in_sync') {
    const pending = Number(c.pendingAutoMerge) || 0;
    if (pending <= 0) return { wait: false, reason: 'prod == main and no open auto-merge PR into main — nothing to wait for' };
    if (elapsedMin + poll / 60 > mergeWait) {
      return { wait: false, reason: `prod == main; ${pending} auto-merge PR(s) still open after ${mergeWait} min — stop; a later trigger or the schedule picks the merge up` };
    }
    return { wait: true, reason: `prod == main; ${pending} open auto-merge PR(s) into main — waiting for a merge to land` };
  }
  return { wait: false, reason: `terminal state (${decision.code || 'unknown'}) — stop` };
}

function short(sha) {
  return String(sha || '?').slice(0, 7);
}

module.exports = {
  GRACE_MINUTES,
  POST_DEPLOY_SETTLE_MINUTES,
  MAX_WAIT_MINUTES,
  AUTO_MERGE_WAIT_MINUTES,
  POLL_SECONDS,
  CATCHUP_TITLE,
  DEPLOY_JOB,
  DEPLOY_STEP,
  WINDOW_HOURS,
  parseHealth,
  catchupWindow,
  deriveDeployState,
  runsCompleteSince,
  runsNeedingDeployState,
  decideDeployDrift,
  countPendingAutoMerge,
  shouldKeepWaiting,
};
