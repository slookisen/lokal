// ─── Admin: Run Ledger Endpoints ────────────────────────────────
//
// HTTP surface for the platform run-ledger:
//   POST /admin/runs           — agents POST their RunEnvelope at end-of-run
//   GET  /admin/runs           — list recent runs (filterable)
//   GET  /admin/runs/stale     — runs claimed completed but verifier never touched
//   GET  /admin/runs/pending   — runs awaiting verifier
//   GET  /admin/runs/summary   — aggregated counts for morning rollup / dashboard
//
// All endpoints require X-Admin-Key. Reuses ADMIN_KEY env (same key used
// elsewhere — see marketplace.ts getAdminKey).
//
// Why a dedicated route file: marketplace.ts is already 1700+ lines.
// Run-ledger is its own surface and will grow (verifier dashboard,
// orchestrator triggers, etc.). Keeping it isolated makes review and
// refactor straightforward.

import { Router, Request, Response } from "express";
import {
  recordRun,
  listRecentRuns,
  listPendingVerification,
  countAgedOutPending,
  listStaleRuns,
  summariseRuns,
  recordVerifierResult,
  acquireLock,
  releaseLock,
} from "../services/run-ledger";
import type {
  RunEnvelope,
  VerifierFinding,
  VerifierState,
} from "../types/run-envelope";
import { normalizeEnvelopeTimes } from "../services/envelope-normalize";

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

// ─── Lightweight envelope validator ────────────────────────────
// Not a full schema check — that's TypeScript's job at compile time.
// This catches obviously-broken POSTs from agents that drift from the
// contract. Keep it forgiving on unknown extra fields (forward-compat).
//
// Dev-request 2026-07-01-loop-reliability-backend item 2: only run_id,
// agent, status, claims are truly required. vertical / trigger_source /
// evidence are auto-defaulted server-side when absent (single-vertical
// reality today — see RunEnvelope.vertical doc-comment — and most agents
// omit evidence for claims that don't need it). started_at / finished_at
// are intentionally NOT defaulted here: normalizeEnvelopeTimes() (called
// right after validation in the POST handler) already treats a missing
// value as unparseable and clamps it to ingest-time.
//
// run_id / started_at shape (2026-12-13): an envelope with
// run_id "experiences-harvest-" and started_at "" was accepted with 200 — a
// caller whose run-id template lost its value (nothing after the last
// hyphen) and whose start time came out as an empty string. Such a POST is
// now a 400: run_id must be a non-empty string that does not end with "-",
// and started_at, when PRESENT, must not be an empty or whitespace-only
// string (that is a broken caller, not a deliberate omission). A MISSING
// (undefined) started_at stays allowed: some callers omit it on purpose and
// rely on normalizeEnvelopeTimes() to clamp it to ingest-time, as above.
export function validateEnvelope(body: unknown): { ok: true; envelope: RunEnvelope } | { ok: false; reason: string } {
  if (!body || typeof body !== "object") {
    return { ok: false, reason: "body must be an object" };
  }
  const e = body as Record<string, unknown>;
  const required = ["run_id", "agent", "status", "claims"];
  for (const k of required) {
    if (e[k] === undefined) return { ok: false, reason: `missing field: ${k}` };
  }
  if (typeof e.run_id !== "string" || e.run_id.trim() === "") {
    return { ok: false, reason: "run_id must be a non-empty string" };
  }
  if (e.run_id.trim().endsWith("-")) {
    return { ok: false, reason: `run_id has no value after its prefix: ${JSON.stringify(e.run_id.slice(0, 60))}` };
  }
  if (typeof e.started_at === "string" && e.started_at.trim() === "") {
    return { ok: false, reason: "started_at must not be empty" };
  }
  if (!Array.isArray(e.claims)) return { ok: false, reason: "claims must be array" };

  // Defaults for optional fields, applied BEFORE the enum checks below so an
  // explicit invalid value (e.g. trigger_source="bogus") is still rejected,
  // while an absent value falls through to a valid default.
  if (e.vertical === undefined) e.vertical = "rfb";
  if (e.trigger_source === undefined) e.trigger_source = "manual";
  if (e.evidence === undefined) e.evidence = [];

  if (!Array.isArray(e.evidence)) return { ok: false, reason: "evidence must be array" };
  const validTrigger = ["cron", "webhook", "signal", "manual"];
  if (!validTrigger.includes(e.trigger_source as string)) {
    return { ok: false, reason: `trigger_source must be one of ${validTrigger.join(",")}` };
  }
  const validStatus = ["completed", "failed", "partial"];
  if (!validStatus.includes(e.status as string)) {
    return { ok: false, reason: `status must be one of ${validStatus.join(",")}` };
  }
  return { ok: true, envelope: e as unknown as RunEnvelope };
}

