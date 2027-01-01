// ─── «Slik ble profilen funnet»: the report's numbers on an owner page ──────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut, F2.5.
// One wording for «Mine valg» and «Statistikk». The lines are the e-mail's own
// (services/owner-report-figures.ts); the other numbers on the two pages are
// counted in another way, and the text says so.

import type { OwnerReportFigures } from "../services/owner-report-figures";
import { OWNER_REPORT_SOURCES_TEXT } from "../services/owner-report-flag";

export const OWNER_REPORT_FIGURES_TEXTS = {
  heading: "Slik ble profilen funnet {period}",
  /**
   * The e-mail's own sentence (OWNER_REPORT_SOURCES_TEXT) stands before this one. It does not say
   * that this owner got an e-mail for the period: before the first report, after an unsubscribe and
   * while an address is held back there is none.
   */
  same: "Rapporten på e-post henter tallene fra samme sted. Andre tall i statistikken gjelder andre perioder og er telt på en annen måte.",
  /** Too small, or unknown (another profile has the address). */
  none: "Vi har for få tall å vise for denne perioden.",
} as const;

/** The block's inner HTML with an <h{level}>; "" when there is nothing to show. */
export function ownerReportFiguresHtml(
  f: OwnerReportFigures | null | undefined,
  o: { level: 2 | 3; noteClass: string; esc: (v: unknown) => string },
): string {
  if (!f) return "";
  const T = OWNER_REPORT_FIGURES_TEXTS;
  const heading = `<h${o.level}>${o.esc(T.heading.replace("{period}", () => f.periodLabel))}</h${o.level}>`;
  const body = f.lines.length
    ? `<ul>${f.lines.map((l) => `<li>${o.esc(l)}</li>`).join("")}</ul><p class="${o.noteClass}">${o.esc(`${OWNER_REPORT_SOURCES_TEXT} ${T.same}`)}</p>`
    : `<p class="${o.noteClass}">${o.esc(T.none)}</p>`;
  return heading + body;
}
