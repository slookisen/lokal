// ─── The Message-ID the recipient actually sees ──────────────────────────
// dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 10
// («Riktig ID»).
//
// We hand our mail to Resend's SMTP relay with a nodemailer Message-ID
// (`<…@rettfrabonden.com>`), and that is the id we keep (crm_messages.id for the
// gårdssalg send, crm_outbox.result_id for compose / reply sends). Resend / Amazon
// SES rewrites it on the wire: the recipient sees `<0102…@eu-west-1.amazonses.com>`,
// and Resend's webhook events carry that SES id in data.message_id. So:
//   • the webhook learns it (learnProviderMessageId, called from
//     processResendWebhookEvent) onto crm_messages.provider_message_id — only for a
//     message the STRICT resolver linked, first seen wins, never overwritten;
//   • events link by it (resend-webhook.ts resolveCrmMessageByMessageId);
//   • a follow-up threads on it (threadingHeadersFor: In-Reply-To = the id the
//     recipient saw, References = both ids); unknown → exactly as before;
//   • an inbound reply naming it links to its thread (cs-inbound.ts).
// Stored normalised: trimmed, without <>, lower-case — the form cs-inbound.ts
// compares Message-IDs on.

import type Database from "better-sqlite3";
import { getDb } from "../database/init";

/** RFC 5322 line limit — a longer "id" is junk, never stored. */
const MAX_MESSAGE_ID_LENGTH = 998;

/** `<Abc@Host>` → `abc@host`; null when it is not a plausible Message-ID. */
export function normalizeProviderMessageId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().replace(/^<+/, "").replace(/>+$/, "").trim().toLowerCase();
  if (!v || v.length > MAX_MESSAGE_ID_LENGTH || /[\s<>]/.test(v)) return null;
  const at = v.indexOf("@");
  if (at <= 0 || at === v.length - 1) return null;
  return v;
}

/** The outbound crm_messages.id whose recipient-visible id is `norm` (normalised), or null. */
export function crmMessageByProviderMessageId(norm: string, db: Database.Database = getDb()): { id: string; to_emails: string | null; thread_id: string } | null {
  const r = db
    .prepare(
      `SELECT id, to_emails, thread_id FROM crm_messages
        WHERE provider_message_id = ? AND direction = 'out'
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(norm) as { id: string; to_emails: string | null; thread_id: string } | undefined;
  return r ?? null;
}

/**
 * The recipient-visible id (normalised) of the outbound message we sent with
 * Message-ID `ours`, or null when it is not known. `ours` is matched the way the
 * two outreach jobs keep it: as crm_messages.id (gårdssalg) or as
 * crm_outbox.result_id (compose / reply sends). Read-only; throws only on a DB error.
 */
export function providerMessageIdForOurs(ours: unknown, db: Database.Database = getDb()): string | null {
  const norm = normalizeProviderMessageId(ours);
  if (!norm || typeof ours !== "string") return null;
  const raw = ours.trim().replace(/^<+/, "").replace(/>+$/, "").trim();
  const idForms = Array.from(new Set([`<${raw}>`, raw, `<${norm}>`, norm]));
  const byId = db.prepare(`SELECT provider_message_id AS p FROM crm_messages WHERE id = ? AND direction = 'out'`);
  for (const f of idForms) {
    const r = byId.get(f) as { p: string | null } | undefined;
    if (r?.p) return r.p;
  }
  // Same expression as idx_crm_outbox_result_id_norm (init.ts), so the lookup is indexed.
  const r = db
    .prepare(
      `SELECT m.provider_message_id AS p FROM crm_outbox o JOIN crm_messages m ON m.id = o.crm_message_id
        WHERE LOWER(REPLACE(REPLACE(o.result_id,'<',''),'>','')) = ? AND m.direction = 'out'
          AND m.provider_message_id IS NOT NULL
        ORDER BY o.processed_at DESC LIMIT 1`,
    )
    .get(norm) as { p: string | null } | undefined;
  return r?.p ?? null;
}

export interface ThreadingHeaders {
  /** In-Reply-To value (angle brackets included). */
  inReplyToMessageId: string;
  /** References ids, oldest first; absent → References = In-Reply-To (as before). */
  referencesMessageIds?: string[];
}

/**
 * Threading headers for a follow-up on the message we sent as `ours`. When the
 * recipient-visible id is known: In-Reply-To = that id, References = both ids
 * (`<provider> <ours>`). Otherwise — and on any lookup error — exactly what the
 * callers sent before: In-Reply-To = References = `ours`, unchanged.
 */
export function threadingHeadersFor(ours: string, db?: Database.Database): ThreadingHeaders {
  let provider: string | null = null;
  try {
    provider = providerMessageIdForOurs(ours, db ?? getDb());
  } catch (err: any) {
    console.warn(`[provider-message-id] lookup failed (threading on our own id): ${err?.message ?? err}`);
    provider = null;
  }
  if (!provider || provider === normalizeProviderMessageId(ours)) return { inReplyToMessageId: ours };
  const oursBracketed = /^<.*>$/.test(ours.trim()) ? ours.trim() : `<${ours.trim()}>`;
  return { inReplyToMessageId: `<${provider}>`, referencesMessageIds: [`<${provider}>`, oursBracketed] };
}

export type LearnProviderMessageIdOutcome = "stored" | "already_known" | "conflict" | "taken_by_other" | "not_found";

/**
 * Store `providerId` (normalised) as the recipient-visible id of outbound message
 * `crmMessageId` — only when its column is still NULL (first seen wins). A
 * different value already there, or the same id already on ANOTHER message, is a
 * conflict: nothing is written, it is logged. The caller decides WHICH message
 * (only the strict resolver's link may reach here).
 */
export function learnProviderMessageId(
  crmMessageId: string,
  providerId: string,
  db: Database.Database = getDb(),
): LearnProviderMessageIdOutcome {
  const other = db
    .prepare(`SELECT id FROM crm_messages WHERE provider_message_id = ? AND id <> ? LIMIT 1`)
    .get(providerId, crmMessageId) as { id: string } | undefined;
  if (other) {
    console.warn(`[provider-message-id] conflict: ${providerId} is already the provider id of another message — not stored on ${crmMessageId}`);
    return "taken_by_other";
  }
  const changes = db
    .prepare(`UPDATE crm_messages SET provider_message_id = ? WHERE id = ? AND direction = 'out' AND provider_message_id IS NULL`)
    .run(providerId, crmMessageId).changes;
  if (changes > 0) return "stored";
  const cur = db.prepare(`SELECT provider_message_id AS p FROM crm_messages WHERE id = ? AND direction = 'out'`).get(crmMessageId) as
    | { p: string | null }
    | undefined;
  if (!cur) return "not_found";
  if (cur.p === providerId) return "already_known";
  console.warn(`[provider-message-id] conflict: ${crmMessageId} already has a different provider id — kept, ${providerId} not stored`);
  return "conflict";
}
