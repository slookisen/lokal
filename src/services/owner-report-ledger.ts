// ─── owner_report_sends: one row per producer and month ─────────────────────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut (P3-3).
// The quarterly owner report's ledger (month = the quarter's last): a send is reserved here (agent, month)
// before it is made, so a month is never sent twice to the same producer.
// Holds no address: agent, month, status and the transport's message id.
//
// Dependency-free (database/init.ts creates the table at start-up, and the
// job module imports modules that import database/init.ts).

import type Database from "better-sqlite3";

type Db = Database.Database;

export function ensureOwnerReportSendsSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS owner_report_sends (
      agent_id    TEXT NOT NULL,
      month       TEXT NOT NULL,
      status      TEXT NOT NULL,
      message_id  TEXT,
      reserved_at TEXT NOT NULL,
      sent_at     TEXT,
      error       TEXT,
      PRIMARY KEY (agent_id, month)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_owner_report_sends_month ON owner_report_sends(month, status)`);
}

/** Reserves (agent, month). false = a row already exists (sent, failed or in flight). */
export function reserveOwnerReportSend(db: Db, agentId: string, month: string, now: Date): boolean {
  const run = db.transaction((): boolean => {
    const info = db.prepare(
      `INSERT OR IGNORE INTO owner_report_sends (agent_id, month, status, reserved_at) VALUES (?, ?, 'reserved', ?)`,
    ).run(agentId, month, now.toISOString());
    return info.changes === 1;
  });
  return run.immediate();
}
