// ─── Admin-removed phone guard ───────────────────────────────────────────────
// dev-request 2026-11-30-rfb-gammelt-lager-om-oss-og-telefon-repareres, point 6
// (Daniel live 2026-11-30: remove the phone numbers at Telemark Fermentering
// and PlanBi — they are not on the producers' own sites).
//
// POST /admin/agents/content-correction { field: "phone", remove: true }
// empties agent_knowledge.phone with one audit row: field_name 'phone',
// old_value = the removed number, new_value NULL, changed_by 'admin', notes
// starting with "content-correction-" (and listing the removed number's
// field_provenance sources). That audit row IS the mark — same design as
// services/admin-corrected-address.ts: field_provenance is not touched (it is
// the cross-source evidence record, not a block list), and every automatic
// phone write path asks this module before it fills the column again.
//
// isAdminRemovedPhone() returns the removed number while the removal stands:
// the LATEST real phone change in the audit log (old_value IS NOT new_value)
// is such an admin content-correction removal AND the column is still empty.
//   - a newer owner/admin/system change that put a number in (with an audit
//     row), or any write that filled the column, lifts the mark;
//   - audit rows that record no change are skipped, so they cannot lift it.
// adminRemovedPhoneBlocks() refuses an automatic write only when it carries the
// SAME number (8 national digits, +47/0047 and separators ignored). A
// DIFFERENT number is not refused here: it still has to pass that write
// path's normal rules (source-page check, fill-empty-only, …). Unlike the
// address guard — which protects the corrected VALUE, so any other value is a
// regression — a removal says only «this number is wrong»; a new number from
// a source is new evidence. The same number is refused whatever source sends
// it (Google Places, the homepage, Brreg, Bondens marked, an enrichment PUT),
// which covers «the same old source» and also the same number arriving from a
// second copy of the stale listing.
//
// Owner lanes (claim token / API key, the owner portal) never call this — the
// owner always wins. The shared admin key is never the owner (same rule as the
// W40 phone guard and the address guard).
// Read-only. Fails open (null / false) on a read error, so a guard bug never
// blocks a write path outright.

import { CONTENT_CORRECTION_NOTES_PREFIX } from "./admin-corrected-address";

/** Outcome/reason string every guarded phone write path reports. */
export const ADMIN_REMOVED = "admin_removed" as const;

/** The slice of a better-sqlite3 handle this module needs. */
interface DbLike {
  prepare(sql: string): { get(...params: unknown[]): unknown };
}

const LATEST_PHONE_CHANGE_SQL = `
  SELECT changed_by, old_value, new_value, notes
    FROM agent_knowledge_audit
   WHERE agent_id = ? AND field_name = 'phone' AND old_value IS NOT new_value
   ORDER BY COALESCE(datetime(changed_at), changed_at) DESC, rowid DESC
   LIMIT 1`;

/** Phone identity: 8 national digits when the value normalizes (a leading
 *  47/0047 country code dropped), else all its digits. "" for no digits. */
export function phoneDigitsIdentity(value: unknown): string {
  if (value === null || value === undefined) return "";
  const digits = String(value).replace(/\D/g, "");
  const m = /^(?:0047|47)(\d{8})$/.exec(digits);
  return m ? m[1]! : digits;
}

/**
 * The number an admin removed, while that removal stands (latest real phone
 * change is a content-correction removal and the column is still empty);
 * null otherwise.
 */
export function isAdminRemovedPhone(db: DbLike, agentId: string): string | null {
  try {
    const latest = db.prepare(LATEST_PHONE_CHANGE_SQL).get(agentId) as
      | { changed_by?: string | null; old_value?: string | null; new_value?: string | null; notes?: string | null }
      | undefined;
    if (!latest) return null;
    if (latest.changed_by !== "admin") return null;
    if (!String(latest.notes ?? "").startsWith(CONTENT_CORRECTION_NOTES_PREFIX)) return null;
    if ((latest.new_value ?? "").trim() !== "") return null;
    const removed = (latest.old_value ?? "").trim();
    if (!removed) return null;
    const row = db.prepare(`SELECT phone FROM agent_knowledge WHERE agent_id = ?`).get(agentId) as
      | { phone?: string | null }
      | undefined;
    if ((row?.phone ?? "").trim() !== "") return null;
    return removed;
  } catch {
    return null;
  }
}

/**
 * Should an automatic (non-owner) write of `incoming` to the phone column be
 * refused? True only when the agent's phone was removed by an admin and
 * `incoming` is that same number. Empty/absent incoming is never refused.
 */
export function adminRemovedPhoneBlocks(db: DbLike, agentId: string, incoming: unknown): boolean {
  const want = phoneDigitsIdentity(incoming);
  if (!want) return false;
  const removed = isAdminRemovedPhone(db, agentId);
  return removed !== null && phoneDigitsIdentity(removed) === want;
}