// ─── POST /admin/runs ─────────────────────────────────────────
// Agents POST their RunEnvelope at end-of-run.
// Idempotent on run_id — re-posting the same run_id is a no-op.
router.post("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const validation = validateEnvelope(req.body);
  if (!validation.ok) {
    res.status(400).json({ error: "Invalid envelope", reason: validation.reason });
    return;
  }

  // Normalize timestamps before persisting so a drifting agent can't poison the
  // ledger (unparseable / "+00:00Z" double-marker / future) — the dispatcher's
  // freshness+cooldown and the verifier's drift math read these. See envelope-normalize.ts.
  const env = validation.envelope;
  const { started_at, finished_at, repairs } = normalizeEnvelopeTimes(env, Date.now());
  env.started_at = started_at;
  env.finished_at = finished_at;
  if (repairs.length > 0) {
    console.warn(
      `[admin/runs] timestamp repair agent=${env.agent} run=${env.run_id}: ` +
        repairs.map((r) => `${r.field} ${r.reason}`).join("; "),
    );
  }

  // Claim-less envelopes (loop-dispatcher wakes, daniel-manual-trigger, …) have
  // nothing for the verifier to probe; store them as 'skipped' so they never
  // take a slot in its capped queue. Only when the caller didn't send its own
  // verifier_state (agents can't SET the state — that stays the verifier's
  // domain — but an explicit field opts out of the auto-skip and stays pending).
  const autoSkip =
    env.claims.length === 0 && (env as unknown as Record<string, unknown>).verifier_state === undefined;

  try {
    recordRun(env, undefined, autoSkip ? { verifierState: "skipped" } : {});
    res.json({
      success: true,
      run_id: env.run_id,
      ...(repairs.length ? { normalized: repairs.length } : {}),
      ...(autoSkip ? { verifier_state: "skipped", verifier_skip_reason: "no_claims" } : {}),
    });
  } catch (err: any) {
    res.status(500).json({ error: "Record failed", detail: err.message });
  }
});

// ─── GET /admin/runs ──────────────────────────────────────────
// List recent runs, filterable by vertical / agent / hours.
// Used by orchestrator's morning rollup and verifier dashboard.
router.get("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const vertical = (req.query.vertical as string) || undefined;
  const agent = (req.query.agent as string) || undefined;
  const sinceHours = req.query.since_hours
    ? parseInt(req.query.since_hours as string, 10)
    : 24;
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;

  try {
    const runs = listRecentRuns({ vertical, agent, sinceHours, limit });
    res.json({ success: true, count: runs.length, runs });
  } catch (err: any) {
    res.status(500).json({ error: "List failed", detail: err.message });
  }
});

// ─── GET /admin/runs/pending ──────────────────────────────────
// Verifier reads this to find runs that need probing. Claim-less runs are
// never listed (nothing to probe). `aged_out_count` = verifiable runs still
// pending but older than max_age_hours — the backlog that expired unverified.
router.get("/pending", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const vertical = (req.query.vertical as string) || undefined;
  const maxAgeHours = req.query.max_age_hours
    ? parseInt(req.query.max_age_hours as string, 10)
    : 48;
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;

  try {
    const runs = listPendingVerification({ vertical, maxAgeHours, limit });
    const aged_out_count = countAgedOutPending({ vertical, maxAgeHours });
    res.json({ success: true, count: runs.length, aged_out_count, max_age_hours: maxAgeHours, runs });
  } catch (err: any) {
    res.status(500).json({ error: "Pending failed", detail: err.message });
  }
});

// ─── GET /admin/runs/stale ────────────────────────────────────
// Stale-detector reads this. Returns runs claimed completed but
// verifier never touched, beyond grace period (default 30 min).
router.get("/stale", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const graceMinutes = req.query.grace_minutes
    ? parseInt(req.query.grace_minutes as string, 10)
    : 30;
  const vertical = (req.query.vertical as string) || undefined;

  try {
    const runs = listStaleRuns({ graceMinutes, vertical });
    res.json({ success: true, count: runs.length, runs });
  } catch (err: any) {
    res.status(500).json({ error: "Stale failed", detail: err.message });
  }
});

// ─── GET /admin/runs/summary ──────────────────────────────────
// Aggregated counts for morning rollup. Cheap, OK to call often.
router.get("/summary", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const vertical = (req.query.vertical as string) || undefined;
  const sinceHours = req.query.since_hours
    ? parseInt(req.query.since_hours as string, 10)
    : 24;

  try {
    const summary = summariseRuns({ vertical, sinceHours });
    res.json({ success: true, ...summary });
  } catch (err: any) {
    res.status(500).json({ error: "Summary failed", detail: err.message });
  }
});


