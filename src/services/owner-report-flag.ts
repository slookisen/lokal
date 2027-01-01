// ─── Flag for the quarterly owner report send-out ─────────────────────────────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut.
// One flag, off by default. Off: nothing is sent (no tick is registered, the
// admin run refuses `apply`), the admin preview leaves the two additions and
// the promise line (T9) out, and every page text is unchanged. On ("1" /
// "true"): the job sends once a quarter (services/owner-monthly-report-job.ts),
// and the e-mail carries them.
//
// A module with no imports at load: the owner-feature registry reads the flag
// for the «today» text, and the registry must not import the report module
// (which imports the registry). The one database read below requires lazily.

export const OWNER_MONTHLY_REPORT_SEND_FLAG = "OWNER_MONTHLY_REPORT_SEND_ENABLED";

/** Where the report's numbers come from: in the e-mail, and under the same numbers on the owner's pages. */
export const OWNER_REPORT_SOURCES_TEXT = "Tallene kommer fra Google og fra assistenter vi har bekreftet. Andre roboter er ikke med.";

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
  no: "Vi sender rapporten på e-post én gang i kvartalet. Den viser hvor ofte profilen er vist i Google-søk og i Googles AI-svar, og hvor ofte ChatGPT eller Claude har åpnet den for noen som spurte. Er det for lite å vise, sender vi ingen e-post. Du melder deg av nederst i e-posten. Å velge hvor ofte er ikke bygget ennå.",
  en: "We send the report by e-mail once a quarter. It shows how often the profile was shown in Google Search and in AI answers from Google, and how often ChatGPT or Claude opened it for someone who asked. If there is too little to show, we send no e-mail. You unsubscribe at the bottom of the e-mail. Choosing how often is not built yet.",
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
 * the report is being sent (OWNER_MONTHLY_REPORT_SEND_ENABLED on). Flag off:
 * the answer as before. The numbers are named as the e-mail names them.
 */
export const REPORT_ANSWER_ON = {
  no: "Ja, hvis du har tatt over profilen og ikke har meldt deg av. Én gang i kvartalet får du en e-post om hvor ofte profilen er vist i Google-søk og i Googles AI-svar, og hvor ofte ChatGPT eller Claude har åpnet den for noen som spurte. Er det for lite å vise, får du ingen e-post. Du melder deg av nederst i e-posten.",
  en: "Yes, if you have taken over the profile and have not unsubscribed. Once a quarter you get an e-mail about how often your profile was shown in Google Search and in AI answers from Google, and how often ChatGPT or Claude opened it for someone who asked. If there is too little to show, you get no e-mail. You unsubscribe at the bottom of the e-mail.",
} as const;

/** The answer with the reservation for Microsoft addresses while the hold is on. */
export function reportAnswerOn(lang: "no" | "en", holdOn: boolean = reportMicrosoftHoldOn()): string {
  return holdOn ? `${REPORT_ANSWER_ON[lang]} ${REPORT_MICROSOFT_NOTE[lang]}` : REPORT_ANSWER_ON[lang];
}
