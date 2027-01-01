// ─── The report's numbers on the owner's own pages ──────────────────────────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut, F2.5.
//
// The quarterly report links to «Mine valg». An owner who follows the link
// must find the numbers from the e-mail there, so this reads the same sources
// and returns the same lines (owner-monthly-report.ts), for the newest quarter
// whose Google numbers are final. Right after a quarter's end that is still
// the quarter before.
//
// Shown only while the report is being sent (OWNER_MONTHLY_REPORT_SEND_ENABLED):
// with the flag off the pages are as before. Read only, no network. Called on
// page requests, so only this producer's own addresses are looked up.

import type Database from "better-sqlite3";
import { defaultReportMonth, ownerReportGoogleFinal, ownerReportLines, parseReportMonth, previousMonth, readOwnerReportNumbers, readOwnerReportSources, type ReportPeriod } from "./owner-monthly-report";
import { isOwnerMonthlyReportSendEnabled } from "./owner-report-flag";
import { storedProfileGooglePeriod } from "./profile-google-numbers";

type Db = Database.Database;

export interface OwnerReportFigures {
  /** «januar–mars 2027» */
  periodLabel: string;
  /** The e-mail's own lines, in its order; [] = too little to show, and no e-mail is sent. */
  lines: string[];
}

/** The latest finished quarter, or the one before, whichever first has final Google numbers; null = neither. */
function shownPeriod(db: Db, nowMs: number): ReportPeriod | null {
  const latest = defaultReportMonth(nowMs);
  const before = previousMonth(previousMonth(previousMonth(latest)));
  const month = [latest, before].find((m) => ownerReportGoogleFinal(storedProfileGooglePeriod(db, m)));
  return month ? parseReportMonth(month, nowMs) : null;
}

/** null = nothing to show: the flag is off, no quarter is ready, or the read failed (logged; the page is shown without it). */
export function ownerReportFigures(
  db: Db,
  producer: { id: string; name: string },
  opts: { nowMs?: number; agentIdOf?: (slug: string) => string | null } = {},
): OwnerReportFigures | null {
  if (!isOwnerMonthlyReportSendEnabled()) return null;
  try {
    const nowMs = opts.nowMs ?? Date.now();
    const period = shownPeriod(db, nowMs);
    if (!period) return null;
    const sources = readOwnerReportSources(db, period, opts.agentIdOf, producer);
    return { periodLabel: period.label, lines: ownerReportLines(readOwnerReportNumbers(db, producer, period, sources)).map((l) => l.text) };
  } catch (err) {
    console.error("[owner-report] the numbers on the owner page could not be read:", err instanceof Error ? err.message : "error");
    return null;
  }
}
