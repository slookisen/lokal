// ─── Flag for the monthly owner report send-out ─────────────────────────────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut.
// One flag, off by default. Off: nothing is sent (no tick is registered, the
// admin run refuses `apply`), the admin preview renders the S5-3 template as
// before, and every page text is unchanged. On ("1" / "true"): the monthly
// job sends (services/owner-monthly-report-job.ts), and the e-mail carries
// the two additions and the promise line (T9).
//
// A module with no imports at load: the owner-feature registry reads the flag
// for the «today» text, and the registry must not import the report module
// (which imports the registry). The one database read below requires lazily.

export const OWNER_MONTHLY_REPORT_SEND_FLAG = "OWNER_MONTHLY_REPORT_SEND_ENABLED";

/** Read fresh on every call. */
export function isOwnerMonthlyReportSendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[OWNER_MONTHLY_REPORT_SEND_FLAG];
  return v === "1" || v === "true";
}

/**
 * Is the hold for Microsoft recipients on (rfb_marketing_lane_state.microsoft_hold)?
 * The send job keeps the report back from Hotmail, Outlook and Microsoft 365
 * addresses while it is, so the texts below say so. Unknown = on, as in the job.
 * Required lazily: this module stays free of imports at load.
 */
export function reportMicrosoftHoldOn(): boolean {
  try {
    const { getDb } = require("../database/init") as typeof import("../database/init");
    const { getRfbMarketingLaneState } = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
    return getRfbMarketingLaneState(getDb()).microsoft_hold;
  } catch {
    return true;
  }
}

/** Added to the texts below while the hold is on. */
export const REPORT_MICROSOFT_NOTE = {
  no: "E-postadresser hos Microsoft (Hotmail, Outlook og Microsoft 365) får den ikke ennå.",
  en: "E-mail addresses at Microsoft (Hotmail, Outlook and Microsoft 365) do not get it yet.",
} as const;

/**
 * «I dag» on the report's row in «Mine valg» while the report is being sent.
 * The row stands in the box «Planlagt» because choosing how often is not
 * built; the text says which part exists and which does not.
 */
export const REPORT_TODAY_ON = {
  no: "Vi sender rapporten på e-post én gang i måneden, i måneder med besøk eller AI-treff. Du melder deg av nederst i e-posten. Å velge hvor ofte er ikke bygget ennå.",
  en: "We send the report by e-mail once a month, in months with visits or AI results. You unsubscribe at the bottom of the e-mail. Choosing how often is not built yet.",
} as const;

/** The same row for an owner who has unsubscribed (routes through owner-features/page.ts). */
export const REPORT_TODAY_UNSUBSCRIBED = {
  no: "Du har meldt deg av rapporten og får den ikke. Vil du ha den igjen, skriv til kontakt@rettfrabonden.com.",
  en: "You have unsubscribed from the report and do not get it. If you want it again, write to kontakt@rettfrabonden.com.",
} as const;

export function reportTodayOn(holdOn: boolean = reportMicrosoftHoldOn()): { no: string; en: string } {
  return holdOn
    ? { no: `${REPORT_TODAY_ON.no} ${REPORT_MICROSOFT_NOTE.no}`, en: `${REPORT_TODAY_ON.en} ${REPORT_MICROSOFT_NOTE.en}` }
    : { no: REPORT_TODAY_ON.no, en: REPORT_TODAY_ON.en };
}

/**
 * Produsentløftet P3-5: the answer to «Får jeg en rapport på e-post?» while
 * the monthly report is being sent (OWNER_MONTHLY_REPORT_SEND_ENABLED on).
 * Flag off: the answer as before. The second number is named as the e-mail
 * names it («Med i treffene til AI-assistenter»).
 */
export const REPORT_ANSWER_ON = {
  no: "Ja, hvis du har tatt over profilen og ikke har meldt deg av. Én gang i måneden får du en e-post med besøk på profilen, hvor ofte den var med i treffene til AI-assistenter, og trykk på telefon, e-post eller nettside. Måneder uten besøk og uten AI-treff får du ingen e-post. Du melder deg av med ett klikk nederst i e-posten.",
  en: "Yes, if you have taken over the profile and have not unsubscribed. Once a month you get an e-mail with visits to your profile, how often it was among the results AI assistants got, and taps on phone, e-mail or website. In months with no visits and no AI results you get no e-mail. You unsubscribe with one click at the bottom of the e-mail.",
} as const;

/** The answer with the reservation for Microsoft addresses while the hold is on. */
export function reportAnswerOn(lang: "no" | "en", holdOn: boolean = reportMicrosoftHoldOn()): string {
  return holdOn ? `${REPORT_ANSWER_ON[lang]} ${REPORT_MICROSOFT_NOTE[lang]}` : REPORT_ANSWER_ON[lang];
}
