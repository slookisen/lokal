// ─── Admin: POST /admin/agents/html-entity-sweep ───────────────────────────
//
// One-off cleanup of HTML codes («G&#229;rd», «&lt;p&gt;Vi selger…») stored in
// `agents.description` and `agent_knowledge.about`. They came from scraped
// pages whose codes an older decoder did not know. 2026-12-22: 39 of 1721
// descriptions in GET /api/marketplace/agents. Six more end inside a tag the
// scrape cut off («… <link rel='stylesheet' id=…»); that tail goes too. Text
// that is page code (CSS, scripts, templates) is not for this route:
// POST /admin/agents/description-code-artifact-sweep empties it.
//
// Readers no longer depend on this: readableProse decodes where rows are read
// (marketplace-registry rowToAgent, knowledge-service getKnowledge), and
// storableProse where text is written. The sweep makes the stored value the
// same as the shown one, for everything that reads the tables directly.
//
// Same discipline as its siblings (admin-agents-internal-note-sweep.ts is the
// model): dry run unless `apply`; owner-locked and curated fields, and text a
// producer wrote (self-registered, or owner data), are never written; the row
// is re-read inside its own transaction; one agent_knowledge_audit row per
// change with the FULL old value (that is the way back); the enrichment write
// pause blocks the whole request; and at most HTML_ENTITY_SWEEP_MAX_ITEMS
// changes per field and call. A second run finds nothing: storableProse is
// idempotent.
//
// Names are only reported (`names_with_codes`), never written: the profile's
// address is computed from the name, so a rename goes through
// PATCH /api/marketplace/agents/:id, which keeps the old address working.

import { Router, Request, Response } from "express";
import { randomUUID } from "crypto";
import { getDb } from "../database/init";
import { isCustomerSnapshot } from "../services/customer-rule";
import { adminCorrectedAboutBlocks } from "../services/admin-corrected-about";
import { storableProse } from "../services/description-quality";
import {
  enrichmentWritePauseBlockForAgents,
  ENRICHMENT_WRITE_PAUSE_HTTP_STATUS,
} from "../services/enrichment-write-pause";

const router = Router();

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  if (((req.headers["x-admin-key"] as string) || "") !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return false;
  }
  return true;
}

/** Hard cap per field and call — same as the siblings. */
export const HTML_ENTITY_SWEEP_MAX_ITEMS = 200;

/** DB seam for tests — same rationale as the siblings' own. */
let dbOverrideForTesting: ReturnType<typeof getDb> | null = null;
export function __setHtmlEntitySweepDbForTesting(db: ReturnType<typeof getDb> | null): void {
  dbOverrideForTesting = db;
}
function db_(): ReturnType<typeof getDb> {
  return dbOverrideForTesting ?? getDb();
}

type Field = "description" | "about";
type ItemOutcome =
  | "would_write"
  | "written"
  | "skipped_claimed"
  | "skipped_curated"
  | "skipped_owner_text"
  | "skipped_unchanged"
  | "not_found"
  | "error";

interface ResultItem {
  agent_id: string;
  name: string;
  field: Field;
  outcome: ItemOutcome;
  old_value_preview?: string;
  new_value_preview?: string;
  detail?: string;
}

interface Snapshot {
  id: string;
  name: string;
  claimed_at: string | null;
  description: string | null;
  about: string | null;
  curated_fields: string | null;
  origin: string | null;
  data_source: string | null;
  owner_updated_at: string | null;
  verified_claims: number;
}

const SNAPSHOT_SQL = `
  SELECT a.id AS id, a.name AS name, a.claimed_at AS claimed_at,
         a.description AS description, k.about AS about, k.curated_fields AS curated_fields,
         a.origin AS origin, k.data_source AS data_source,
         k.owner_updated_at AS owner_updated_at,
         (SELECT COUNT(*) FROM agent_claims c
           WHERE c.agent_id = a.id AND c.status = 'verified') AS verified_claims
    FROM agents a
    LEFT JOIN agent_knowledge k ON k.agent_id = a.id`;

/**
 * 80 characters from just before the first difference, so the report shows
 * the change itself and not the same opening twice. The full old value is in
 * the audit row.
 */
function previewPair(before: string, after: string): { old_value_preview: string; new_value_preview: string } {
  let i = 0;
  while (i < before.length && i < after.length && before[i] === after[i]) i++;
  const from = Math.max(0, i - 20);
  const cut = (s: string) => (from > 0 ? "…" : "") + s.slice(from, from + 80) + (s.length > from + 80 ? "…" : "");
  return { old_value_preview: cut(before), new_value_preview: cut(after) };
}

/**
 * Stored value → cleaned value, or null when there is nothing to clean here.
 * storableProse leaves page code as it is, so those rows stay whole for
 * description-code-artifact-sweep, whichever of the two is run first.
 */
function cleanedValue(value: string | null): string | null {
  if (typeof value !== "string") return null;
  const cleaned = storableProse(value);
  return cleaned === value ? null : cleaned;
}

function isFieldCurated(curatedFieldsJson: string | null, field: Field): boolean {
  if (!curatedFieldsJson) return false;
  try {
    const parsed = JSON.parse(curatedFieldsJson);
    return !!parsed && typeof parsed === "object" && !!(parsed as Record<string, unknown>)[field];
  } catch {
    // Unreadable locks: assume the field is locked. Nothing is lost by
    // waiting, since readers get the decoded text anyway.
    return true;
  }
}

