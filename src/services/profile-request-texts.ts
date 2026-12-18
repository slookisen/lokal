/**
 * «Produsentløftet» P4 (A2A dev-request 2026-12-15-produsentloftet-p4-sjekk-
 * og-lavere-terskel-inn): the texts of «Vi lager profilen for deg» (T11) and
 * «Tips oss om en produsent» (T12), and the links to them. Pure text: no
 * imports, so the page files can read it without a cycle.
 *
 * The Norwegian texts for Rett fra Bonden are the draft's, word for word
 * (A2A marketing-drafts/2026-12-15-produsentloftet-tekstutkast.md, T11 and
 * T12). NONE of the texts here is approved by Daniel yet: the Opplevagent
 * versions («bedriften», «tilbyder»), the English tip form, the receipts and
 * the reply e-mail are written during the build and listed in the PR.
 */
export type RequestPlatform = "rfb" | "opplevagent";
export type RequestKind = "lag_profil" | "tips";
export type RequestLang = "no" | "en";

export const PROFILE_REQUEST_PATHS: Record<RequestPlatform, Record<RequestKind, string>> = {
  rfb: { lag_profil: "/lag-profilen", tips: "/tips-oss" },
  opplevagent: { lag_profil: "/for-tilbydere/lag-profilen", tips: "/for-tilbydere/tips" },
};

export interface RequestFormText {
  title: string;
  lede: string;
  labels: { name: string; place: string; link_or_phone?: string; email?: string };
  submit: string;
  /** Shown after a submission (also for one that was already in the queue). */
  thanksTitle: string;
  thanksBody: string;
  /** The queue takes no more rows right now. */
  full: string;
  /** The Turnstile check failed. */
  captcha: string;
  /** More submissions from one address within the hour than the form takes. */
  limit: string;
  back: { href: string; label: string };
}

const T11_RFB: RequestFormText = {
  title: "Har du ikke tid? Vi lager profilen for deg.",
  lede: "Send oss navnet på gården og én lenke (nettside eller Facebook) eller et telefonnummer. Vi lager profilen og sender deg lenken når den ligger ute. Da kan du se over den og ta den over. Det er gratis.",
  labels: {
    name: "Navn på gården eller bedriften",
    place: "Sted",
    link_or_phone: "Lenke eller telefon",
    email: "E-postadressen din (vi bruker den bare til å svare deg)",
  },
  submit: "Send",
  thanksTitle: "Takk!",
  thanksBody: "Vi har fått forespørselen. Vi svarer deg på e-post når profilen er klar.",
  full: "Vi har mange forespørsler akkurat nå. Prøv igjen om noen dager, eller registrer deg selv.",
  captcha: "Vi klarte ikke å bekrefte at du er et menneske. Prøv igjen.",
  limit: "Du har sendt mange skjemaer på kort tid. Prøv igjen om en time.",
  back: { href: "/selger", label: "Tilbake" },
};

const T12_RFB: Record<RequestLang, RequestFormText> = {
  no: {
    title: "Savner du en produsent?",
    lede: "Skriv navnet og stedet, så sjekker vi om de kan stå her.",
    labels: { name: "Navn", place: "Sted" },
    submit: "Send tips",
    thanksTitle: "Takk for tipset!",
    thanksBody: "Vi sjekker om produsenten kan stå her.",
    full: "Vi har mange tips akkurat nå. Prøv igjen om noen dager.",
    captcha: "Vi klarte ikke å bekrefte at du er et menneske. Prøv igjen.",
    limit: "Du har sendt mange skjemaer på kort tid. Prøv igjen om en time.",
    back: { href: "/sok", label: "Tilbake til søket" },
  },
  en: {
    title: "Are we missing a producer?",
    lede: "Write the name and the place, and we will check whether they can be listed here.",
    labels: { name: "Name", place: "Place" },
    submit: "Send tip",
    thanksTitle: "Thank you for the tip!",
    thanksBody: "We will check whether the producer can be listed here.",
    full: "We have many tips right now. Please try again in a few days.",
    captcha: "We could not confirm that you are a person. Please try again.",
    limit: "You have sent many forms in a short time. Please try again in an hour.",
    back: { href: "/en/sok", label: "Back to the search" },
  },
};

const T11_OA: RequestFormText = {
  ...T11_RFB,
  lede: "Send oss navnet på bedriften og én lenke (nettside eller Facebook) eller et telefonnummer. Vi lager profilen og sender deg lenken når den ligger ute. Da kan du se over den og ta den over. Det er gratis.",
  labels: { ...T11_RFB.labels, name: "Navn på bedriften" },
  full: "Vi har mange forespørsler akkurat nå. Prøv igjen om noen dager.",
  back: { href: "/for-tilbydere", label: "Tilbake" },
};

const T12_OA: RequestFormText = {
  ...T12_RFB.no,
  title: "Savner du en tilbyder?",
  thanksBody: "Vi sjekker om tilbyderen kan stå her.",
  back: { href: "/for-tilbydere", label: "Tilbake" },
};

/** The form's text. Rett fra Bonden's tip form exists in English; everything else is Norwegian only, like the pages it hangs on. */
export function requestFormText(platform: RequestPlatform, kind: RequestKind, lang: RequestLang = "no"): RequestFormText {
  if (platform === "opplevagent") return kind === "lag_profil" ? T11_OA : T12_OA;
  return kind === "lag_profil" ? T11_RFB : T12_RFB[lang];
}

/** The link to the tip form (search without hits, and the footer). */
export function tipsLinkLabel(platform: RequestPlatform, lang: RequestLang = "no"): string {
  if (platform === "opplevagent") return "Tips oss om en tilbyder";
  return lang === "en" ? "Tip us about a producer" : "Tips oss om en produsent";
}

/** The question in front of the tip link under a search without hits. */
export function tipsLinkLead(platform: RequestPlatform, lang: RequestLang = "no"): string {
  return requestFormText(platform, "tips", lang).title;
}

/** The link to «Vi lager profilen for deg» (the button of T10 without a hit, and on «For tilbydere»). */
export const LAG_PROFIL_LINK_LABEL = "La oss lage profilen for deg";

/** «For tilbydere» (Opplevagent): the link to the registration form, shown while both switches are on. */
export const OA_REGISTER_LINK_LABEL = "Registrer bedriften";

// ─── The reply to a request («Når profilen er laget, får innsenderen en e-post») ──

export interface RequestReplyMail { subject: string; text: string }

/**
 * The one e-mail a request can lead to, sent when the row is closed with the
 * profile ready. `profileUrl` is the public profile, `takeOverUrl` where the
 * owner takes it over.
 */
export function requestReplyMail(platform: RequestPlatform, o: { name: string; profileUrl: string; takeOverUrl: string }): RequestReplyMail {
  const brand = platform === "rfb" ? "Rett fra Bonden" : "Opplevagent";
  return {
    subject: `Profilen til ${o.name} er klar`,
    text: [
      "Hei,",
      "",
      `Du ba oss lage en profil for ${o.name} på ${brand}. Den er klar:`,
      o.profileUrl,
      "",
      "Se over opplysningene. Vil du endre noe eller ta over profilen, gjør du det her:",
      o.takeOverUrl,
      "",
      "Det er gratis.",
      "",
      "Vennlig hilsen",
      brand,
    ].join("\n"),
  };
}
