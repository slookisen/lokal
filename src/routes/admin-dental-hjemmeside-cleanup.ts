// ─── POST /admin/dental/hjemmeside-cleanup-sweep ────────────────────────────
// dev-request 2026-07-18-dental-hjemmeside-directory-portal-cleanup.
//
// WHY: dental_agents.hjemmeside is meant to be a clinic's OWN homepage, but
// many rows actually carry a directory-listing site, a booking portal, or an
// industry-association URL (legelisten.no, tannlegerinorge.no, ...) instead
// — see src/services/dental-hjemmeside-classifier.ts for the classification
// logic and its own doc comment for the full background (46% enrichment hit
// rate on dirty URLs vs 83% on real clinic homepages). This endpoint is the
// (repeatable) sweep that moves those bad values OUT of hjemmeside and INTO
// the additive directory_url column (see init-dental.ts) — additive and
// reversible: nothing is deleted, hjemmeside is simply cleared so it stops
// polluting enrichment, and the original value + why it was moved is
// preserved both in directory_url and in field_provenance.
//
// Candidate set: dental_agents rows with hjemmeside IS NOT NULL AND
// directory_url IS NULL (a row this sweep already cleaned is never
// re-scanned — directory_url IS NULL doubles as the "not yet cleaned"
// marker), ordered created_at ASC, id ASC for a deterministic, oldest-first
// batch.
//
// Hard batch cap: HJEMMESIDE_CLEANUP_BATCH_CAP rows per call — mirrors
// BRREG_SWEEP_BATCH_CAP (admin-agents.ts) / the description-truncation-sweep
// convention (admin-knowledge.ts): this endpoint never walks the full
// backlog synchronously in one request, and reports remaining_count so a
// caller knows there's more.
//
// dry_run (STRICT-FALSE parse, same convention as every other admin sweep
// in this codebase): body.dry_run !== false — only the literal JSON boolean
// `false` triggers a real write; null/"false"/0/""/undefined all mean
// dry-run.
//
// Apply path: for each row classified bad by the scan above, RE-FETCH the
// row's CURRENT hjemmeside/directory_url immediately before writing
// (re-verify pattern from admin-domain-coherence.ts's auto_fixable apply
// loop) — if hjemmeside changed since the scan, or directory_url is no
// longer NULL (already cleaned by a concurrent call), the row is skipped
// rather than clobbered. Otherwise, in one UPDATE: copy hjemmeside ->
// directory_url, set hjemmeside = NULL, and merge a provenance entry for the
// "hjemmeside" field into field_provenance (parsing whatever's already
// there so every OTHER field's provenance survives untouched). A row the
// classifier does NOT flag is never touched by this endpoint, dry-run or
// apply.
//
// Requires X-Admin-Key header (same requireAdmin pattern as every other
// admin route file in this codebase).
//
// Non-goals (do not extend this endpoint to cover these — separate future
// slices per the dev-request): no nedlagt/closed-clinic flagging, no Brreg
// homepage re-discovery, no retry-list for proxy-blocked domains, no live
// URL fetching, no changes to enrichment scoring/queueing logic.

import { Router, Request, Response } from "express";
import { getDb } from "../database/db-factory";
import { dentalEnrichmentWritePauseBlock } from "../services/dental-enrichment-write-pause";
import { ENRICHMENT_WRITE_PAUSE_HTTP_STATUS } from "../services/enrichment-write-pause";
import { classifyHjemmeside, type HjemmesideBadReason } from "../services/dental-hjemmeside-classifier";
import { DENTAL_OWNER_LOCK_COLUMN, parseDentalOwnerLocks } from "../services/dental-owner-lock";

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

// Hard per-call cap on how many candidate rows are scanned/(potentially)
// cleaned in a single POST — mirrors BRREG_SWEEP_BATCH_CAP (admin-agents.ts):
// never walk the whole backlog synchronously in one request.
export const HJEMMESIDE_CLEANUP_BATCH_CAP = 200;