/** Why this field may not be written, or null when it may. */
function lockOutcome(db: ReturnType<typeof getDb>, row: Snapshot, field: Field, cleaned: string): ItemOutcome | null {
  if (isCustomerSnapshot(row)) return "skipped_claimed";
  // A producer can write text without having claimed the profile: at the
  // public registration, or with the profile's own API key. data_source goes
  // back to «auto» at the next enrichment write; owner_updated_at stays.
  if (
    row.origin === "self_registered" || row.owner_updated_at ||
    row.data_source === "owner" || row.data_source === "hybrid"
  ) return "skipped_owner_text";
  if (isFieldCurated(row.curated_fields, field)) return "skipped_curated";
  // A text a person corrected with content-correction is locked by its audit row.
  if (field === "about" && adminCorrectedAboutBlocks(db, row.id, cleaned)) return "skipped_curated";
  return null;
}

/** Clean ONE field of ONE agent — fresh re-read inside its own transaction. */
function applyOne(agentId: string, field: Field, notes: string): { outcome: ItemOutcome; before?: string; after?: string; detail?: string } {
  const db = db_();
  try {
    return db.transaction((): { outcome: ItemOutcome; before?: string; after?: string } => {
      const cur = db.prepare(`${SNAPSHOT_SQL} WHERE a.id = ?`).get(agentId) as Snapshot | undefined;
      if (!cur) return { outcome: "not_found" };
      const before = cur[field];
      const after = cleanedValue(before);
      if (before === null || after === null) return { outcome: "skipped_unchanged" };
      const locked = lockOutcome(db, cur, field, after);
      if (locked) return { outcome: locked, before, after };

      // `about` is nullable, `description` is NOT NULL: a value that was
      // nothing but codes («&#xE145;») becomes NULL / ''.
      const stored = field === "about" && after === "" ? null : after;
      if (field === "description") {
        db.prepare("UPDATE agents SET description = ? WHERE id = ?").run(stored, agentId);
      } else {
        db.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run(stored, agentId);
      }
      db.prepare(
        `INSERT INTO agent_knowledge_audit
           (id, agent_id, field_name, old_value, new_value, changed_by, changed_by_email, changed_at, notes)
         VALUES (?, ?, ?, ?, ?, 'system', NULL, datetime('now'), ?)`,
      ).run(randomUUID(), agentId, field, before, stored, notes);
      return { outcome: "written", before, after };
    })();
  } catch (e: any) {
    return { outcome: "error", detail: e?.message ?? String(e) };
  }
}

function countOutcomes(results: ResultItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of results) counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
  return counts;
}

router.post("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const db = db_();

  // Read-only scan of the whole catalog first: the pause gate below needs to
  // know which rows the request would write.
  const rows = db.prepare(`${SNAPSHOT_SQL} ORDER BY a.id ASC`).all() as Snapshot[];
  const batchOf = (field: Field) => {
    const candidates = rows
      .map((row) => ({ row, before: row[field] as string, after: cleanedValue(row[field]) }))
      .filter((c): c is { row: Snapshot; before: string; after: string } => c.after !== null)
      .map((c) => ({ ...c, locked: lockOutcome(db, c.row, field, c.after) }));
    // Locked rows stay candidates forever, so they never take a place in the
    // cap from a row that can be cleaned.
    const writable = candidates.filter((c) => c.locked === null);
    return { candidates, locked: candidates.filter((c) => c.locked !== null), batch: writable.slice(0, HTML_ENTITY_SWEEP_MAX_ITEMS), remaining: Math.max(0, writable.length - HTML_ENTITY_SWEEP_MAX_ITEMS) };
  };
  const work: Record<Field, ReturnType<typeof batchOf>> = { description: batchOf("description"), about: batchOf("about") };

  // Enrichment write pause — fails CLOSED, blocks the WHOLE request, dry run
  // included (same as the siblings).
  const pauseBlock = enrichmentWritePauseBlockForAgents(db_, [
    ...work.description.batch.map((c) => c.row.id),
    ...work.about.batch.map((c) => c.row.id),
  ]);
  if (pauseBlock) {
    res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
    return;
  }

  const body = (req.body ?? {}) as { apply?: unknown; reason?: unknown };
  const apply =
    body.apply === true || body.apply === 1 || body.apply === "1" || body.apply === "true" ||
    req.query?.apply === "1" || req.query?.apply === "true";
  const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "html-entity-sweep";
  const batchTag = `html-entity-sweep-${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}`;

  const run = (field: Field): ResultItem[] => {
    const base = (c: { row: Snapshot }) => ({ agent_id: c.row.id, name: c.row.name, field });
    const locked = work[field].locked.map((c) => ({ ...base(c), outcome: c.locked as ItemOutcome, ...previewPair(c.before, c.after) }));
    const batch = work[field].batch.map((c): ResultItem => {
      if (!apply) return { ...base(c), outcome: "would_write", ...previewPair(c.before, c.after) };
      const w = applyOne(c.row.id, field, `${batchTag}: ${reason}`);
      return {
        ...base(c),
        outcome: w.outcome,
        ...(w.before !== undefined && w.after !== undefined ? previewPair(w.before, w.after) : {}),
        ...(w.detail ? { detail: w.detail } : {}),
      };
    });
    return [...batch, ...locked];
  };
  const report = (field: Field) => {
    const results = run(field);
    return { candidates: work[field].candidates.length, remaining_after_this_call: work[field].remaining, counts: countOutcomes(results), results };
  };

  res.json({
    success: true,
    dry_run: !apply,
    batch_tag: batchTag,
    scanned: rows.length,
    description: report("description"),
    about: report("about"),
    names_with_codes: rows
      .filter((r) => cleanedValue(r.name) !== null)
      .map((r) => ({ agent_id: r.id, name: r.name, decoded: cleanedValue(r.name) })),
  });
});

export default router;
