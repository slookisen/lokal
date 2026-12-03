// ─── RFB stock count → repair of a mismatched «om oss» text ─────────────────
//
// A2A dev-request 2026-11-30-rfb-gammelt-lager-om-oss-og-telefon-repareres,
// spec point 4 (AK2). The stock count (services/rfb-stock-field-check.ts)
// stores per profile whether the stored `about` text matches the producer's
// own site. A row with outcome `mismatch` is a repair job for the nightly
// enrichment's content step (services/rfb-enrichment-nightly.ts,
// content_refresh): it is taken FIRST, and a new text is written only through
// the refresh's own write checks (quality / facts / "better than stored"
// judges, the curated lock, the owner-attested lock, the write-pause). The
// one narrow change in those checks — a homepage-sourced stored about may be
// replaced when it is the exact text the spot-check judged a mismatch — lives
// in canCorrectFactualField (storedAboutSpotCheckMismatch).
//
// This module holds the bookkeeping only, with no import of either job (both
// import it):
//   repair_status    NULL (never attempted) | 'repaired' | 'waiting'
//   repair_reason    why the last attempt wrote nothing (waiting), or
//                    'about_replaced' (repaired)
//   repair_attempted_at / repair_attempts / repaired_at / repair_run_id
// A repaired row is kept (never deleted). The nightly step's own rotation
// memory (rfb_enrichment_nightly_attempts + RFB_ENRICHMENT_RETRY_DAYS) decides
// when a waiting row is tried again — nothing here retries.

import { createHash } from "crypto";

/** sha256 of the trimmed value — the stock count's value_hash. */
export function stockValueHash(value: string): string {
  return createHash("sha256").update(value.trim()).digest("hex");
}

export const ABOUT_REPAIR_REPAIRED = "repaired";
export const ABOUT_REPAIR_WAITING = "waiting";
/** repair_reason of a repaired row. */
export const ABOUT_REPAIR_REASON_REPLACED = "about_replaced";

/**
 * agent_id → value_hash of every `about` row with outcome `mismatch` that is
 * not repaired. Read-only. A missing table / column reads as an empty queue.
 */
export function readAboutMismatchQueue(db: any): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const rows = db
      .prepare(
        `SELECT agent_id, value_hash FROM rfb_stock_field_checks
          WHERE field_name = 'about' AND outcome = 'mismatch'
            AND COALESCE(repair_status, '') <> '${ABOUT_REPAIR_REPAIRED}'`,
      )
      .all() as Array<{ agent_id: string; value_hash: string }>;
    for (const r of rows) out.set(r.agent_id, r.value_hash);
  } catch {
    /* table not there (yet): no queue */
  }
  return out;
}

/** The queued hash when the profile's CURRENT about is the text judged a mismatch, else null. PURE. */
export function currentAboutMismatchHash(
  queue: ReadonlyMap<string, string> | undefined,
  agentId: string,
  about: string | null | undefined,
): string | null {
  const hash = queue?.get(agentId);
  if (!hash || typeof about !== "string" || !about.trim()) return null;
  return stockValueHash(about) === hash ? hash : null;
}

/**
 * Record one repair attempt on the mismatch row for exactly the value that was
 * judged (agent, about, value_hash). Repaired → repair_status 'repaired' (the
 * row stays); otherwise 'waiting' with the reason. Returns whether a row was
 * updated.
 */
export function recordAboutRepairAttempt(
  db: any,
  agentId: string,
  valueHash: string,
  attempt: { repaired: boolean; reason: string; atIso: string; runId: string | null },
): boolean {
  const status = attempt.repaired ? ABOUT_REPAIR_REPAIRED : ABOUT_REPAIR_WAITING;
  const reason = attempt.repaired ? ABOUT_REPAIR_REASON_REPLACED : (attempt.reason || "unknown").slice(0, 200);
  const r = db
    .prepare(
      `UPDATE rfb_stock_field_checks
          SET repair_status = ?, repair_reason = ?, repair_attempted_at = ?,
              repair_attempts = COALESCE(repair_attempts, 0) + 1,
              repaired_at = CASE WHEN ? = '${ABOUT_REPAIR_REPAIRED}' THEN ? ELSE repaired_at END,
              repair_run_id = ?
        WHERE agent_id = ? AND field_name = 'about' AND outcome = 'mismatch' AND value_hash = ?`,
    )
    .run(status, reason, attempt.atIso, status, attempt.atIso, attempt.runId, agentId, valueHash);
  return Number(r?.changes ?? 0) > 0;
}

export interface AboutRepairSummary {
  /** about rows with outcome mismatch (repaired ones included). */
  mismatch_total: number;
  repaired: number;
  /** Attempted, nothing written: still in the content step's queue, by reason. */
  waiting: { total: number; by_reason: Record<string, number> };
  /** Never attempted by the content step yet. */
  not_attempted: number;
  last_attempted_at: string | null;
}

/** Counts for GET /admin/rfb-stock-field-check. Read-only. */
export function summarizeAboutRepair(db: any): AboutRepairSummary {
  const out: AboutRepairSummary = {
    mismatch_total: 0,
    repaired: 0,
    waiting: { total: 0, by_reason: {} },
    not_attempted: 0,
    last_attempted_at: null,
  };
  const rows = db
    .prepare(
      `SELECT repair_status, repair_reason, repair_attempted_at FROM rfb_stock_field_checks
        WHERE field_name = 'about' AND outcome = 'mismatch'`,
    )
    .all() as Array<{ repair_status: string | null; repair_reason: string | null; repair_attempted_at: string | null }>;
  for (const r of rows) {
    out.mismatch_total++;
    if (r.repair_status === ABOUT_REPAIR_REPAIRED) out.repaired++;
    else if (r.repair_status === ABOUT_REPAIR_WAITING) {
      out.waiting.total++;
      const k = r.repair_reason ?? "unknown";
      out.waiting.by_reason[k] = (out.waiting.by_reason[k] ?? 0) + 1;
    } else out.not_attempted++;
    if (r.repair_attempted_at && (!out.last_attempted_at || r.repair_attempted_at > out.last_attempted_at)) {
      out.last_attempted_at = r.repair_attempted_at;
    }
  }
  return out;
}