// Dry-run/apply response arrays are capped to a smaller sample than the scan
// batch itself — mirrors TRUNCATION_SWEEP_RESPONSE_CAP's "counts are exact,
// listed rows are capped" convention (admin-knowledge.ts).
export const HJEMMESIDE_CLEANUP_SAMPLE_CAP = 50;

interface CandidateRow {
  id: string;
  navn: string;
  hjemmeside: string;
  field_provenance: string | null;
}

// Shared WHERE clause for both the count and the capped batch query, so the
// two can never drift out of sync with each other.
function candidateWhereSql(): string {
  // dev-request 2026-09-02-dental-hjemmeside-hygiene-og-brreg-gjenfinning
  // (steg 2c, first prod run 2026-09-02): 5 526 of 6 975 rows store an EMPTY
  // STRING, not NULL, in hjemmeside, so the original `IS NOT NULL` clause
  // made the candidate set ~all rows and the oldest-first 200-row batch was
  // the same 200 empty rows on every call (10 apply rounds: scanned 200,
  // cleaned 0, remaining 6 973). Empty strings have nothing to classify.
  return "hjemmeside IS NOT NULL AND TRIM(hjemmeside) <> '' AND directory_url IS NULL";
}

function countCandidates(db: ReturnType<typeof getDb>): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM dental_agents WHERE ${candidateWhereSql()}`)
    .get() as { n: number };
  return row?.n ?? 0;
}

// Deterministic, oldest-registered-first ordering (created_at, then id as a
// tiebreaker) — a hard LIMIT means only up to HJEMMESIDE_CLEANUP_BATCH_CAP
// rows are ever scanned/cleaned per invocation.
//
// `offset` (dev-request 2026-09-02-dental-hjemmeside-hygiene-og-brreg-
// gjenfinning, steg 2c): a scanned-but-clean row stays a candidate forever
// (that is correct -- it is a real homepage), which means a caller that
// always starts at 0 can never see past the first `cap` clean rows. The
// caller pages with `offset` (response carries `next_offset`) so one sweep
// pass covers the whole candidate set; classification is pure and cheap,
// only the writes are bounded by the cap.
function fetchCandidateBatch(db: ReturnType<typeof getDb>, cap: number, offset = 0): CandidateRow[] {
  return db
    .prepare(
      `SELECT id, navn, hjemmeside, field_provenance FROM dental_agents
       WHERE ${candidateWhereSql()}
       ORDER BY created_at ASC, id ASC
       LIMIT ? OFFSET ?`,
    )
    .all(cap, offset) as CandidateRow[];
}

// Parse body.offset: non-negative integer, default 0. Anything else → 0.
export function parseSweepOffset(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return 0;
  return Math.floor(raw);
}

// Parse dental_agents.field_provenance (JSON string, possibly null/malformed)
// into a plain object — malformed/non-object/array JSON is treated as empty
// so a corrupted existing blob never blocks a cleanup write (mirrors
// parseFieldProvenance in admin-domain-coherence.ts).
function parseFieldProvenance(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export interface HjemmesideProvenanceEntry {
  cleaned_reason: string;
  previous_value: string;
  cleaned_at: string;
}

/**
 * Merges a single hjemmeside-cleanup provenance entry into an existing
 * field_provenance blob, preserving every OTHER field's provenance
 * untouched — only the "hjemmeside" key is set/overwritten. Pure — exported
 * for unit-testing.
 */
export function mergeHjemmesideCleanupProvenance(
  existingRaw: string | null | undefined,
  entry: HjemmesideProvenanceEntry,
): string {
  const existing = parseFieldProvenance(existingRaw);
  return JSON.stringify({ ...existing, hjemmeside: entry });
}

export interface FlaggedRow {
  id: string;
  navn: string;
  hjemmeside: string;
  reason: HjemmesideBadReason;
}

// Classifies every row in a batch, keeping only the ones the classifier
// flags as bad. Pure — exported for unit-testing / reuse by the dry-run and
// apply paths so both always agree on the candidate set.
export function classifyCandidateBatch(rows: CandidateRow[]): FlaggedRow[] {
  const flagged: FlaggedRow[] = [];
  for (const row of rows) {
    const result = classifyHjemmeside(row.hjemmeside);
    if (result.isBad && result.reason) {
      flagged.push({ id: row.id, navn: row.navn, hjemmeside: row.hjemmeside, reason: result.reason });
    }
  }
  return flagged;
}

export interface ApplyCleanupOutcome {
  applied: boolean;
  previous_hjemmeside?: string;
  reason?: HjemmesideBadReason;
}

// Re-fetches a single row's CURRENT hjemmeside/directory_url/field_provenance
// and, ONLY if it's still exactly the row this `flag` was computed from (same
// hjemmeside value, still un-cleaned) AND still classifies as bad on that
// fresh read, writes the cleanup in one UPDATE. Otherwise it's a no-op skip
// — this is the re-verify-immediately-before-writing guard (mirrors
// admin-domain-coherence.ts's auto_fixable apply loop) that stops a row
// whose hjemmeside changed (or that another call already cleaned) between an
// earlier scan and this write from being clobbered. Exported standalone so
// the "changed since the scan" skip path can be unit-tested directly,
// without needing an actual concurrent request (this handler has no `await`
// in its own request-body scan-then-write path, so that race can't be
// reproduced through two ordinary sequential HTTP calls alone).
export function applyHjemmesideCleanupToRow(
  db: ReturnType<typeof getDb>,
  flag: FlaggedRow,
  nowIso: string,
): ApplyCleanupOutcome {
  const current = db
    .prepare(`SELECT hjemmeside, directory_url, field_provenance, ${DENTAL_OWNER_LOCK_COLUMN} AS owner_locks FROM dental_agents WHERE id = ?`)
    .get(flag.id) as
    | { hjemmeside: string | null; directory_url: string | null; field_provenance: string | null; owner_locks: string | null }
    | undefined;
  if (!current) return { applied: false }; // row gone since the scan — skip
  if ("hjemmeside" in parseDentalOwnerLocks(current.owner_locks)) return { applied: false }; // the clinic gave this address itself
  if (current.directory_url !== null) return { applied: false }; // already cleaned by something else — skip
  if (current.hjemmeside !== flag.hjemmeside) return { applied: false }; // changed since the scan — never clobber

  // Re-verify against the CURRENT value, not the earlier scan read —
  // belt-and-braces alongside the equality check just above.
  const recheck = classifyHjemmeside(current.hjemmeside);
  if (!recheck.isBad || !recheck.reason) return { applied: false };

  const mergedProvenance = mergeHjemmesideCleanupProvenance(current.field_provenance, {
    cleaned_reason: recheck.reason,
    previous_value: current.hjemmeside,
    cleaned_at: nowIso,
  });
  db.prepare(
    `UPDATE dental_agents
        SET directory_url = ?, hjemmeside = NULL, field_provenance = ?, updated_at = datetime('now')
      WHERE id = ?`,
  ).run(current.hjemmeside, mergedProvenance, flag.id);

  return { applied: true, previous_hjemmeside: current.hjemmeside, reason: recheck.reason };
}

const router = Router();

router.post("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  // STRICT-FALSE parse — identical convention to every other admin sweep in
  // this codebase (POST /admin/description-truncation-sweep,
  // /admin/agents/brreg-catalog-sweep, ...): writes execute ONLY on the
  // literal JSON boolean false.
  const body = (req.body ?? {}) as { dry_run?: unknown; offset?: unknown };
  const dryRun = body.dry_run !== false;
  const offset = parseSweepOffset(body.offset);

  try {
    const db = getDb("dental");
    const candidateCount = countCandidates(db);
    const batchRows = fetchCandidateBatch(db, HJEMMESIDE_CLEANUP_BATCH_CAP, offset);
    const flagged = classifyCandidateBatch(batchRows);
    // Paging cursor for the caller: null once this batch was the last one.
    // On apply, cleaned rows leave the candidate set, so the next page
    // starts `cleaned` rows earlier than offset + scanned (computed below).
    const lastPage = batchRows.length < HJEMMESIDE_CLEANUP_BATCH_CAP;

    if (dryRun) {
      res.json({
        success: true,
        dry_run: true,
        scanned: batchRows.length,
        would_clean_count: flagged.length,
        would_clean: flagged.slice(0, HJEMMESIDE_CLEANUP_SAMPLE_CAP).map((r) => ({
          id: r.id,
          navn: r.navn,
          hjemmeside: r.hjemmeside,
          reason: r.reason,
        })),
        // Dry-run makes ZERO writes, so this arithmetic prediction is exact:
        // if this exact batch were applied, only the flagged (would_clean)
        // rows would ever leave the candidate set — every scanned-but-not-
        // flagged row (a legitimate clinic homepage) stays a candidate
        // forever, so it must NOT be subtracted (candidateCount -
        // batchRows.length was the bug: it subtracted the whole scanned
        // batch, silently treating good rows as if they'd been resolved).
        remaining_count: Math.max(0, candidateCount - flagged.length),
        offset,
        next_offset: lastPage ? null : offset + batchRows.length,
      });
      return;
    }

    // Enrichment write-pause fence: apply/write mode only, before the first write.
    // Dry-run and read paths stay open.
    const pauseBlock = dentalEnrichmentWritePauseBlock();
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }

    // Apply: re-fetch + re-verify each flagged row's CURRENT state
    // immediately before writing (see applyHjemmesideCleanupToRow) — a row
    // that changed (or was already cleaned by a concurrent call) since the
    // scan above is skipped, never clobbered.
    const cleaned: Array<{ id: string; navn: string; previous_hjemmeside: string; reason: string }> = [];
    const nowIso = new Date().toISOString();
    const tx = db.transaction(() => {
      for (const flag of flagged) {
        const outcome = applyHjemmesideCleanupToRow(db, flag, nowIso);
        if (!outcome.applied || !outcome.previous_hjemmeside || !outcome.reason) continue;
        cleaned.push({
          id: flag.id,
          navn: flag.navn,
          previous_hjemmeside: outcome.previous_hjemmeside,
          reason: outcome.reason,
        });
      }
    });
    tx();

    // Apply DOES write, so remaining_count must be the TRUE current
    // candidate count, re-queried from the DB after the transaction —
    // NOT candidateCount - batchRows.length (that arithmetic silently
    // subtracted every scanned row, including the ones the classifier did
    // NOT flag — a legitimate clinic homepage that was merely scanned stays
    // a candidate forever, it never leaves the WHERE clause, so it must
    // never be subtracted as if resolved). Only actually-cleaned rows
    // (cleaned.length, which can be < flagged.length if applyHjemmeside
    // CleanupToRow skipped some as stale/already-cleaned) truly leave the
    // candidate set, so a fresh COUNT(*) is the only accurate source here.
    const remainingCount = countCandidates(db);

    res.json({
      success: true,
      dry_run: false,
      scanned: batchRows.length,
      would_clean_count: flagged.length,
      cleaned_count: cleaned.length,
      cleaned: cleaned.slice(0, HJEMMESIDE_CLEANUP_SAMPLE_CAP),
      remaining_count: remainingCount,
      offset,
      next_offset: lastPage ? null : Math.max(0, offset + batchRows.length - cleaned.length),
    });
  } catch (err: any) {
    res.status(500).json({ error: "Hjemmeside cleanup sweep failed", detail: err?.message ?? String(err) });
  }
});

export default router;
