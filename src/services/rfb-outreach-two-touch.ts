// ─── RFB outreach: at most two cold e-mails per producer (max_two_touches) ──
//
// dev-request 2026-12-13-oppfolgingstekster-uten-loftet-rfb-og-opplevagent-
// runde-2-3. Until then every second touch carried the promise (texts I/L), so
// promise_given alone kept a third touch from being built. The v5 second
// contact carries no promise, and the gate's max-touch-vern only holds from
// its threshold (3 by default), so this rule holds the limit of two:
//
//   an address OR agent that already has a second touch in the RFB job's
//   ledger (rfb_marketing_send_ledger, touch='second', status reserved/sent/
//   unknown, any template), or an address with two or more RFB rows in
//   outreach_sent_log, gets no further cold RFB e-mail.
//
// Note on the outreach_sent_log leg: it counts ROWS, not touches by the job.
// Two RFB rows of any origin — e.g. an old manual mail plus the job's first
// touch — also hold the address, even though the job itself sent only once.
// That is intentional: it errs on the safe side of «høyst to».
//
// One rule, two readers:
//   • routes/admin-outreach-candidates.ts (mode=second) drops held rows BEFORE
//     the limit cut (suppressed_counts.max_two_touches), via
//     loadRfbTwoTouchHeld — otherwise held rows, sorted oldest-contact-first,
//     would fill the job's fetch limit and crowd out real second touches.
//   • services/rfb-marketing-daily.ts re-checks each second-touch candidate
//     with rfbAlreadyHadTwoTouches (defence in depth, after the cut).
//   • routes/crm.ts (compose: rfb, resend_send, createdBy=claude) refuses a
//     held address, with { countReserved: false }: the job reserves its own
//     ledger row (status 'reserved') BEFORE it calls compose, so counting
//     'reserved' there would refuse the job's own second touch. An orphaned
//     'reserved' row is still held by the job's and the gate's checks.
//
// Read-only. Tables/columns are probed, not assumed: a database without the
// ledger has no ledger leg; outreach_sent_log without vertical_id (pre-steg-3)
// holds only RFB rows (the column's default is 'rfb'), so every row counts.

import type Database from "better-sqlite3";

export const RFB_MAX_TWO_TOUCHES_REASON = "max_two_touches";

interface Shape {
  ledger: boolean;
  osl: boolean;
  oslVertical: boolean;
}

function shape(db: Database.Database): Shape {
  const has = (t: string) =>
    !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t);
  const osl = has("outreach_sent_log");
  let oslRecipient = false;
  let oslVertical = false;
  if (osl) {
    const cols = (db.prepare(`PRAGMA table_info(outreach_sent_log)`).all() as Array<{ name: string }>).map((c) => c.name);
    oslRecipient = cols.includes("recipient_email");
    oslVertical = cols.includes("vertical_id");
  }
  return { ledger: has("rfb_marketing_send_ledger"), osl: osl && oslRecipient, oslVertical };
}

function ledgerWhere(countReserved: boolean): string {
  return countReserved
    ? `touch = 'second' AND status IN ('reserved', 'sent', 'unknown')`
    : `touch = 'second' AND status IN ('sent', 'unknown')`;
}

function oslWhere(s: Shape): string {
  return s.oslVertical ? `vertical_id = 'rfb' AND recipient_email IS NOT NULL` : `recipient_email IS NOT NULL`;
}

/** Single address/agent form — the daily job's per-candidate re-check. */
export function rfbAlreadyHadTwoTouches(
  db: Database.Database,
  email: string,
  agentId: string | null,
  opts: { countReserved?: boolean } = {},
): boolean {
  const countReserved = opts.countReserved ?? true;
  const normalized = String(email ?? "").trim().toLowerCase();
  const s = shape(db);
  if (s.ledger) {
    const hit = db
      .prepare(
        `SELECT 1 AS hit FROM rfb_marketing_send_ledger
          WHERE ${ledgerWhere(countReserved)}
            AND (LOWER(TRIM(recipient_email)) = ? OR agent_id = ?) LIMIT 1`,
      )
      .get(normalized, agentId ? String(agentId) : null);
    if (hit) return true;
  }
  if (s.osl && normalized) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM outreach_sent_log
          WHERE ${oslWhere(s)} AND LOWER(TRIM(recipient_email)) = ?`,
      )
      .get(normalized) as { n: number } | undefined;
    if ((row?.n ?? 0) >= 2) return true;
  }
  return false;
}

/** Bulk form for the gate: one pass, lower-cased/trimmed emails + agent ids. */
export interface RfbTwoTouchHeld {
  emails: Set<string>;
  agentIds: Set<string>;
  has(email: string, agentId: string): boolean;
}

export function loadRfbTwoTouchHeld(db: Database.Database): RfbTwoTouchHeld {
  const emails = new Set<string>();
  const agentIds = new Set<string>();
  const s = shape(db);
  if (s.ledger) {
    const rows = db
      .prepare(
        `SELECT LOWER(TRIM(recipient_email)) AS email, agent_id FROM rfb_marketing_send_ledger WHERE ${ledgerWhere(true)}`,
      )
      .all() as Array<{ email: string | null; agent_id: string | null }>;
    for (const r of rows) {
      if (r.email) emails.add(r.email);
      if (r.agent_id) agentIds.add(r.agent_id);
    }
  }
  if (s.osl) {
    const rows = db
      .prepare(
        `SELECT LOWER(TRIM(recipient_email)) AS email FROM outreach_sent_log
          WHERE ${oslWhere(s)}
          GROUP BY LOWER(TRIM(recipient_email)) HAVING COUNT(*) >= 2`,
      )
      .all() as Array<{ email: string | null }>;
    for (const r of rows) if (r.email) emails.add(r.email);
  }
  return {
    emails,
    agentIds,
    has(email: string, agentId: string): boolean {
      return emails.has(String(email ?? "").trim().toLowerCase()) || agentIds.has(String(agentId ?? ""));
    },
  };
}
