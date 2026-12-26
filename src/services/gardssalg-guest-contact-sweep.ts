/**
 * Gårdssalg guest-contact sweep — dev-request
 * 2026-10-23-opplevagent-besoksforesporsler-automatisk-sletting.
 *
 * Clears the guest contact columns on `gardssalg_bookings` (guest_name,
 * guest_email, guest_phone, notes) and the free text written on cancellation
 * (cancel_reason, which can hold a name or a phone number; dev-request
 * 2026-12-25-opplevagent-avlysningsgrunn-slettes-ogsaa) so visit requests no
 * longer keep personal data forever. Eligible rows:
 *   - status confirmed_attended / no_show / cancelled and resolved_at is
 *     30 or more days old;
 *   - status reserved (never resolved) and the visit date is 30 or more days
 *     in the past. The visit date is the later of slot_at (the wished date) and
 *     suggested_slot_at (a new time the producer suggested) while the guest has
 *     not answered it (pre_status time_suggested). A suggestion that was
 *     declined or expired does not count, so it never keeps the data longer.
 * A reserved row whose visit date is in the future, or a resolved row younger
 * than 30 days, is untouched.
 *
 * guest_name / guest_email are NOT NULL in the schema, so they are set to the
 * fixed sentinel GARDSSALG_SWEPT_SENTINEL (''); guest_phone, notes and
 * cancel_reason become NULL. Every other column (provider_id, slot_at, party_size, status,
 * billable, commission_rate, booking_ref/id, timestamps) is kept. A row is
 * "already swept" when name/email equal the sentinel and phone, notes and
 * cancel_reason are NULL, so the sweep is idempotent, and a row whose contact
 * data was cleared earlier but still has a cancel_reason is picked up.
 *
 * Date handling: slot_at / resolved_at may be ISO ("2026-10-01T10:00:00.000Z")
 * or SQLite ("YYYY-MM-DD HH:MM:SS", UTC, no offset). Both are normalised in JS
 * by parseStoredUtc() — never compared as raw strings.
 *
 * Privacy: returns and logs only booking ids and counts, never contents.
 * No-op (count 0) when the experiences DB is unavailable.
 *
 * Wired into the once-daily tick in src/index.ts behind
 * GARDSSALG_GUEST_CONTACT_SWEEP_LIVE (dryRun unless exactly "true").
 */

import { getDb as getVerticalDb } from "../database/db-factory";

export const GARDSSALG_SWEPT_SENTINEL = "";
export const GARDSSALG_SWEEP_CUTOFF_DAYS = 30;

let _testDb: any = null;
export function __setGardssalgGuestContactSweepTestDb(db: any): void {
  _testDb = db;
}

export interface GardssalgGuestContactSweepResult {
  sweptIds: string[];
  sweptCount: number;
  dryRun: boolean;
}

const RESOLVED_STATUSES: ReadonlySet<string> = new Set(["confirmed_attended", "no_show", "cancelled"]);

/** Parse an ISO or SQLite-style timestamp as UTC ms; NaN when unparseable. */
export function parseStoredUtc(v: unknown): number {
  if (typeof v !== "string" || !v.trim()) return NaN;
  let s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    s = s.replace(" ", "T") + "Z"; // no offset stored => UTC
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    s += "T00:00:00Z";
  }
  return Date.parse(s);
}

/** True when the sweep has cleared the guest's contact data on this booking. */
export function isGuestContactSwept(booking: { guest_name?: string | null; guest_email?: string | null }): boolean {
  return booking.guest_name === GARDSSALG_SWEPT_SENTINEL && booking.guest_email === GARDSSALG_SWEPT_SENTINEL;
}

/** The visit date of an unresolved request: the later of the wished time and an open suggestion. */
function visitDateMs(row: { slot_at: string; suggested_slot_at: string | null; pre_status: string | null }): number {
  const slot = parseStoredUtc(row.slot_at);
  const suggested = row.pre_status === "time_suggested" ? parseStoredUtc(row.suggested_slot_at) : NaN;
  if (!Number.isFinite(suggested)) return slot;
  return Number.isFinite(slot) ? Math.max(slot, suggested) : suggested;
}

function resolveDb(): any | null {
  if (_testDb) return _testDb;
  try {
    return getVerticalDb("experiences");
  } catch {
    return null;
  }
}

export function sweepExpiredGardssalgGuestContact(
  cutoffDays: number = GARDSSALG_SWEEP_CUTOFF_DAYS,
  now: Date = new Date(),
  dryRun: boolean = false
): GardssalgGuestContactSweepResult {
  const empty: GardssalgGuestContactSweepResult = { sweptIds: [], sweptCount: 0, dryRun };
  const db = resolveDb();
  if (!db) return empty;
  const cutoffMs = now.getTime() - cutoffDays * 24 * 60 * 60 * 1000;

  let candidates: Array<{ booking_id: string; status: string; pre_status: string | null; slot_at: string; suggested_slot_at: string | null; resolved_at: string | null }>;
  try {
    candidates = db.prepare(`
      SELECT booking_id, status, pre_status, slot_at, suggested_slot_at, resolved_at
      FROM gardssalg_bookings
      WHERE NOT (guest_name = ? AND guest_email = ? AND guest_phone IS NULL AND notes IS NULL
                 AND cancel_reason IS NULL)
    `).all(GARDSSALG_SWEPT_SENTINEL, GARDSSALG_SWEPT_SENTINEL);
  } catch (err) {
    // Table or column missing (experiences not initialised). Logged, so that a
    // count of 0 from a failed query is not mistaken for nothing to delete.
    console.error("[gardssalg-guest-contact-sweep] query failed, nothing swept:", err instanceof Error ? err.message : String(err));
    return empty;
  }

  const ids: string[] = [];
  for (const c of candidates) {
    let clock = NaN;
    if (RESOLVED_STATUSES.has(c.status)) clock = parseStoredUtc(c.resolved_at);
    else if (c.status === "reserved") clock = visitDateMs(c);
    if (Number.isFinite(clock) && clock <= cutoffMs) ids.push(c.booking_id);
  }

  if (!dryRun && ids.length) {
    const upd = db.prepare(`
      UPDATE gardssalg_bookings
      SET guest_name = ?, guest_email = ?, guest_phone = NULL, notes = NULL, cancel_reason = NULL
      WHERE booking_id = ?
    `);
    db.transaction(() => {
      for (const id of ids) upd.run(GARDSSALG_SWEPT_SENTINEL, GARDSSALG_SWEPT_SENTINEL, id);
    })();
  }
  return { sweptIds: ids, sweptCount: ids.length, dryRun };
}
