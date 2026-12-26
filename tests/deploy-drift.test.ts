/**
 * deploy-drift.test.ts — unit tests for scripts/deploy-drift.js, the decision
 * logic behind .github/workflows/deploy-drift-sweep.yml
 * (dev-request 2026-11-16-fleet-gate-dispatch-sen-automerge).
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx tests/deploy-drift.test.ts
 *   2. Wired into the gate: tests/test.ts calls runDeployDriftTests() and
 *      folds its pass/fail counts into the `npm test` summary.
 */

import * as fs from "fs";
import * as path from "path";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const drift = require("../scripts/deploy-drift.js") as {
  GRACE_MINUTES: number;
  parseHealth: (text: unknown) => { ok: boolean; sha?: string; error?: string };
  MAX_WAIT_MINUTES: number;
  AUTO_MERGE_WAIT_MINUTES: number;
  POLL_SECONDS: number;
  decideDeployDrift: (input: Record<string, unknown>) => { action: string; reason: string; level: string; code: string };
  CATCHUP_TITLE: string;
  DEPLOY_JOB: string;
  DEPLOY_STEP: string;
  WINDOW_HOURS: number[];
  catchupWindow: (nowMs: number) => { open: boolean; startMs: number; opensInMinutes: number };
  deriveDeployState: (payload: unknown) => string;
  runsCompleteSince: (page: unknown) => number;
  runsNeedingDeployState: (runs: unknown, mainSha: string, now: Date) => Array<Record<string, unknown>>;
  countPendingAutoMerge: (pulls: unknown) => number;
  shouldKeepWaiting: (
    decision: { action: string; code?: string } | null,
    ctx: Record<string, unknown>,
  ) => { wait: boolean; reason: string };
};

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const MAIN = "a".repeat(40);
const PROD = "b".repeat(40);
const NOW = new Date("2026-11-16T19:00:00Z");
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60000).toISOString();

function base(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mainSha: MAIN,
    mainCommittedAt: minsAgo(30),
    health: { ok: true, sha: PROD },
    compareStatus: "ahead",
    runs: [],
    now: NOW,
    ...over,
  };
}