// ─── POST /admin/runs/lock ────────────────────────────────────
// orch-pr-20260724-wake-mutex: server-side session mutex for the
// platform-orchestrator build lane (fleet-wide WIP limit of 1). Two
// independent Claude Code sessions have no other shared state to
// coordinate on, so this is enforced here, not client-side.
//
// Body: { agent, run_id, started_at }. Registered as a literal path BEFORE
// POST /:run_id/verify below — no ordering conflict either way, since
// "/lock" (1 segment) and "/lock/release" (2 segments, 2nd="release") never
// match the "/:run_id/verify" pattern (2 segments, 2nd must be "verify"
// literally), but keeping literal routes ahead of the param route is the
// safer convention.
router.post("/lock", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const body = req.body as { agent?: unknown; run_id?: unknown; started_at?: unknown };
  const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  if (!isNonEmptyString(body.agent) || !isNonEmptyString(body.run_id) || !isNonEmptyString(body.started_at)) {
    res.status(400).json({
      error: "Invalid lock request",
      reason: "agent, run_id, started_at are all required non-empty strings",
    });
    return;
  }

  try {
    const result = acquireLock({
      agent: body.agent,
      run_id: body.run_id,
      started_at: body.started_at,
    });
    if (result.acquired) {
      res.json({ success: true, locked: true });
    } else {
      // 409 Conflict — semantically correct, and lets a caller distinguish
      // "someone else holds the lock" from a generic 5xx error.
      res.status(409).json({ success: false, locked: false, holder: result.holder });
    }
  } catch (err: any) {
    res.status(500).json({ error: "Lock failed", detail: err.message });
  }
});

// ─── POST /admin/runs/lock/release ────────────────────────────
// Body: { agent, run_id }. Releasing a lock you don't hold (already
// released, or already lost to a newer holder) is a no-op, not an error —
// always 200, `released` reports whether a row was actually deleted.
router.post("/lock/release", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const body = req.body as { agent?: unknown; run_id?: unknown };
  const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  if (!isNonEmptyString(body.agent) || !isNonEmptyString(body.run_id)) {
    res.status(400).json({
      error: "Invalid release request",
      reason: "agent, run_id are both required non-empty strings",
    });
    return;
  }

  try {
    const { released } = releaseLock({ agent: body.agent, run_id: body.run_id });
    res.json({ success: true, released });
  } catch (err: any) {
    res.status(500).json({ error: "Release failed", detail: err.message });
  }
});

// ─── POST /admin/runs/:run_id/verify ─────────────────────────
// Platform-verifier writes back here after probing each claim.
// Body: { state: VerifierState, findings: VerifierFinding[] }
//
// Idempotent on (run_id) — re-posting overwrites the prior verifier
// result. This is the *opposite* of POST / (which is no-op on dup);
// verifier output should always reflect latest probe.
router.post("/:run_id/verify", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const runId = req.params.run_id as string;
  const body = req.body as { state?: unknown; findings?: unknown };

  const validStates = ["pending", "verified", "failed", "skipped"];
  if (!validStates.includes(body.state as string)) {
    res.status(400).json({
      error: "Invalid state",
      reason: `state must be one of ${validStates.join(",")}`,
    });
    return;
  }

  if (!Array.isArray(body.findings)) {
    res.status(400).json({ error: "Invalid findings", reason: "must be array" });
    return;
  }

  // Light per-finding validation
  for (let i = 0; i < body.findings.length; i++) {
    const f = body.findings[i] as Record<string, unknown>;
    if (
      typeof f?.claim_idx !== "number" ||
      typeof f?.probe_kind !== "string" ||
      typeof f?.matched !== "boolean" ||
      typeof f?.reason !== "string" ||
      typeof f?.probed_at !== "string" ||
      (f.skipped !== undefined && typeof f.skipped !== "boolean")
    ) {
      res.status(400).json({
        error: "Invalid finding",
        reason: `findings[${i}] missing required fields (claim_idx, probe_kind, matched, reason, probed_at)`,
      });
      return;
    }
  }

  try {
    const { rowsAffected } = recordVerifierResult({
      run_id: runId,
      state: body.state as VerifierState,
      findings: body.findings as VerifierFinding[],
    });
    // Phase 4.10 — fail loud on run-not-found instead of silent 200. Closes
    // the verifier-write-bug where POST returned success even when run_id
    // typo'd or the run was deleted, leaving the verifier convinced it had
    // persisted findings that never landed.
    if (rowsAffected === 0) {
      res.status(404).json({
        error: "Run not found",
        reason: `no run with run_id=${runId}; UPDATE matched 0 rows`,
        run_id: runId,
      });
      return;
    }
    res.json({
      success: true,
      run_id: runId,
      state: body.state,
      findings_count: (body.findings as unknown[]).length,
    });
  } catch (err: any) {
    res.status(500).json({ error: "Verify failed", detail: err.message });
  }
});

export default router;
