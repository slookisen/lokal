// ─── Flåtevakt: server-side alert when the Claude-routine fleet goes silent ──
// dev-request 2026-11-05-ingen-varsel-ved-tom-token-fleet-stillstand (slookisen/A2A),
// Daniel chose option A: a direct alert to Daniel.
//
// On 04–05.11 every Claude Cloud Routine stopped for 2–3 days (token quota
// empty) and nothing alerted anyone: the per-routine cadence detector runs
// inside a Claude routine (the controller), so it went silent too. This job
// runs in the lokal server process, independent of any Claude quota, reads the
// run-ledger and e-mails ADMIN_NOTIFICATION_EMAIL when
//   • no Claude routine has posted a real run for > FLEET_SILENCE_MAX_HOURS
//     (fleet_silent), or
//   • the fleet runs but orchestrator-v3-controller (the per-routine detector
//     itself) has been silent > FLEET_SILENCE_CONTROLLER_MAX_HOURS
//     (controller_silent), or
//   • at least LATE_MIN_ROUTINES routines are more than LATE_AFTER_MIN past the
//     time they normally start (late routines, dev-request
//     2026-12-31-varsel-uteblitte-rutiner-paa-dagtid). On 31.12 no routine ran
//     from 08:33Z to 14:09Z, far below both limits above. See computeLateRoutines.
//
// computeFleetSilence is pure (no DB, no Date.now(); the caller passes nowMs),
// in the style of loop-health.ts. runFleetSilenceWatch / tickFleetSilenceWatch
// are the thin runner: read, compute, alert (de-duplicated in cs_alert_log under
// a `fleet-silence:` key prefix), and post its own run-envelope as agent
// `fleet-silence-watch` so its runs are visible in /admin/runs.
//
// Rollback switch: FLEET_SILENCE_WATCH_ENABLED — default ON; only the literal
// `false` / `0` turns it off.

import { getDb } from "../database/init";
import { emailService } from "./email-service";
import { recordRun } from "./run-ledger";
import { EnvelopeBuilder } from "../types/run-envelope";
import { getJobLastCompletedAt, markJobCompleted } from "./boot-job-gate";
import { alertDue, recordAlerts, type SendFn } from "./cs-watchdog";

// ─── Config ───────────────────────────────────────────────────────────

export const FLEET_SILENCE_FLAG = "FLEET_SILENCE_WATCH_ENABLED";
export const FLEET_SILENCE_JOB = "fleet-silence-watch";
export const CONTROLLER_AGENT = "orchestrator-v3-controller";

/**
 * Claude Cloud Routines (agents that only run when Claude has quota). Server
 * jobs in this process (loop-dispatcher, cs-watchdog, cs-daily-digest,
 * cs-autosend, lokal-agent-verifier, rfb-enrichment-nightly,
 * rfb-marketing-platform, opplevagent-outreach-platform, gardssalg-*,
 * experience-proposals-job, phaseb-holdout, daniel-manual-trigger,
 * selskap-og-regnskap, fleet-silence-watch itself) must NOT be here: they keep
 * running while the Claude fleet is down and would mask the outage.
 * Override: FLEET_SILENCE_AGENTS (comma-separated).
 */
export const DEFAULT_CLAUDE_ROUTINE_AGENTS: readonly string[] = [
  "platform-orchestrator",
  "orchestrator-v3-controller",
  "rfb-supervisor",
  "platform-verifier",
  "rfb-customer-service",
  "marketing-comms-agent",
  "opplevagent-outreach-agent",
  "rfb-ai-visibility-growth",
  "dental-agent-enrichment",
  "lokal-agent-enrichment",
  "lokal-agent-discovery",
  "experiences-enrichment",
  "rfb-profile-translation",
  "opplevagent-profile-translation",
  "brreg-nace-discovery",
  "platform-report-review",
  "daniel-daily-brief",
];

/*
 * Thresholds. The dev-request suggested N = 6 h, but ledger data
 * 2026-11-25..12-04 shows normal overnight gaps between Claude-routine runs of
 * up to 11.8 h, so 6 h would false-alarm every night (acceptance criterion 4:
 * no false positives). 16 h still catches the 2–3-day outage of 04.11 and the
 * 23 h gap of 18–19.11. The controller normally runs every 24.0 h, hence 30 h.
 */
