// ─── RFB outreach: the follow-up's promise is kept (promise_given) ──────────
//
// dev-request 2026-11-15-rfb-utsending-loftesetning-holdes. The RFB follow-up
// text (rfb-outreach-v4-followup) ends with «Jeg skriver ikke igjen om dette.»
// An address that has received a template carrying that sentence gets no
// further cold RFB e-mail. A third RFB touch needs new text and a new choice
// by Daniel, not a change here.
//
// The v5 second-contact texts (2026-12-13) drop the sentence; they are NOT in
// RFB_PROMISE_TEMPLATE_IDS. The rule reads the TEMPLATE NAME, never the text,
// from two sources:
//   1. outreach_sent_log → crm_messages.raw_metadata.template (the RFB job
//      files `template` on every compose since the v4 deploy, 2026-10-25).
//   2. rfb_marketing_send_ledger rows with touch='second' and status
//      'sent'/'unknown' whose `template` is a promise template OR is NULL.
//      The job writes the rendered template id on the row since dev-request
//      2026-12-13-oppfolgingstekster-uten-loftet-rfb-og-opplevagent-runde-2-3,
//      which switched every NEW second touch to the v5 texts (rfb-outreach-
//      v5-followup / rfb-outreach-v5-thin-followup) — those carry no promise,
//      so a v5 row is NOT counted here. A row with no template is from before
//      that switch, when the job rendered the second touch only from
//      rfb-outreach-v4-followup or rfb-outreach-v4-thin-followup (text I / L,
//      both promise templates): it is counted as promise given. This also
//      covers sends whose CRM row has no template (filed before the
//      template was recorded, or not yet confirmed into outreach_sent_log):
//      such rows are counted as promise given — conservative, it can only
//      hold an address back, never admit one. 'reserved' is NOT counted: it
//      is the job's own in-flight row for the send being made right now
//      (an orphaned 'reserved' row stays covered by the 60-day cooldown).
//
// Any matching send counts, not only the latest one: once the promise was
// given, a later send would break it whatever that send's template was. This
// includes the "latest send" case the dev-request names.
//
// A reply does not lift the rule here: the gate already holds replied
// producers, and a conversation continues on its thread (/threads/:id/send),
// which this check does not touch. Read-only; no personal data in the
// reason code.

import type Database from "better-sqlite3";
import { RFB_OUTREACH_FOLLOWUP_TEMPLATE_ID, RFB_OUTREACH_THIN_FOLLOWUP_TEMPLATE_ID } from "./rfb-outreach-template";

export const PROMISE_GIVEN_REASON = "promise_given";

/**
 * Template ids whose text promises not to write again: text I and text L
 * (thin-profile follow-up, dev-request 2026-11-29-rfb-tynn-profil-egen-tekst-
 * i-stedet-for-hold — L carries the same sentence).
 */
export const RFB_PROMISE_TEMPLATE_IDS: ReadonlySet<string> = new Set([
  RFB_OUTREACH_FOLLOWUP_TEMPLATE_ID,
  RFB_OUTREACH_THIN_FOLLOWUP_TEMPLATE_ID,
]);

// The ledger is created by init.ts on every booted database; a database that
// lacks it (hand-built test schema) must not take the whole gate down, so the
// ledger leg is probed, not assumed — same reasoning as the cross-platform
// vertical_id probe in admin-outreach-candidates.ts. A ledger without the
// `template` column (from before the migration) has only pre-switch rows, so
// every second touch on it counts — the same as a NULL template.
type LedgerShape = "none" | "no_template" | "with_template";

function ledgerShape(db: Database.Database): LedgerShape {
  const has = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rfb_marketing_send_ledger'`).get();
  if (!has) return "none";
  const cols = (db.prepare(`PRAGMA table_info(rfb_marketing_send_ledger)`).all() as Array<{ name: string }>).map((c) => c.name);
  return cols.includes("template") ? "with_template" : "no_template";
}

/** SQL + its positional params, in the order the placeholders appear. */
function promiseQuery(shape: LedgerShape, email: string | null): { sql: string; params: string[] } {
  const ids = [...RFB_PROMISE_TEMPLATE_IDS];
  const placeholders = ids.map(() => "?").join(", ");
  const filter = (col: string) => (email !== null ? `AND LOWER(${col}) = ?` : "");
  const emailParam = email !== null ? [email] : [];
  const params: string[] = [...ids, ...emailParam];
  let sql = `
    SELECT LOWER(o.recipient_email) AS email
      FROM outreach_sent_log o
      JOIN crm_messages m ON m.id = o.message_id
     WHERE o.recipient_email IS NOT NULL AND o.recipient_email != ''
       AND m.direction = 'out'
       AND (CASE WHEN json_valid(m.raw_metadata)
                 THEN json_extract(m.raw_metadata, '$.template') END) IN (${placeholders})
       ${filter("o.recipient_email")}`;
  if (shape !== "none") {
    const templateClause =
      shape === "with_template" ? `AND (l.template IS NULL OR l.template IN (${placeholders}))` : "";
    sql += `
    UNION
    SELECT LOWER(l.recipient_email) AS email
      FROM rfb_marketing_send_ledger l
     WHERE l.touch = 'second' AND l.status IN ('sent', 'unknown')
       ${templateClause}
       ${filter("l.recipient_email")}`;
    if (shape === "with_template") params.push(...ids);
    params.push(...emailParam);
  }
  return { sql, params };
}

/** Every address (lower-cased) that has been given the promise. One pass, for the gate. */
export function loadRfbPromiseGivenEmails(db: Database.Database): Set<string> {
  const q = promiseQuery(ledgerShape(db), null);
  const rows = db.prepare(q.sql).all(...q.params) as Array<{ email: string }>;
  return new Set(rows.map((r) => r.email));
}

/** Single-address form, for the send path (executeCompose). */
export function hasRfbPromiseGiven(db: Database.Database, email: string): boolean {
  const normalized = String(email ?? "").trim().toLowerCase();
  if (!normalized) return false;
  const q = promiseQuery(ledgerShape(db), normalized);
  const row = db.prepare(`SELECT 1 AS hit FROM (${q.sql}) LIMIT 1`).get(...q.params) as { hit: number } | undefined;
  return !!row;
}
