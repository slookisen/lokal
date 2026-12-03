// ─── expired-address-hold.ts ──────────────────────────────────────────────
// dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 8:
// «"Message expired" er en død adresse.» A Resend `email.bounced` event of
// bounce type Transient whose diagnostic says the mail expired undelivered
// («Message expired», e.g. after 840 minutes of retries) means the receiving
// side never took the mail — in the two cases measured 2026-11-29 the domain
// did not exist (NXDOMAIN) or had no MX record. Such an address is held out of
// the NEXT outreach round on both platforms until another address is found
// for the producer: the hold is keyed on the exact (normalized) address, so a
// new address is never held.
//
// An ordinary transient bounce (mailbox full, greylisting, …) holds nothing.
// Nothing here touches email_bounces, agent_blocklist or any profile; the
// receiver's output for hard bounces, complaints and suppressions is
// unchanged (point 12). Readers: computeOutreachCandidates (RFB, routes/
// admin-outreach-candidates.ts) and the Opplevagent round selection (routes/
// opplevelser.ts). Admin list: GET /admin/resend-webhook/expired.

import { getDb } from "../database/init";
import { normalizeEmail } from "./blocklist-service";

const DETAIL_MAX_CHARS = 300;
const EXPIRED_RE = /\bmessage\s+expired\b/i;

/**
 * True for a bounce that expired undelivered: bounce.type "Transient"
 * (case-insensitive) AND «message expired» (case-insensitive, any whitespace
 * between the words) in bounce.message or bounce.subType. Pure.
 */
export function isMessageExpiredBounce(bounce: unknown): boolean {
  if (!bounce || typeof bounce !== "object") return false;
  const b = bounce as { type?: unknown; subType?: unknown; message?: unknown };
  if (typeof b.type !== "string" || b.type.trim().toLowerCase() !== "transient") return false;
  return [b.message, b.subType].some((v) => typeof v === "string" && EXPIRED_RE.test(v));
}

/**
 * Records (or refreshes) the hold for `email`. Runs inside the receiver's
 * transaction. Idempotency per event comes from the receiver's svix-id ledger;
 * a second expiry for the same address bumps expired_count / last_expired_at.
 */
export function recordExpiredHold(input: { email: string; at: string; svixId: string; detail: string | null }): void {
  const email = normalizeEmail(input.email);
  if (!email) return;
  const detail = input.detail ? input.detail.slice(0, DETAIL_MAX_CHARS) : null;
  getDb()
    .prepare(
      `INSERT INTO email_expired_holds (email, first_expired_at, last_expired_at, expired_count, last_svix_id, last_detail)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         last_expired_at = excluded.last_expired_at,
         expired_count = email_expired_holds.expired_count + 1,
         last_svix_id = excluded.last_svix_id,
         last_detail = excluded.last_detail`,
    )
    .run(email, input.at, input.at, input.svixId, detail);
}

/** Every held address, normalized. One read per selection pass. */
export function loadExpiredHoldEmails(db: ReturnType<typeof getDb> = getDb()): Set<string> {
  const out = new Set<string>();
  for (const r of db.prepare(`SELECT email FROM email_expired_holds`).all() as Array<{ email: string | null }>) {
    const e = normalizeEmail(r.email);
    if (e) out.add(e);
  }
  return out;
}

/** The hold for one address, or null. Case- and whitespace-insensitive. */
export function findExpiredHold(
  email: string | null | undefined,
  db: ReturnType<typeof getDb> = getDb(),
): { email: string; last_expired_at: string } | null {
  const e = normalizeEmail(email);
  if (!e) return null;
  const row = db
    .prepare(`SELECT email, last_expired_at FROM email_expired_holds WHERE email = ? LIMIT 1`)
    .get(e) as { email: string; last_expired_at: string } | undefined;
  return row ?? null;
}

export interface ExpiredHoldRow {
  email: string;
  first_expired_at: string;
  last_expired_at: string;
  expired_count: number;
  detail: string | null;
}

/** Admin list, newest expiry first. */
export function listExpiredHolds(db: ReturnType<typeof getDb> = getDb()): { count: number; held: ExpiredHoldRow[] } {
  const held = db
    .prepare(
      `SELECT email, first_expired_at, last_expired_at, expired_count, last_detail AS detail
         FROM email_expired_holds
        ORDER BY last_expired_at DESC, email`,
    )
    .all() as ExpiredHoldRow[];
  return { count: held.length, held };
}