export const DEFAULT_FLEET_MAX_SILENCE_H = 16;
export const DEFAULT_CONTROLLER_MAX_SILENCE_H = 30;
/** How far back the runner reads. Comfortably above both thresholds, so "no run in the window" is a real silence. */
export const DEFAULT_READ_WINDOW_H = 72;
/** The tick runs every 10 min; an evaluation (and its run-envelope) at most every 30 min. */
export const EVALUATE_EVERY_MIN = 30;

export function fleetSilenceWatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[FLEET_SILENCE_FLAG] ?? "").trim();
  return !(v === "false" || v === "0");
}

function positiveNumber(v: string | undefined, dflt: number): number {
  if (v === undefined || v.trim() === "") return dflt;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

export interface FleetSilenceConfig {
  claudeAgents: string[];
  fleetMaxSilenceH: number;
  controllerMaxSilenceH: number;
}

export function resolveFleetSilenceConfig(env: NodeJS.ProcessEnv = process.env): FleetSilenceConfig {
  const list = (env.FLEET_SILENCE_AGENTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    claudeAgents: list.length > 0 ? list : [...DEFAULT_CLAUDE_ROUTINE_AGENTS],
    fleetMaxSilenceH: positiveNumber(env.FLEET_SILENCE_MAX_HOURS, DEFAULT_FLEET_MAX_SILENCE_H),
    controllerMaxSilenceH: positiveNumber(env.FLEET_SILENCE_CONTROLLER_MAX_HOURS, DEFAULT_CONTROLLER_MAX_SILENCE_H),
  };
}

// ─── Pure computation ─────────────────────────────────────────────────

/** Minimal shape needed from a run-ledger record. `RunRecord` satisfies it. */
export interface FleetRunLite {
  run_id: string;
  agent: string;
  started_at: string;
  finished_at?: string | null;
}

export type FleetSilenceStatus = "ok" | "fleet_silent" | "controller_silent";

export interface FleetSilenceResult {
  status: FleetSilenceStatus;
  now: string;
  /** Newest real Claude-routine run in the window (null = none in the window). */
  lastClaudeRunAt: string | null;
  lastClaudeAgent: string | null;
  /** Newest real orchestrator-v3-controller run in the window (null = none). */
  lastControllerRunAt: string | null;
  /** Hours since the newest Claude-routine run (since the window start when none). */
  fleetSilenceH: number;
  /** Hours since the controller's newest run (since the window start when none). */
  controllerSilenceH: number;
  /** The silence that decided the status: the controller's for controller_silent, else the fleet's. */
  silenceH: number;
  fleetMaxSilenceH: number;
  controllerMaxSilenceH: number;
  readWindowH: number;
  /** Real Claude-routine runs counted. */
  countedRuns: number;
}

export interface FleetSilenceOpts {
  nowMs: number;
  fleetMaxSilenceH?: number;
  controllerMaxSilenceH?: number;
  claudeAgents?: readonly string[];
  /** The window the caller read (hours back from nowMs). Used as the silence when no run is in it. */
  readWindowH?: number;
}

function round1(h: number): number {
  return Math.round(h * 10) / 10;
}

/**
 * Pure: decide whether the Claude-routine fleet (or its controller) is silent.
 *
 * A run counts only if its agent is in the allowlist AND its run_id does not
 * start with `firemarker-` (the loop-dispatcher posts fire-marker rows under
 * platform-orchestrator / experiences-enrichment; they are not real runs).
 * Time = finished_at, falling back to started_at; unparseable times and times
 * in the future are skipped. fleet_silent takes precedence over
 * controller_silent.
 */
export function computeFleetSilence(runs: ReadonlyArray<FleetRunLite>, opts: FleetSilenceOpts): FleetSilenceResult {
  const fleetMax = opts.fleetMaxSilenceH ?? DEFAULT_FLEET_MAX_SILENCE_H;
  const ctrlMax = opts.controllerMaxSilenceH ?? DEFAULT_CONTROLLER_MAX_SILENCE_H;
  const windowH = opts.readWindowH ?? DEFAULT_READ_WINDOW_H;
  const allow = new Set(opts.claudeAgents ?? DEFAULT_CLAUDE_ROUTINE_AGENTS);
  const nowMs = opts.nowMs;

  let lastFleet: { t: number; agent: string } | null = null;
  let lastCtrl: number | null = null;
  let counted = 0;
  for (const r of runs) {
    if (!r || typeof r.agent !== "string" || typeof r.run_id !== "string") continue;
    if (r.run_id.startsWith("firemarker-")) continue;
    const t = Date.parse((r.finished_at || r.started_at) as string);
    if (Number.isNaN(t) || t > nowMs) continue;
    if (r.agent === CONTROLLER_AGENT && (lastCtrl === null || t > lastCtrl)) lastCtrl = t;
    if (!allow.has(r.agent)) continue;
    counted++;
    if (!lastFleet || t > lastFleet.t) lastFleet = { t, agent: r.agent };
  }

  const fleetSilenceH = lastFleet ? (nowMs - lastFleet.t) / 3600_000 : windowH;
  const controllerSilenceH = lastCtrl !== null ? (nowMs - lastCtrl) / 3600_000 : windowH;
  let status: FleetSilenceStatus = "ok";
  if (fleetSilenceH > fleetMax) status = "fleet_silent";
  else if (controllerSilenceH > ctrlMax) status = "controller_silent";

  return {
    status,
    now: new Date(nowMs).toISOString(),
    lastClaudeRunAt: lastFleet ? new Date(lastFleet.t).toISOString() : null,
    lastClaudeAgent: lastFleet ? lastFleet.agent : null,
    lastControllerRunAt: lastCtrl !== null ? new Date(lastCtrl).toISOString() : null,
    fleetSilenceH: round1(fleetSilenceH),
    controllerSilenceH: round1(controllerSilenceH),
    silenceH: round1(status === "controller_silent" ? controllerSilenceH : fleetSilenceH),
    fleetMaxSilenceH: fleetMax,
    controllerMaxSilenceH: ctrlMax,
    readWindowH: windowH,
    countedRuns: counted,
  };
}

/** The de-dup key of the current silence episode (null when status is ok). */
export function fleetSilenceAlertKey(r: FleetSilenceResult): string | null {
  if (r.status === "fleet_silent") return `fleet-silence:fleet:${r.lastClaudeRunAt ?? "none"}`;
  if (r.status === "controller_silent") return `fleet-silence:controller:${r.lastControllerRunAt ?? "none"}`;
  return null;
}

/** Oslo wall-clock time for the e-mail ("ukjent" for null). */
function osloTime(iso: string | null): string {
  if (!iso) return "ukjent";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return (
    new Intl.DateTimeFormat("nb-NO", {
      timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(d) + " (Oslo)"
  );
}

export function buildFleetSilenceEmail(r: FleetSilenceResult): { subject: string; text: string } {
  const hours = Math.floor(r.silenceH);
  const subject =
    r.status === "controller_silent"
      ? `Flåtevakt: controlleren har ikke kjørt på ${hours} t`
      : `Flåtevakt: ingen Claude-rutine har kjørt på ${hours} t`;
  const lastClaude = r.lastClaudeRunAt
    ? `${osloTime(r.lastClaudeRunAt)} — ${r.lastClaudeAgent}`
    : `ingen i run-ledgeren de siste ${r.readWindowH} t`;
  const lastCtrl = r.lastControllerRunAt
    ? osloTime(r.lastControllerRunAt)
    : `ingen i run-ledgeren de siste ${r.readWindowH} t`;
  const intro =
    r.status === "controller_silent"
      ? `Claude-rutinene kjører, men ${CONTROLLER_AGENT} (som selv skal oppdage rutiner som har stoppet) har ikke levert en kjøring på ${hours} timer.`
      : `Ingen Claude-rutine har levert en kjøring på ${hours} timer. Hele flåten ser ut til å stå stille.`;
  const text =
    `${intro}\n\n` +
    `Siste observerte Claude-rutine-kjøring: ${lastClaude}\n` +
    `Controllerens siste kjøring: ${lastCtrl}\n` +
    `Terskler: flåten ${r.fleetMaxSilenceH} t, controlleren ${r.controllerMaxSilenceH} t (serverjobber og fire-markører teller ikke).\n\n` +
    `Vanligste årsak: tom token-kvote, eller modell-/triggeroppsettet for rutinene på claude.ai/code/routines.\n\n` +
    `Samme stillstand varsles høyst én gang per døgn. Kjøringene til denne vakten: /admin/runs?agent=${FLEET_SILENCE_JOB}\n` +
    `— Flåtevakten på serveren`;
  return { subject, text };
}

// ─── Late routines (several planned routines missing at the same time) ─

/** A planned start counts as late when this many minutes have passed with no run. */
export const LATE_AFTER_MIN = 120;
/** Planned starts older than this are not the same stop any more. */
export const LATE_WINDOW_H = 12;
/** One or two missing routines is the controller's job (missed_slot / cadence_drift). */
export const LATE_MIN_ROUTINES = 3;
/** Two starts this close to each other, a whole number of days apart, are the same planned time. */
const SLOT_TOLERANCE_MIN = 45;
/** A planned time is one the routine kept on at least this many of the 7 days before. */
const SLOT_MIN_DAYS_OF_7 = 6;
/** Newest planned start (LATE_WINDOW_H back) + 7 days before it + the tolerance, rounded up to whole days. */
export const LATE_READ_WINDOW_H = 9 * 24;
export const LATE_ALERT_KEY = "fleet-silence:late-routines";

export interface PlannedRunLite extends FleetRunLite {
  trigger_source: string;
}

export interface LateRoutine {
  agent: string;
  /** When the routine should have started (the oldest planned start it has missed in the window). */
  expectedAt: string;
  lastRunAt: string;
}

/**
 * Pure: the routines that should have started more than LATE_AFTER_MIN ago and have not run since.
 *
 * The plan is taken from the ledger, so the check needs no list that someone must keep up to date: a time of
 * day a routine was started by `cron` on at least 6 of the last 7 days, and on one of the last two. That leaves
 * out weekday and weekly routines, and a routine that has missed two of the last seven days. A routine moved to
 * an earlier time has had its run already: it is late only with fewer cron starts in the last 24 hours than in
 * the same hours one or two days before. A paused routine drops out when it has been away for two days; before that it counts, since a pause
 * and a stop look the same in the ledger. FLEET_SILENCE_AGENTS leaves one out at once.
 *
 * Any run clears it, also one started by hand or by the loop-dispatcher: the question is whether the
 * routine runs at all. A row is written when a run is finished, so a run that has been going for more than
 * two hours looks late; one such routine alone gives no alert.
 */
export function computeLateRoutines(
  runs: ReadonlyArray<PlannedRunLite>,
  opts: { nowMs: number; claudeAgents?: readonly string[] },
): LateRoutine[] {
  const { nowMs } = opts;
  const DAY = 24 * 3600_000;
  const tol = SLOT_TOLERANCE_MIN * 60_000;
  const oldest = nowMs - LATE_WINDOW_H * 3600_000;
  const newest = nowMs - LATE_AFTER_MIN * 60_000;
  const allow = new Set(opts.claudeAgents ?? DEFAULT_CLAUDE_ROUTINE_AGENTS);
  const byAgent = new Map<string, { all: number[]; cron: number[] }>();
  for (const r of runs) {
    if (!allow.has(r.agent) || r.run_id.startsWith("firemarker-")) continue;
    const t = Date.parse(r.started_at);
    if (Number.isNaN(t) || t > nowMs) continue;
    const a = byAgent.get(r.agent) ?? { all: [], cron: [] };
    a.all.push(t);
    if (r.trigger_source === "cron") a.cron.push(t);
    byAgent.set(r.agent, a);
  }

  const late: LateRoutine[] = [];
  for (const [agent, { all, cron }] of byAgent) {
    const last = all.reduce((m, t) => Math.max(m, t), -Infinity);
    const ranDaysBefore = (planned: number, days: number) => cron.some((t) => Math.abs(t - (planned - days * DAY)) <= tol);
    const startsUpTo = (end: number) => cron.filter((t) => t > end - DAY && t <= end).length;
    if (startsUpTo(nowMs) >= Math.max(startsUpTo(nowMs - DAY), startsUpTo(nowMs - 2 * DAY))) continue;
    const missed = cron
      .flatMap((t) => [t + DAY, t + 2 * DAY])
      .filter((planned) => planned >= oldest && planned < newest && last < planned - tol)
      .filter((planned) => [1, 2, 3, 4, 5, 6, 7].filter((d) => ranDaysBefore(planned, d)).length >= SLOT_MIN_DAYS_OF_7);
    if (missed.length === 0) continue;
    late.push({ agent, expectedAt: new Date(Math.min(...missed)).toISOString(), lastRunAt: new Date(last).toISOString() });
  }
  return late.sort((a, b) => a.expectedAt.localeCompare(b.expectedAt) || a.agent.localeCompare(b.agent));
}

export function buildLateRoutinesEmail(late: readonly LateRoutine[]): { subject: string; text: string } {
  const subject = `Flåtevakt: ${late.length} planlagte rutiner har ikke kjørt`;
  const text =
    `${late.length} planlagte Claude-rutiner er mer enn ${LATE_AFTER_MIN / 60} timer forsinket samtidig:\n\n` +
    late.map((l) => `- ${l.agent}: skulle startet ${osloTime(l.expectedAt)}, kjørte sist ${osloTime(l.lastRunAt)}`).join("\n") +
    `\n\nPlanen er lest av når rutinene har startet de siste sju dagene. En rutine som nettopp er satt på pause, kan derfor stå her i inntil to dager.\n\n` +
    `Vanligste årsak: tom token-kvote, eller modell-/triggeroppsettet for rutinene på claude.ai/code/routines.\n\n` +
    `Dette varselet sendes høyst én gang per døgn. Kjøringene til denne vakten: /admin/runs?agent=${FLEET_SILENCE_JOB}\n` +
    `— Flåtevakten på serveren`;
  return { subject, text };
}

// ─── Runner ───────────────────────────────────────────────────────────

/**
 * Default reader: real Claude-routine rows (allowlist + controller, no
 * fire-markers) from the run-ledger over the window. A direct query rather
 * than listRecentRuns(): that helper caps at 1000 rows across all agents and
 * cannot exclude fire-markers in SQL, so busy server jobs (or the
 * loop-dispatcher's fire-markers, which keep coming during an outage) could
 * push the last real routine run out of the result.
 */
export function readFleetRuns(agents: readonly string[], sinceHours: number, nowMs: number = Date.now()): FleetRunLite[] {
  const names = Array.from(new Set([...agents, CONTROLLER_AGENT]));
  if (names.length === 0) return [];
  const sinceISO = new Date(nowMs - sinceHours * 3600_000).toISOString();
  const rows = getDb()
    .prepare(
      `SELECT run_id, agent, started_at, finished_at FROM runs
       WHERE agent IN (${names.map(() => "?").join(",")})
         AND run_id NOT LIKE 'firemarker-%'
         AND (started_at >= ? OR finished_at >= ?)
       ORDER BY started_at DESC
       LIMIT 5000`,
    )
    .all(...names, sinceISO, sinceISO) as FleetRunLite[];
  return rows;
}

/** The rows computeLateRoutines needs: how each run was started, over a longer window than the silence check. */
export function readPlannedRuns(agents: readonly string[], sinceHours: number, nowMs: number = Date.now()): PlannedRunLite[] {
  if (agents.length === 0) return [];
  return getDb()
    .prepare(
      `SELECT run_id, agent, trigger_source, started_at, finished_at FROM runs
       WHERE agent IN (${agents.map(() => "?").join(",")})
         AND run_id NOT LIKE 'firemarker-%'
         AND started_at >= ?
       ORDER BY started_at DESC
       LIMIT 5000`,
    )
    .all(...agents, new Date(nowMs - sinceHours * 3600_000).toISOString()) as PlannedRunLite[];
}

function succeeded(r: unknown): boolean {
  return !!r && typeof r === "object" && (r as { success?: unknown }).success === true;
}

function runStamp(now: Date): string {
  return now.toISOString().slice(0, 19).replace(/[:]/g, "");
}

export interface FleetSilenceRunResult {
  run_id: string;
  result: FleetSilenceResult | null;
  alert_key: string | null;
  /** null = no alert due (ok, or already alerted for this episode within 24 h). */
  alert_sent: boolean | null;
  /** The routines that are late now, also when they are too few for an alert. */
  late: LateRoutine[];
  /** The late-routines alert; null = none due. */
  late_alert_sent: boolean | null;
  envelope_recorded: boolean;
}

export interface FleetSilenceDeps {
  now?: Date;
  send?: SendFn;
  adminEmail?: string | null;
  readRuns?: (sinceHours: number, nowMs: number) => ReadonlyArray<FleetRunLite>;
  readPlanned?: (sinceHours: number, nowMs: number) => ReadonlyArray<PlannedRunLite>;
  env?: NodeJS.ProcessEnv;
  trigger?: "cron" | "manual";
}

/** One evaluation. Never throws. */
export async function runFleetSilenceWatch(deps: FleetSilenceDeps = {}): Promise<FleetSilenceRunResult> {
  const now = deps.now ?? new Date();
  const env = deps.env ?? process.env;
  const runId = `run-${runStamp(now)}-${FLEET_SILENCE_JOB}`;
  const out: FleetSilenceRunResult = { run_id: runId, result: null, alert_key: null, alert_sent: null, late: [], late_alert_sent: null, envelope_recorded: false };
  let b: EnvelopeBuilder | null = null;
  try {
    b = new EnvelopeBuilder({ run_id: runId, vertical: "rfb", agent: FLEET_SILENCE_JOB, trigger_source: deps.trigger ?? "cron" });
  } catch (e) {
    console.error(`[${FLEET_SILENCE_JOB}] envelope builder failed:`, e);
  }
  let failed = false;
  let lateFailed = false;
  try {
    const cfg = resolveFleetSilenceConfig(env);
    const readRuns = deps.readRuns ?? ((h: number, nowMs: number) => readFleetRuns(cfg.claudeAgents, h, nowMs));
    const runs = readRuns(DEFAULT_READ_WINDOW_H, now.getTime());
    const r = computeFleetSilence(runs, {
      nowMs: now.getTime(),
      fleetMaxSilenceH: cfg.fleetMaxSilenceH,
      controllerMaxSilenceH: cfg.controllerMaxSilenceH,
      claudeAgents: cfg.claudeAgents,
      readWindowH: DEFAULT_READ_WINDOW_H,
    });
    out.result = r;
    const key = fleetSilenceAlertKey(r);
    out.alert_key = key;
    const alert = async (alertKey: string, what: string, mail: { subject: string; text: string }): Promise<boolean> => {
      const adminEmail = (deps.adminEmail !== undefined ? deps.adminEmail : env.ADMIN_NOTIFICATION_EMAIL || "")?.trim() || "";
      if (!adminEmail) {
        b?.error("ADMIN_NOTIFICATION_EMAIL is not set — fleet-silence alert could not be sent", { status: what });
        console.error(`[${FLEET_SILENCE_JOB}] ${what} but ADMIN_NOTIFICATION_EMAIL is not set`);
        return false;
      }
      const send = deps.send ?? ((o) => emailService.sendEmail(o as any));
      let sent = false;
      try {
        sent = succeeded(await send({ to: adminEmail, subject: mail.subject, textContent: mail.text, omitAgentHeader: true }));
      } catch (e: any) {
        b?.error(`alert send failed: ${String(e?.message ?? e)}`);
      }
      if (!sent) {
        b?.error("fleet-silence alert e-mail was not accepted by the mail relay", { status: what });
        return false;
      }
      try {
        recordAlerts([alertKey], now);
      } catch (e: any) {
        b?.error(`recordAlerts failed: ${String(e?.message ?? e)}`);
      }
      return true;
    };
    if (key && alertDue(key, now)) {
      out.alert_sent = await alert(key, `${r.status} (${r.silenceH} h)`, buildFleetSilenceEmail(r));
    }
    // On its own, so a fault here never takes the silence alert above with it.
    try {
      const readPlanned = deps.readPlanned ?? ((h: number, nowMs: number) => readPlannedRuns(cfg.claudeAgents, h, nowMs));
      out.late = computeLateRoutines(readPlanned(LATE_READ_WINDOW_H, now.getTime()), { nowMs: now.getTime(), claudeAgents: cfg.claudeAgents });
      // With the whole fleet silent, the alert above already says so.
      if (out.late.length >= LATE_MIN_ROUTINES && r.status !== "fleet_silent" && alertDue(LATE_ALERT_KEY, now)) {
        out.late_alert_sent = await alert(LATE_ALERT_KEY, `${out.late.length} late routines`, buildLateRoutinesEmail(out.late));
      }
    } catch (e: any) {
      lateFailed = true;
      b?.error(`late-routines check threw: ${String(e?.message ?? e)}`);
      console.error(`[${FLEET_SILENCE_JOB}] late-routines check failed:`, e);
    }
    b?.claim({
      type: "custom",
      value: r.status,
      meta: {
        kind: "fleet_silence",
        metric: true,
        silence_h: r.silenceH,
        fleet_silence_h: r.fleetSilenceH,
        controller_silence_h: r.controllerSilenceH,
        last_claude_run_at: r.lastClaudeRunAt,
        last_claude_agent: r.lastClaudeAgent,
        last_controller_run_at: r.lastControllerRunAt,
        alert_key: key,
        alert_sent: out.alert_sent,
        late_routines: out.late.map((l) => `${l.agent}@${l.expectedAt}`),
        late_alert_sent: out.late_alert_sent,
      },
    });
    b?.notes(
      `status=${r.status} silenceH=${r.silenceH} fleetSilenceH=${r.fleetSilenceH} controllerSilenceH=${r.controllerSilenceH} ` +
        `lastClaude=${r.lastClaudeRunAt ?? "none"}(${r.lastClaudeAgent ?? "-"}) lastController=${r.lastControllerRunAt ?? "none"} ` +
        `thresholds=${r.fleetMaxSilenceH}/${r.controllerMaxSilenceH}h counted=${r.countedRuns} alert_sent=${out.alert_sent} ` +
        `late=${out.late.map((l) => l.agent).join(",") || "-"} late_alert_sent=${out.late_alert_sent}`,
    );
  } catch (e: any) {
    failed = true;
    b?.error(`fleet-silence evaluation threw: ${String(e?.message ?? e)}`);
    console.error(`[${FLEET_SILENCE_JOB}] evaluation failed:`, e);
  }
  if (b) {
    try {
      recordRun(b.finish(failed ? "failed" : out.alert_sent === false || out.late_alert_sent === false || lateFailed ? "partial" : "completed"));
      out.envelope_recorded = true;
    } catch (e) {
      console.error(`[${FLEET_SILENCE_JOB}] recordRun failed:`, e);
    }
  }
  return out;
}

/** Evaluate at most every EVALUATE_EVERY_MIN (a little slack for a 10-min tick). */
export function fleetSilenceEvalDue(now: Date, lastRunAt: Date | null): boolean {
  return !lastRunAt || now.getTime() - lastRunAt.getTime() >= (EVALUATE_EVERY_MIN - 5) * 60_000;
}

export interface FleetSilenceTickResult {
  lastRunAt: Date | null;
  ran: boolean;
  run: FleetSilenceRunResult | null;
}

/** Called every 10 min from index.ts. No-op with the flag off. Never throws. */
export async function tickFleetSilenceWatch(
  lastRunAt: Date | null,
  deps: FleetSilenceDeps = {},
): Promise<FleetSilenceTickResult> {
  const now = deps.now ?? new Date();
  const env = deps.env ?? process.env;
  try {
    if (!fleetSilenceWatchEnabled(env)) return { lastRunAt, ran: false, run: null };
    const db = getDb();
    const persisted = getJobLastCompletedAt(db, FLEET_SILENCE_JOB);
    const last =
      [lastRunAt, persisted]
        .filter((d): d is Date => !!d && d.getTime() <= now.getTime())
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    if (!fleetSilenceEvalDue(now, last)) return { lastRunAt, ran: false, run: null };
    const run = await runFleetSilenceWatch({ ...deps, now, env });
    markJobCompleted(db, FLEET_SILENCE_JOB, now);
    return { lastRunAt: now, ran: true, run };
  } catch (e) {
    console.error(`[${FLEET_SILENCE_JOB}] tick failed (non-fatal, retried next tick):`, e);
    return { lastRunAt, ran: false, run: null };
  }
}
