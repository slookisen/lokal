// ─── The owner lock on a dental clinic's columns ─────────────────────────────
// A2A dev-request 2026-12-28-cs-endringsvei-mangler-for-dental.
//
// When customer service has corrected a clinic on the clinic's own word
// (services/dental-owner-correction.ts, called only by the change-request
// worker), dental_agents.owner_corrected_fields names the columns it wrote:
//   { "navn": { "at": "<ISO>", "by": "cs-change-request:chg-…" }, … }
// The automatic writers must not put their own value back:
//   - updateDentalAgent (the enrichment PUT, the Places batch, the schema-probe
//     sweep, the geocode worker) leaves the locked columns out of its patch,
//     and their entries in field_provenance as stored: the display rules read
//     those (a quote makes «Akuttvakt», the owner's record shows the value),
//   - Stage V does not record or correct opening hours the clinic gave,
//   - the hjemmeside discovery / cleanup / offentlig-klinikk routes, the triage
//     job and the Brreg address sweep skip a row whose column is locked.
// The one writer that passes the lock is the next owner correction. That is
// also the way back: a change request with the old value.
//
// PURE: no imports, so dental-store.ts can read it without a cycle.

/** The column on dental_agents (init-dental.ts). */
export const DENTAL_OWNER_LOCK_COLUMN = "owner_corrected_fields";

export interface DentalOwnerLockEntry {
  at: string;
  by: string;
}
export type DentalOwnerLocks = Record<string, DentalOwnerLockEntry>;

/** The stored JSON as a map; {} for NULL, malformed JSON or anything but an object. */
export function parseDentalOwnerLocks(raw: unknown): DentalOwnerLocks {
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as DentalOwnerLocks) : {};
  } catch {
    return {};
  }
}

/** Where the clinic is: these belong together, and the map point follows them. */
export const DENTAL_ADDRESS_COLUMNS: readonly string[] = ["adresse", "postnummer", "poststed", "fylke"];
const DENTAL_MAP_POINT_COLUMNS: readonly string[] = ["lat", "lng", "geocode_source", "geocode_confidence"];

/**
 * An automatic writer's patch without the columns the owner has corrected. The
 * map point goes too when the patch carried an address that was left out: it is
 * the point of that other address. A patch with a map point alone (the geocode
 * worker, which looks up the stored address) keeps it.
 */
export function withoutOwnerLocked<T extends object>(patch: T, locks: DentalOwnerLocks): { patch: T; dropped: string[] } {
  const dropped = Object.keys(patch).filter((k) => Object.prototype.hasOwnProperty.call(locks, k));
  if (dropped.length === 0) return { patch, dropped };
  if (dropped.some((k) => DENTAL_ADDRESS_COLUMNS.includes(k))) {
    dropped.push(...DENTAL_MAP_POINT_COLUMNS.filter((k) => k in patch));
  }
  const kept = Object.fromEntries(Object.entries(patch).filter(([k]) => !dropped.includes(k))) as T;
  return { patch: kept, dropped };
}

/** field_provenance also has these under the import's and the Places batch's names. */
const PROVENANCE_ALIAS: Record<string, string> = { adresse: "address", telefon: "phone", hjemmeside: "website" };

/** `next` with the locked columns' entries as they are in `stored`: kept, put back or left out. */
export function provenanceKeepingOwnerLocked(
  next: Record<string, unknown> | null,
  stored: Record<string, unknown> | null,
  locks: DentalOwnerLocks,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = { ...(next ?? {}) };
  for (const column of Object.keys(locks)) {
    for (const key of PROVENANCE_ALIAS[column] ? [column, PROVENANCE_ALIAS[column]] : [column]) {
      if (stored && Object.prototype.hasOwnProperty.call(stored, key)) out[key] = stored[key];
      else delete out[key];
    }
  }
  return next === null && Object.keys(out).length === 0 ? null : out;
}

/** `focus` without what gives the akutt badge: «akutt» as a patient group (dental-acute-claim.ts). */
export function withoutAkuttFocus<T>(focus: readonly T[]): T[] {
  return focus.filter((f) => !(typeof f === "string" && /akutt/i.test(f)));
}

/**
 * SQL clause: the column is not owner-corrected on this row (for the routes
 * that write one column with their own UPDATE). `column` is a constant in the
 * calling code, never input. Malformed JSON reads as no lock, as in
 * parseDentalOwnerLocks.
 */
export function dentalColumnNotOwnerLockedSql(column: string): string {
  if (!/^[a-z_]+$/.test(column)) throw new Error(`invalid column name: ${column}`);
  return `(CASE WHEN json_valid(${DENTAL_OWNER_LOCK_COLUMN}) THEN json_type(${DENTAL_OWNER_LOCK_COLUMN}, '$.${column}') IS NULL ELSE 1 END)`;
}