export function runDeployDriftTests(opts: { log?: boolean } = {}): TestSummary {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function expectAction(input: Record<string, unknown>, expected: string, label: string): void {
    const d = drift.decideDeployDrift(input);
    if (d.action === expected) {
      passed++;
      if (log) console.log(`  ok ${label} — ${d.reason}`);
    } else {
      failed++;
      const msg = `✗ ${label}: expected ${expected}, got ${d.action} (${d.reason})`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
      if (log) console.log(`  ✗ ${label}`);
    }
  }

  // Grace + cron interval must stay within the 15-min detection budget (cron is
  // now only a backstop; the event-driven path is bounded by MAX_WAIT_MINUTES).
  assertTrue(drift.GRACE_MINUTES + 5 <= 15, "GRACE_MINUTES + 5-min cron <= 15 min");

  // parseHealth
  assertTrue(drift.parseHealth(JSON.stringify({ git_sha: MAIN })).sha === MAIN, "parseHealth: valid git_sha");
  assertTrue(!drift.parseHealth("<html>").ok, "parseHealth: non-JSON → not ok");
  assertTrue(!drift.parseHealth(JSON.stringify({ status: "ok" })).ok, "parseHealth: missing git_sha → not ok");
  assertTrue(!drift.parseHealth(JSON.stringify({ git_sha: "97f584c" })).ok, "parseHealth: short sha → not ok");
  assertTrue(!drift.parseHealth("").ok, "parseHealth: empty → not ok");

  // decideDeployDrift
  expectAction(base({ health: { ok: true, sha: MAIN }, compareStatus: null }), "noop", "prod == main → noop");
  expectAction(base({ compareStatus: "identical" }), "noop", "compare identical → noop");
  expectAction(base({ mainCommittedAt: minsAgo(3) }), "noop", "ahead + within grace → noop");
  expectAction(base(), "dispatch", "ahead + past grace + no runs → dispatch");
  expectAction(
    base({ runs: [{ event: "pull_request", status: "in_progress", conclusion: null, head_sha: "c".repeat(40) }] }),
    "dispatch",
    "pull_request run in progress does not block",
  );
  expectAction(
    base({ runs: [{ event: "workflow_dispatch", status: "in_progress", conclusion: null, head_sha: "e".repeat(40) }] }),
    "noop",
    "deploy in progress on another sha → noop",
  );
  expectAction(
    base({ runs: [{ event: "push", status: "queued", conclusion: null, head_sha: MAIN }] }),
    "noop",
    "deploy queued → noop",
  );
  expectAction(base({ compareStatus: "behind" }), "noop", "behind → noop (never deploy backwards)");
  expectAction(base({ compareStatus: "diverged" }), "noop", "diverged → noop");
  expectAction(base({ compareStatus: null }), "noop", "compare unavailable → noop");
  expectAction(
    base({ runs: [{ event: "workflow_dispatch", status: "completed", conclusion: "failure", head_sha: MAIN, updated_at: minsAgo(20) }] }),
    "noop",
    "failed run for same sha → noop (no loop)",
  );
  expectAction(
    base({ runs: [{ event: "workflow_dispatch", status: "completed", conclusion: "success", head_sha: MAIN, updated_at: minsAgo(20) }] }),
    "noop",
    "already dispatched for this sha → noop (at most once)",
  );
  expectAction(
    base({ runs: [{ event: "push", status: "completed", conclusion: "success", head_sha: MAIN, updated_at: minsAgo(2) }] }),
    "noop",
    "push deploy just succeeded → noop (settling)",
  );
  expectAction(
    base({ runs: [{ event: "push", status: "completed", conclusion: "success", head_sha: MAIN, updated_at: minsAgo(25) }] }),
    "noop",
    "old successful push deploy but prod still stale → noop (head already deployed once; human decides)",
  );
  {
    // B1: push deployed head H, operator then rolled prod back to ancestor P
    // (fly releases rollback / fly deploy --image). compare P...H = ahead, no
    // workflow_dispatch run for H. The sweep must NOT redeploy over the rollback.
    const input = base({
      mainCommittedAt: minsAgo(120),
      runs: [
        { event: "push", status: "completed", conclusion: "success", head_sha: MAIN, updated_at: minsAgo(90) },
        { event: "push", status: "completed", conclusion: "success", head_sha: PROD, updated_at: minsAgo(200) },
      ],
    });
    expectAction(input, "noop", "Fly rollback to ancestor after successful push deploy → noop (never redeploy over rollback)");
    const d = drift.decideDeployDrift(input);
    assertTrue(d.level === "warning" && /rollback/.test(d.reason) && /human/.test(d.reason), "rollback noop is a warning naming rollback + human");
  }
  {
    const d = drift.decideDeployDrift(
      base({ runs: [{ event: "workflow_dispatch", status: "completed", conclusion: "success", head_sha: MAIN, updated_at: minsAgo(3) }] }),
    );
    assertTrue(d.action === "noop" && d.level === "info" && /catch up/.test(d.reason), "gate dispatch just succeeded → info settling noop (settle checked before human warning)");
  }
  expectAction(
    base({ runs: [{ event: "push", status: "completed", conclusion: "failure", head_sha: MAIN, updated_at: minsAgo(20) }] }),
    "noop",
    "push run for head concluded failure → noop",
  );
  expectAction(
    base({ runs: [{ event: "push", status: "completed", conclusion: "cancelled", head_sha: MAIN, updated_at: minsAgo(20) }] }),
    "noop",
    "push run for head concluded cancelled → noop",
  );
  expectAction(
    base({ runs: [{ event: "push", status: "queued", conclusion: null, head_sha: "d".repeat(40) }] }),
    "noop",
    "queued run on another sha → noop (deploy underway)",
  );
  expectAction(
    base({ runs: [{ event: "pull_request", status: "completed", conclusion: "success", head_sha: MAIN, updated_at: minsAgo(20) }] }),
    "dispatch",
    "completed pull_request build-check for head does not count as a deploy",
  );
  expectAction(
    base({ runs: [{ event: "workflow_dispatch", status: "completed", conclusion: "failure", head_sha: PROD, updated_at: minsAgo(40) }] }),
    "dispatch",
    "failed run for an OLDER sha does not block the new head",
  );
  expectAction(base({ health: { ok: false, error: "/health HTTP 503" } }), "noop", "health error → noop");
  expectAction(base({ health: drift.parseHealth("not json") }), "noop", "health non-JSON → noop");
  expectAction(base({ mainCommittedAt: null }), "noop", "unknown commit date → noop");
  expectAction(base({ mainSha: "" }), "noop", "unknown main sha → noop");

  // decision codes (stable tags consumed by shouldKeepWaiting)
  const code = (over: Record<string, unknown>) => drift.decideDeployDrift(base(over)).code;
  assertTrue(code({ health: { ok: true, sha: MAIN } }) === "in_sync", "code: prod == main → in_sync");
  assertTrue(code({ mainCommittedAt: minsAgo(3) }) === "within_grace", "code: ahead within grace → within_grace");
  assertTrue(code({}) === "dispatch", "code: dispatch → dispatch");
  assertTrue(code({ compareStatus: "diverged" }) === "not_ahead", "code: diverged → not_ahead");
  assertTrue(code({ compareStatus: "behind" }) === "not_ahead", "code: behind → not_ahead");
  assertTrue(code({ health: { ok: false, error: "x" } }) === "health_unusable", "code: health error → health_unusable");
  assertTrue(
    code({ runs: [{ event: "workflow_dispatch", status: "in_progress", conclusion: null, head_sha: MAIN }] }) === "deploy_underway",
    "code: run in progress → deploy_underway",
  );
  assertTrue(
    code({ runs: [{ event: "push", status: "completed", conclusion: "success", head_sha: MAIN, updated_at: minsAgo(60) }] }) === "head_already_deployed",
    "code: head deployed once, prod older → head_already_deployed",
  );

  // countPendingAutoMerge
  assertTrue(drift.countPendingAutoMerge(null) === 0, "countPendingAutoMerge: null → 0");
  assertTrue(
    drift.countPendingAutoMerge([
      { state: "open", auto_merge: { merge_method: "squash" }, base: { ref: "main" } },
      { state: "open", auto_merge: null, base: { ref: "main" } },
      { state: "open", auto_merge: { merge_method: "squash" }, base: { ref: "intl-staging" } },
      { state: "closed", auto_merge: { merge_method: "squash" }, base: { ref: "main" } },
    ]) === 1,
    "countPendingAutoMerge: only open auto-merge PRs into main count",
  );

  // shouldKeepWaiting — event-driven loop control
  const T0 = NOW.getTime();
  const at = (m: number) => new Date(T0 + m * 60000);
  const wait = (over: Record<string, unknown>, ctx: Record<string, unknown>) =>
    drift.shouldKeepWaiting(drift.decideDeployDrift(base(over)), { startedAt: at(0), now: at(0), pendingAutoMerge: 0, ...ctx }).wait;
  assertTrue(drift.MAX_WAIT_MINUTES <= 18, "MAX_WAIT_MINUTES <= 18");
  assertTrue(
    drift.AUTO_MERGE_WAIT_MINUTES + drift.GRACE_MINUTES + drift.POLL_SECONDS / 60 <= drift.MAX_WAIT_MINUTES,
    "a merge landing inside the auto-merge wait still fits grace + one poll under the cap",
  );
  assertTrue(!wait({ health: { ok: true, sha: MAIN } }, {}), "pre-check: prod == main, no auto-merge PR → exit immediately");
  assertTrue(wait({ health: { ok: true, sha: MAIN } }, { pendingAutoMerge: 2 }), "prod == main + open auto-merge PR → wait");
  assertTrue(
    !wait({ health: { ok: true, sha: MAIN } }, { pendingAutoMerge: 1, now: at(drift.AUTO_MERGE_WAIT_MINUTES) }),
    "prod == main + auto-merge PR past auto-merge wait budget → stop",
  );
  assertTrue(wait({ mainCommittedAt: minsAgo(3) }, {}), "within grace → wait");
  assertTrue(wait({ mainCommittedAt: minsAgo(3) }, { now: at(10) }), "within grace at 10 min elapsed → still wait");
  assertTrue(!wait({ mainCommittedAt: minsAgo(3) }, { now: at(17.5) }), "within grace but cap reached → stop");
  assertTrue(!wait({}, {}), "dispatch → stop (caller dispatches once)");
  assertTrue(!wait({ compareStatus: "diverged" }, { pendingAutoMerge: 3 }), "diverged → stop (never deploy backwards)");
  assertTrue(!wait({ compareStatus: null }, {}), "compare unavailable → stop (fail closed)");
  assertTrue(!wait({ health: { ok: false, error: "/health HTTP 503" } }, { pendingAutoMerge: 1 }), "health fetch failure → stop (fail closed)");
  assertTrue(
    !wait({ runs: [{ event: "workflow_dispatch", status: "in_progress", conclusion: null, head_sha: MAIN }] }, {}),
    "deploy underway → stop (its completion re-triggers the sweep)",
  );
  assertTrue(
    !wait({ runs: [{ event: "workflow_dispatch", status: "completed", conclusion: "success", head_sha: MAIN, updated_at: minsAgo(60) }] }, {}),
    "head already deployed (possible rollback) → stop",
  );
  assertTrue(
    !wait({ runs: [{ event: "push", status: "completed", conclusion: "failure", head_sha: MAIN, updated_at: minsAgo(20) }] }, {}),
    "head deploy failed → stop (no loop)",
  );
  assertTrue(!drift.shouldKeepWaiting(null, { startedAt: at(0), now: at(0) }).wait, "no decision → stop");
  assertTrue(
    !drift.shouldKeepWaiting({ action: "noop", code: "within_grace" }, { startedAt: "x", now: at(0) }).wait,
    "unknown clock → stop",
  );

  // ── Waiting vs deployed (dev-request 2026-12-22-deploy-drift-sweep-venter-leses-som-utfort) ──

  // deriveDeployState
  const step = (conclusion: string | null) => ({ name: "Deploy", conclusion });
  const job = (steps: unknown[], conclusion = "success", name = "Deploy to Fly.io") => ({ name, conclusion, steps });
  const state = (jobs: unknown[], total = jobs.length) => drift.deriveDeployState({ total_count: total, jobs });
  const buildJob = job([{ name: "Run tests", conclusion: "success" }], "success", "Type-check + tests");
  assertTrue(state([buildJob, job([step("skipped")])]) === "skipped", "state: Deploy skipped → skipped");
  for (const c of ["success", "failure", "cancelled"]) {
    assertTrue(state([buildJob, job([step(c)], c)]) === "ran", `state: Deploy ${c} → ran`);
  }
  assertTrue(state([job([step("success")]), job([step("skipped")])]) === "ran", "state: any attempt that deployed → ran");
  assertTrue(state([job([], "skipped"), job([step("skipped")])]) === "skipped", "state: attempt 1 failed build-check, attempt 2 waited → skipped");
  assertTrue(state([job([], "skipped")]) === "unknown", "state: deploy job never started → unknown");
  assertTrue(state([buildJob]) === "unknown", "state: no deploy job → unknown");
  assertTrue(state([job([{ name: "Smoke test", conclusion: "skipped" }])]) === "unknown", "state: no Deploy step → unknown");
  assertTrue(state([job([step(null)])]) === "unknown", "state: Deploy without conclusion → unknown");
  assertTrue(state([job([step("skipped")])], 2) === "unknown", "state: truncated job list → unknown");
  assertTrue(drift.deriveDeployState(null) === "unknown" && drift.deriveDeployState({ jobs: "x" }) === "unknown", "state: other shape → unknown");

  // catchupWindow boundaries (UTC)
  const utc = (hhmm: string, day = "2026-12-22") => new Date(`${day}T${hhmm}:00Z`);
  const isOpen = (hhmm: string) => drift.catchupWindow(utc(hhmm).getTime()).open;
  const boundaries: Array<[string, boolean]> = [
    ["00:00", false], ["00:19", false], ["00:20", true], ["02:59", true], ["03:00", false],
    ["06:19", false], ["06:20", true], ["06:29", true], ["06:30", false], ["09:00", false], ["09:20", false],
    ["09:30", false], ["11:59", false], ["12:00", false], ["12:19", false], ["12:20", true], ["14:59", true],
    ["15:00", false], ["21:20", true], ["23:59", true],
  ];
  for (const [t, want] of boundaries) assertTrue(isOpen(t) === want, `window ${t}Z → ${want ? "open" : "closed"}`);
  assertTrue(drift.catchupWindow(utc("00:20", "2026-12-23").getTime()).startMs === utc("00:00", "2026-12-23").getTime(), "after midnight the window starts at 00:00 of the new day");
  assertTrue(drift.catchupWindow(utc("06:30").getTime()).opensInMinutes === 350, "06:30 → opens in 350 min (12:20)");
  assertTrue(!drift.catchupWindow(NaN).open, "unusable clock → closed");

  // runsCompleteSince
  const page = (total: number | undefined, ...created: string[]) => ({ total_count: total, workflow_runs: created.map((c) => ({ created_at: c })) });
  assertTrue(drift.runsCompleteSince(page(1, minsAgo(5))) === 0, "page holds every run → complete");
  assertTrue(drift.runsCompleteSince(page(9, minsAgo(5), minsAgo(50))) === Date.parse(minsAgo(50)), "full page → complete back to its oldest run");
  assertTrue(drift.runsCompleteSince(page(9)) === Infinity && drift.runsCompleteSince(null) === Infinity, "nothing provable → Infinity");
  assertTrue(drift.runsCompleteSince(page(undefined, minsAgo(5))) === Date.parse(minsAgo(5)), "missing total_count → only as far as the page goes");

  // Decisions for a head that has only waited. Times are UTC on 2026-12-22.
  const run = (event: string, hhmm: string, over: Record<string, unknown> = {}) => ({
    id: `${event}-${hhmm}`, event, status: "completed", conclusion: "success", head_sha: MAIN, display_title: "Fly Deploy",
    created_at: utc(hhmm).toISOString(), run_started_at: utc(hhmm).toISOString(),
    updated_at: new Date(utc(hhmm).getTime() + 6 * 60000).toISOString(), deploy_state: "skipped", ...over,
  });
  const OTHER = "c".repeat(40);
  const waitedRun = run("workflow_dispatch", "10:00");
  const waiting = (hhmm: string, extra: unknown[] = [], over: Record<string, unknown> = {}) =>
    drift.decideDeployDrift(base({
      now: utc(hhmm), mainCommittedAt: utc("09:58").toISOString(), runs: [waitedRun, ...extra],
      headRunsComplete: true, runsCompleteSince: 0, ...over,
    }));
  const expectCode = (d: { action: string; code: string; reason: string }, want: string, label: string) =>
    assertTrue(d.code === want && (d.action === "dispatch") === want.startsWith("dispatch"), `${label} → ${want} (got ${d.action}/${d.code}: ${d.reason})`);

  // AC1 + AC2
  expectCode(waiting("11:00"), "awaiting_window", "AC1: head only waited, window closed");
  expectCode(waiting("12:19"), "awaiting_window", "AC2: 12:19");
  expectCode(waiting("12:20"), "dispatch_catchup", "AC2: 12:20, no scheduled run");
  expectCode(waiting("14:59"), "dispatch_catchup", "AC2: 14:59, no scheduled run");
  expectCode(waiting("15:00"), "awaiting_window", "AC2: 15:00");
  {
    const early = { runs: [run("workflow_dispatch", "05:00")], mainCommittedAt: utc("04:58").toISOString() };
    expectCode(waiting("06:20", [], early), "dispatch_catchup", "AC2: 06:20");
    for (const t of ["06:30", "08:00", "09:30", "11:59"]) expectCode(waiting(t, [], early), "awaiting_window", `AC2: ${t}`);
  }
  // Midnight: a 21:00-window merge, evaluated in the 00:00 window of the next day.
  const midnight = (extra: unknown[]) => waiting("00:00", extra, { now: utc("00:20", "2026-12-23") });
  expectCode(midnight([run("schedule", "21:05"), run("workflow_dispatch", "21:30", { display_title: drift.CATCHUP_TITLE })]), "dispatch_catchup", "midnight: runs in the 21:00 window do not block the 00:00 one");
  expectCode(midnight([run("schedule", "21:05", { created_at: "2026-12-23T00:10:00Z" })]), "window_used", "midnight: a scheduled run at 00:10 blocks");

  // A scheduled run since the window hour, in any state and for any sha, blocks.
  expectCode(waiting("13:30", [run("schedule", "13:10", { status: "queued", conclusion: null, head_sha: OTHER })]), "deploy_underway", "schedule queued");
  expectCode(waiting("13:30", [run("schedule", "13:10", { head_sha: OTHER })]), "window_used", "schedule completed on another sha");
  expectCode(waiting("13:30", [run("schedule", "13:10")]), "window_used", "schedule skipped on head");
  expectCode(waiting("13:30", [run("schedule", "07:40", { head_sha: OTHER })]), "dispatch_catchup", "schedule before the window hour does not block");
  // A deploy since the window hour blocks; a wait does not.
  expectCode(waiting("13:30", [run("push", "12:40", { head_sha: OTHER, deploy_state: "ran" })]), "window_used", "other sha deployed in this window");
  expectCode(waiting("13:30", [run("push", "11:58", { head_sha: OTHER, deploy_state: "ran" })]), "window_used", "deploy that ended after the window hour");
  expectCode(waiting("13:30", [run("push", "12:40", { head_sha: OTHER, deploy_state: "unknown" })]), "window_used", "AC4: unknown state in this window");
  expectCode(waiting("13:30", [run("workflow_dispatch", "12:40", { head_sha: OTHER })]), "dispatch_catchup", "another sha that only waited");
  expectCode(waiting("13:30", [run("push", "12:40", { head_sha: OTHER, created_at: undefined, deploy_state: "ran" })]), "window_used", "missing created_at counts as this window");
  expectCode(waiting("13:30", [run("pull_request", "12:40", { head_sha: OTHER, deploy_state: undefined })]), "dispatch_catchup", "pull_request run is ignored");

  // AC3: one catch-up per window
  const tried = run("workflow_dispatch", "12:25", { display_title: drift.CATCHUP_TITLE });
  expectCode(waiting("12:40", [tried]), "window_used", "AC3: catch-up skipped its deploy, same window");
  expectCode(waiting("15:20", [tried]), "dispatch_catchup", "AC3: next window may try again");
  expectCode(waiting("12:40", [{ ...tried, head_sha: OTHER }]), "window_used", "AC3: catch-up for an older head, same window");
  expectCode(waiting("15:20", [{ ...tried, deploy_state: "ran" }]), "head_already_deployed", "catch-up that deployed head counts as its deploy");

  // AC4: rollback and unknown state
  expectCode(waiting("15:20", [run("schedule", "12:10", { deploy_state: "ran" })]), "head_already_deployed", "AC4: schedule deployed head, then rollback");
  expectCode(waiting("15:20", [], { runs: [run("schedule", "12:10", { deploy_state: "ran" })] }), "head_already_deployed", "AC4: schedule is head's only run");
  expectCode(waiting("15:20", [run("push", "10:30", { deploy_state: "ran" })]), "head_already_deployed", "AC4: push deployed head, then rollback");
  expectCode(waiting("12:20", [], { runs: [{ ...waitedRun, deploy_state: "unknown" }] }), "head_already_deployed", "AC4: unknown state of head's run");
  expectCode(waiting("12:20", [], { runs: [{ ...waitedRun, deploy_state: "unknown", conclusion: "failure" }] }), "head_deploy_failed", "build-check failed for head");
  expectCode(waiting("12:20", [], { runs: [{ ...waitedRun, conclusion: "failure" }] }), "head_deploy_failed", "deploy job failed before the Deploy step");

  // Fail closed on an incomplete run list; other guards still win.
  expectCode(waiting("12:20", [], { headRunsComplete: false }), "runs_incomplete", "head's runs not all fetched");
  expectCode(waiting("12:20", [], { headRunsComplete: undefined, runsCompleteSince: undefined }), "runs_incomplete", "completeness not stated");
  expectCode(waiting("12:20", [], { runsCompleteSince: utc("12:00").getTime() }), "runs_incomplete", "list only reaches the window hour");
  expectCode(waiting("12:20", [], { runsCompleteSince: utc("11:59").getTime() }), "dispatch_catchup", "list reaches past the window hour");
  expectCode(waiting("12:25", [], { mainCommittedAt: utc("12:18").toISOString() }), "within_grace", "grace period applies to a catch-up");
  expectCode(waiting("12:20", [], { compareStatus: "diverged" }), "not_ahead", "diverged");
  expectCode(waiting("12:20", [], { now: NaN }), "awaiting_window", "unusable clock");
  expectCode(waiting("08:00", [], { runs: [] , mainCommittedAt: utc("07:00").toISOString() }), "dispatch", "no run at all for head: plain dispatch as before");
  expectCode(waiting("13:30", [], { runs: [run("schedule", "12:10")] }), "dispatch", "a skipped scheduled run alone is not a deploy: plain dispatch");

  // runsNeedingDeployState
  const need = (runs: unknown[], hhmm: string) => drift.runsNeedingDeployState(runs, MAIN, utc(hhmm)).map((r) => r.id).join();
  const mixed = [waitedRun, run("push", "12:40", { head_sha: OTHER }), run("push", "08:00", { head_sha: OTHER }), run("pull_request", "12:45")];
  assertTrue(need(mixed, "13:00") === "workflow_dispatch-10:00,push-12:40", "jobs needed: head's runs + this window's, no pull_request");
  assertTrue(need(mixed, "15:05") === "workflow_dispatch-10:00", "jobs needed outside a window: head's runs only");
  assertTrue(need([...mixed, run("push", "12:50", { status: "in_progress" })], "13:00") === "", "jobs not needed while a run is active");

  // shouldKeepWaiting for the new codes
  const keep = (d: { action: string; code?: string }, elapsed = 0) =>
    drift.shouldKeepWaiting(d, { startedAt: at(0), now: at(elapsed), pendingAutoMerge: 1 }).wait;
  assertTrue(!keep(waiting("11:00")), "awaiting_window, opens in 80 min → stop");
  assertTrue(keep(waiting("12:10")), "awaiting_window, opens in 10 min → wait");
  assertTrue(!keep(waiting("12:10"), 10), "awaiting_window, opens after the remaining budget → stop");
  assertTrue(!keep(waiting("12:20")), "dispatch_catchup → stop (dispatch once)");
  assertTrue(!keep(waiting("12:40", [tried])), "window_used → stop");
  assertTrue(!keep(waiting("12:20", [], { headRunsComplete: false })), "runs_incomplete → stop");

  // Names shared with the workflows
  const wf = (f: string) => fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", f), "utf8");
  const deployYml = wf("fly-deploy.yml");
  assertTrue(deployYml.includes(`- cron: "0 ${drift.WINDOW_HOURS.join(",")} * * *"`), "WINDOW_HOURS matches fly-deploy.yml's cron");
  assertTrue(new RegExp(`^run-name: .*inputs\\.window_catchup && '${drift.CATCHUP_TITLE.replace(/[()]/g, "\\$&")}'`, "m").test(deployYml), "CATCHUP_TITLE matches fly-deploy.yml's run-name");
  assertTrue(
    deployYml.includes(`\n    name: ${drift.DEPLOY_JOB}\n`) && deployYml.includes(`\n      - name: ${drift.DEPLOY_STEP}\n        id: deploy\n`),
    "DEPLOY_JOB / DEPLOY_STEP match fly-deploy.yml",
  );
  assertTrue(/^      window_catchup:$/m.test(deployYml) && wf("deploy-drift-sweep.yml").includes("window_catchup: 'true'"), "the sweep sends an input fly-deploy.yml declares");

  return { passed, failed, failures };
}

if (require.main === module) {
  const r = runDeployDriftTests({ log: true });
  console.log(`deploy-drift: ${r.passed} passed, ${r.failed} failed`);
  process.exit(r.failed > 0 ? 1 : 0);
}
