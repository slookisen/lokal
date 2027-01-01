// ─── Confirmed assistant opens per profile, for the owner report ────────────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut, F2.3.
// Reads the daily sums confirmed-assistant-opens.ts writes. A module of its own
// so the report does not load the request-side counting (analytics-service.ts
// keeps a timer running). Read only.

import type Database from "better-sqlite3";
import type { ConfirmedAssistant } from "./confirmed-assistant-opens";

type Db = Database.Database;

export interface AssistantOpensCoverage {
  /** The first UTC day any of the assistants was checked against a list, ever. null = never. */
  countingSince: string | null;
  /** Was any open checked against a list in the period? Without one the number is unknown, not 0. */
  counted: boolean;
  /** Days in the period where one of the assistants came and its list was missing every time: an open may be missing from the count. */
  unknownDays: number;
}

/** What the daily checks say about the rfb count for some assistants from `from` to `to` (UTC days, both included). Read only. */
export function assistantOpensCoverage(db: Db, period: { from: string; to: string }, assistants: readonly ConfirmedAssistant[]): AssistantOpensCoverage {
  const marks = assistants.map(() => "?").join(", ");
  const checked = `SELECT MIN(day) AS d FROM assistant_open_checks_daily WHERE vertical_id = 'rfb' AND outcome <> 'no_list' AND assistant IN (${marks})`;
  const first = (sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { d: string | null }).d;
  const unknown = db.prepare(
    `SELECT COUNT(DISTINCT day) AS n FROM (
       SELECT day FROM assistant_open_checks_daily
        WHERE vertical_id = 'rfb' AND assistant IN (${marks}) AND day >= ? AND day <= ?
        GROUP BY day, assistant HAVING SUM(outcome <> 'no_list') = 0)`,
  ).get(...assistants, period.from, period.to) as { n: number };
  return {
    countingSince: first(checked, ...assistants),
    counted: first(`${checked} AND day >= ? AND day <= ?`, ...assistants, period.from, period.to) !== null,
    unknownDays: unknown.n,
  };
}

/** Confirmed opens of one rfb profile by some assistants from `from` to `to` (UTC days, both included). Read only. */
export function confirmedOpensOf(db: Db, profileId: string, period: { from: string; to: string }, assistants: readonly ConfirmedAssistant[]): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(count), 0) AS n FROM confirmed_assistant_opens_daily
      WHERE vertical_id = 'rfb' AND profile_id = ? AND assistant IN (${assistants.map(() => "?").join(", ")}) AND day >= ? AND day <= ?`,
  ).get(profileId, ...assistants, period.from, period.to) as { n: number };
  return row.n;
}
