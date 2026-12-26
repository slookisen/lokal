// ─── Admin-corrected address guard ───────────────────────────────────────────
// dev-request 2026-11-08-rfb-adresse-skriveveier-respekterer-admin-retting
// (Daniel live 2026-11-08, Lega «Litangen 2»).
//
// POST /admin/agents/content-correction (field "address", lokal#1457) writes
// agent_knowledge.address with one audit row: field_name 'address',
// changed_by 'admin', notes starting with "content-correction-". It does not
// touch field_provenance on purpose, so nothing else records that a person
// corrected the value — and every automatic address write path could put the
// old value back on the next enrichment run.
//
// isAdminCorrectedAddress() is the one shared check those write paths use:
// true when the LATEST real address change in the audit log is such an admin
// content-correction AND its new_value is still the column's value. So:
//   - a newer owner change (owner-portal audit row, or an owner write that
//     changed the column without an audit row) lifts the guard;
//   - a newer content-correction takes over and protects its own value;
//   - a REMOVAL (content-correction { field: "address", remove: true }, new_value
//     NULL) protects the EMPTY column: the street address was somebody else's,
//     and no automatic writer may put any street address back — a name search
//     that found one stranger's address finds the next one too. The owner or a
//     new content-correction still can (dev-request 2026-12-22-rfb-feil-
//     adresser-fra-navnesok);
//   - audit rows that record no change (old_value = new_value, e.g. the Brreg
//     backfill's provenance-only row) are not "the latest change" and are
//     skipped, so they cannot lift the guard.
// Read-only: it never writes, and it never looks at field_provenance or
// curated_fields.
//
// Owner lanes (claim token / API key → ownerUpdate, the owner portal) do not
// call this — the owner always wins. The shared admin key is never treated as
// the owner (same rule as the W40 phone guard), so `dataSource: "owner"` or an
// incoming `source_type: "owner"` record on an admin lane is not an exemption;
// an admin relay of an owner's new address goes through content-correction.

/** Outcome/reason string every guarded write path reports. */
export const ADMIN_CORRECTED = "admin_corrected" as const;

/** content-correction's audit notes start with its batch tag "content-correction-YYYYMMDD-HHMMSS". */
export const CONTENT_CORRECTION_NOTES_PREFIX = "content-correction-";

/** The slice of a better-sqlite3 handle this module needs. */
interface DbLike {
  prepare(sql: string): { get(...params: unknown[]): unknown };
}

/**
 * The text columns content-correction writes with an audit row of the same
 * field_name (address: dev-request 2026-11-08; about: dev-request
 * 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, slice 2; postal_code
 * and city, which follow an address correction: dev-request 2026-12-22-rfb-
 * feil-adresser-fra-navnesok). A fixed list, so the column name is never taken
 * from input.
 */
export type AdminCorrectableField = "address" | "about" | "postal_code" | "city";

// changed_at is written both as "YYYY-MM-DD HH:MM:SS" (datetime('now')) and as
// ISO text; datetime() reads both, so the two formats order correctly against
// each other. Rows in the same second keep insertion order (rowid).
const LATEST_CHANGE_SQL = `
  SELECT changed_by, new_value, notes
    FROM agent_knowledge_audit
   WHERE agent_id = ? AND field_name = ? AND old_value IS NOT new_value
   ORDER BY COALESCE(datetime(changed_at), changed_at) DESC, rowid DESC
   LIMIT 1`;

const CURRENT_VALUE_SQL: Record<AdminCorrectableField, string> = {
  address: `SELECT address AS value FROM agent_knowledge WHERE agent_id = ?`,
  about: `SELECT about AS value FROM agent_knowledge WHERE agent_id = ?`,
  postal_code: `SELECT postal_code AS value FROM agent_knowledge WHERE agent_id = ?`,
  city: `SELECT city AS value FROM agents WHERE id = ?`,
};

function currentValue(db: DbLike, agentId: string, field: AdminCorrectableField): string | null {
  const row = db.prepare(CURRENT_VALUE_SQL[field]).get(agentId) as { value?: string | null } | undefined;
  return row?.value ?? null;
}

/**
 * True when the agent's `field` is protected: the latest audited change of
 * that field is an admin content-correction and its value is still in the
 * column — or, for a removal, the column is still empty. Fails open (false) on
 * any read error, so a guard bug never blocks a write path outright.
 */
export function isAdminCorrectedField(db: DbLike, agentId: string, field: AdminCorrectableField): boolean {
  try {
    const latest = db.prepare(LATEST_CHANGE_SQL).get(agentId, field) as
      | { changed_by?: string | null; new_value?: string | null; notes?: string | null }
      | undefined;
    if (!latest) return false;
    if (latest.changed_by !== "admin") return false;
    if (!String(latest.notes ?? "").startsWith(CONTENT_CORRECTION_NOTES_PREFIX)) return false;
    const current = currentValue(db, agentId, field);
    // A removal: protected as long as the column stays empty (NULL or '').
    if ((latest.new_value ?? "").trim() === "") return (current ?? "").trim() === "";
    return current !== null && latest.new_value === current;
  } catch {
    return false;
  }
}

/**
 * Should an automatic (non-owner) write of `incoming` to `field` be refused?
 * True only when the field is admin-corrected and `incoming` is a different
 * value (compared trimmed). `undefined` (field not in the write) and the same
 * value are never refused.
 */
export function adminCorrectedFieldBlocks(
  db: DbLike,
  agentId: string,
  field: AdminCorrectableField,
  incoming: unknown,
): boolean {
  if (incoming === undefined) return false;
  const next = incoming === null ? "" : String(incoming).trim();
  let current: string | null;
  try {
    current = currentValue(db, agentId, field);
  } catch {
    return false;
  }
  if (next === (current ?? "").trim()) return false;
  return isAdminCorrectedField(db, agentId, field);
}

/**
 * True when the agent's address is protected: the latest audited address
 * change is an admin content-correction and its value is still in the column,
 * or it was removed there and the column is still empty.
 * Fails open (false) on any read error, so a guard bug never blocks a write
 * path outright.
 */
export function isAdminCorrectedAddress(db: DbLike, agentId: string): boolean {
  return isAdminCorrectedField(db, agentId, "address");
}

/**
 * Should an automatic (non-owner) write of `incoming` to the address column be
 * refused? True only when the agent is admin-corrected and `incoming` is a
 * different value (compared trimmed). `undefined` (no address in the write)
 * and the same value are never refused.
 */
export function adminCorrectedAddressBlocks(db: DbLike, agentId: string, incoming: unknown): boolean {
  return adminCorrectedFieldBlocks(db, agentId, "address", incoming);
}
