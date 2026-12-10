// ─── RFB write pause → the one narrow exception: the about repair queue ─────
//
// A2A dev-request "stikkprøven leser kildesiden og pause på ferske
// skrivinger", spec point B5 (Daniel-authorized). While the RFB enrichment
// write pause is active, exactly ONE kind of write may pass: a write that
// replaces an `about` value standing in the stock count's repair queue
// (rfb_stock_field_checks, field_name 'about', outcome 'mismatch', not
// repaired — services/rfb-stock-about-repair.ts) with a new text that passed
// the normal write checks. Everything else still gets 423 exactly as before.
//
// Who may ask for it: ONLY the nightly RFB enrichment job's content step
// (services/rfb-enrichment-nightly.ts, content_refresh), through
// refreshRfbCandidateHomepage's internal `writePauseException` option. No
// HTTP route reads it from a request; the admin write routes keep their own
// unconditional pause gate.
//
// Where it is decided (all must hold, else the 423 stands — fail closed):
//   1. here, before any fetch (decideRfbAboutRepairPauseException): the guard
//      denial is a STORED pause, not a lookup failure (fail_closed), and for
//      the rfb vertical only (the agent's own vertical_id is exactly 'rfb');
//      the rfb pause row reads enabled; the agent has an unrepaired about
//      mismatch row whose value_hash is the one the step passed; and the
//      CURRENT stored about hashes to it.
//   2. in refreshHomepageContent's synchronous write stretch (admin-
//      knowledge.ts): only the `about` candidate survives, it must have been
//      approved by the quality / facts / "better than stored" judges, pass
//      canCorrectFactualField (curated lock, owner-attested value) as always,
//      and the queue row + stored about are re-checked
//      (rfbAboutRepairPauseExceptionStillHolds) right before the write.
//   3. every exception write records a row in enrichment_write_pause_
//      exceptions INSIDE the write's own transaction: no row, no write.
//
// Dental and Opplevagent (experiences) pauses have no exception.

import type Database from "better-sqlite3";
import {
  assertEnrichmentWriteAllowed,
  assertEnrichmentWriteAllowedForAgents,
  getEnrichmentWritePause,
} from "./enrichment-write-pause";
import { ABOUT_REPAIR_REPAIRED, stockValueHash } from "./rfb-stock-about-repair";

/** The only field the exception ever writes. */
export const RFB_PAUSE_EXCEPTION_FIELD = "about";
/** enrichment_write_pause_exceptions.kind of this exception. */
export const RFB_PAUSE_EXCEPTION_KIND = "about_repair_queue";

/** The rfb pause as the nightly step sees it. */
export type RfbWritePauseKind = "off" | "paused" | "fail_closed";

/** off | paused (a stored pause) | fail_closed (the guard could not read). Never throws. */
export function rfbWritePauseKind(db: Database.Database | (() => Database.Database)): RfbWritePauseKind {
  try {
    const r = assertEnrichmentWriteAllowed(db, "rfb");
    if (r.allowed) return "off";
    return r.fail_closed ? "fail_closed" : "paused";
  } catch {
    return "fail_closed";
  }
}

/**
 * The queue + stored-value half of the decision: the agent has an unrepaired
 * `about` mismatch row with exactly this value_hash, and its CURRENT stored
 * about hashes to it. Throws on a read failure (callers fail closed).
 */
function queueAndStoredAboutHold(db: Database.Database, agentId: string, storedValueHash: string): boolean {
  if (typeof storedValueHash !== "string" || storedValueHash === "") return false;
  const q = db
    .prepare(
      `SELECT value_hash FROM rfb_stock_field_checks
        WHERE agent_id = ? AND field_name = 'about' AND outcome = 'mismatch'
          AND COALESCE(repair_status, '') <> ?`,
    )
    .get(agentId, ABOUT_REPAIR_REPAIRED) as { value_hash: string } | undefined;
  if (!q || q.value_hash !== storedValueHash) return false;
  const k = db.prepare(`SELECT about FROM agent_knowledge WHERE agent_id = ?`).get(agentId) as
    | { about: string | null }
    | undefined;
  const about = k?.about;
  if (typeof about !== "string" || about.trim() === "") return false;
  return stockValueHash(about) === storedValueHash;
}

/**
 * Before any fetch: may this agent's about repair pass the live RFB write
 * pause? true only when every condition in the header (point 1) holds. Any
 * read failure, a fail-closed guard, a non-rfb agent or no pause at all →
 * false (the caller then answers write_paused / 423 as before, or — with no
 * pause — needs no exception).
 */
export function decideRfbAboutRepairPauseException(
  db: Database.Database,
  agentId: string,
  storedValueHash: string,
): boolean {
  try {
    if (typeof agentId !== "string" || agentId.trim() === "") return false;
    const guard = assertEnrichmentWriteAllowedForAgents(() => db, [agentId]);
    if (guard.allowed || guard.fail_closed || guard.vertical !== "rfb") return false;
    const a = db.prepare(`SELECT vertical_id FROM agents WHERE id = ?`).get(agentId) as
      | { vertical_id: string | null }
      | undefined;
    if (!a || a.vertical_id !== "rfb") return false;
    if (!getEnrichmentWritePause(db, "rfb").enabled) return false;
    return queueAndStoredAboutHold(db, agentId, storedValueHash);
  } catch {
    return false;
  }
}

/** In the write stretch: the queue row and stored about still hold. Never throws (false on error). */
export function rfbAboutRepairPauseExceptionStillHolds(
  db: Database.Database,
  agentId: string,
  storedValueHash: string,
): boolean {
  try {
    return queueAndStoredAboutHold(db, agentId, storedValueHash);
  } catch {
    return false;
  }
}

export interface RfbPauseExceptionRecord {
  agentId: string;
  storedValueHash: string;
  runId: string | null;
  pauseReason: string | null;
  atIso: string;
}

/** One durable row per exception write. Called inside the write's transaction; throws on failure. */
export function recordRfbWritePauseException(db: Database.Database, rec: RfbPauseExceptionRecord): void {
  db.prepare(
    `INSERT INTO enrichment_write_pause_exceptions
       (vertical, agent_id, field_name, kind, run_id, old_value_hash, pause_reason, created_at)
     VALUES ('rfb', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    rec.agentId,
    RFB_PAUSE_EXCEPTION_FIELD,
    RFB_PAUSE_EXCEPTION_KIND,
    rec.runId,
    rec.storedValueHash,
    rec.pauseReason === null ? null : String(rec.pauseReason).slice(0, 500),
    rec.atIso,
  );
}

export interface RfbWritePauseExceptionSummary {
  total: number;
  last_at: string | null;
  last_run_id: string | null;
}

/** Read-only counts for GET /admin/rfb-stock-field-check. A missing table reads as zero. */
export function summarizeRfbWritePauseExceptions(db: Database.Database): RfbWritePauseExceptionSummary {
  try {
    const r = db
      .prepare(
        `SELECT COUNT(*) AS n, MAX(created_at) AS last_at FROM enrichment_write_pause_exceptions WHERE vertical = 'rfb'`,
      )
      .get() as { n: number; last_at: string | null };
    const last = r.last_at
      ? (db
          .prepare(
            `SELECT run_id FROM enrichment_write_pause_exceptions WHERE vertical = 'rfb' AND created_at = ? ORDER BY id DESC LIMIT 1`,
          )
          .get(r.last_at) as { run_id: string | null } | undefined)
      : undefined;
    return { total: Number(r.n) || 0, last_at: r.last_at ?? null, last_run_id: last?.run_id ?? null };
  } catch {
    return { total: 0, last_at: null, last_run_id: null };
  }
}
