// ─── Flag for the monthly owner report send-out ─────────────────────────────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut.
// One flag, off by default. Off: nothing is sent (no tick is registered, the
// admin run refuses `apply`), the admin preview renders the S5-3 template as
// before, and every page text is unchanged. On ("1" / "true"): the monthly
// job sends (services/owner-monthly-report-job.ts), and the e-mail carries
// the two additions and the promise line (T9).
//
// Its own dependency-free module: the owner-feature registry reads the flag
// for the «today» text, and the registry must not import the report module
// (which imports the registry).

export const OWNER_MONTHLY_REPORT_SEND_FLAG = "OWNER_MONTHLY_REPORT_SEND_ENABLED";

/** Read fresh on every call. */
export function isOwnerMonthlyReportSendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[OWNER_MONTHLY_REPORT_SEND_FLAG];
  return v === "1" || v === "true";
}

/**
 * Produsentløftet P3-5: the answer to «Får jeg en rapport på e-post?» while
 * the monthly report is being sent (OWNER_MONTHLY_REPORT_SEND_ENABLED on).
 * Flag off: the answer as before.
 */
export const REPORT_ANSWER_ON = {
  no: "Ja, hvis du har tatt over profilen. Én gang i måneden får du en e-post med besøk på profilen, hvor ofte AI-assistenter hentet den, og trykk på telefon, e-post eller nettside. Måneder uten besøk og uten AI-treff får du ingen e-post. Du melder deg av med ett klikk nederst i e-posten.",
  en: "Yes, if you have taken over the profile. Once a month you get an e-mail with visits to your profile, how often AI assistants fetched it, and taps on phone, e-mail or website. In months with no visits and no AI fetches you get no e-mail. You unsubscribe with one click at the bottom of the e-mail.",
} as const;
