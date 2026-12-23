/**
 * Order texts — dev-request 2026-10-30-rfb-eierportal-testrunde-1, T11
 * (punkt 5, «grensen stopper misbruk per kunde»).
 *
 * From T11 every order text (limits now; confirmation, cancellation and «I
 * dag» for `orders.*` as later slices move them here) lives in this ONE
 * module. Pure functions, no I/O and no env reads: the numbers come from the
 * configuration the caller passes in (cart-service ORDER_CAP_* readers), so a
 * text can never promise a limit the code does not enforce.
 *
 * Used only with ORDER_CAP_V2_ENABLED on. Off, the owner page and the buyer
 * notice keep their B4 texts byte for byte (page.ts ordersExplainHtml,
 * order-cap-notice.ts orderCapBuyerNotice).
 *
 * Word list (pakke A): «per dag» = from midnight to midnight, Norwegian time
 * (never «døgn»); «bestilling» in sentences.
 */

/** The limits in force (ORDER_CAP_V2_ENABLED). */
export interface OrderLimitsConfig {
  /** ORDER_CAP_OPEN_PENDING_PER_BUYER: unanswered orders one buyer may have open with one producer. */
  openPerBuyer: number;
  /** ORDER_CAP_NEW_PER_BUYER_PER_DAY: new orders one buyer may send one producer per Oslo day. */
  perBuyerPerDay: number;
  /** ORDER_CAP_PRODUCER_CEILING_PER_DAY: the platform ceiling per producer per Oslo day (all buyers). */
  producerCeilingPerDay: number;
}

/** The reason_detail of a v2 cap hit (order_cap_events.reason_detail, cap_reason on the handoff). */
export type OrderCapDetail = "platform_ceiling" | "owner_daily_cap" | "buyer_open_cap" | "buyer_daily_cap";

// ─── T17: the owner's own daily cap (orders.daily_cap) ───────────────────────

/**
 * T17 (punkt 5; ORDER_OWNER_DAILY_CAP_ENABLED + ORDER_CAP_V2_ENABLED): every
 * NEW text of the slice, in one place. DRAFT, awaiting Daniel's approval;
 * nothing here is shown while the flag is off. The buyer gets the approved
 * «dagen full» text (buyerOrderCapNotice, 'platform_ceiling'), which says
 * nothing about whose limit it was, so no new buyer text is needed.
 */
export const OWNER_DAILY_CAP_DRAFT_TEXTS = {
  /** «Mine valg»: the row's description. */
  description: {
    no: "Når du har fått så mange bestillinger på én dag, får de neste kundene kontaktinformasjonen din i stedet. Avslåtte og kansellerte bestillinger teller ikke.",
    en: "When you have received this many orders in one day, the next customers get your contact details instead. Declined and cancelled orders do not count.",
  },
  /** The value when the owner has set none. */
  noLimit: { no: "Ingen egen grense", en: "No limit of your own" },
  /** «Mine valg»: the line by the field (the numbers are the entry's suggestions). */
  fieldHelp: "Forslag: 5, 10, 20 eller 30. La feltet stå tomt hvis du ikke vil ha en egen grense.",
  /** «Slik fungerer bestillinger»: the owner has set no cap. */
  explainUnset: "Du kan også sette en egen grense under «Maks nye bestillinger per dag».",
  /** «Slik fungerer bestillinger»: the owner's cap. */
  explainSet: (n: number): string => `Du har satt din egen grense til ${n} ${n === 1 ? "ny bestilling" : "nye bestillinger"} per dag.`,
  /** The daily e-mail (B4), when only the owner's own cap was reached. */
  digestLead: (day: string, n: number): string =>
    `I går (${day}) nådde du din egen grense for bestillinger per dag. ` +
    (n === 1
      ? "1 kunde fikk kontaktinformasjonen din i stedet, og kan ta kontakt med deg direkte."
      : `${n} kunder fikk kontaktinformasjonen din i stedet, og kan ta kontakt med deg direkte.`),
  /** The daily e-mail, added below the platform-ceiling text when both limits were reached the same day. */
  digestAlso: (n: number): string =>
    `Du nådde også din egen grense for bestillinger per dag i går. Da fikk ${n === 1 ? "1 kunde" : `${n} kunder`} kontaktinformasjonen din i stedet.`,
  /** The daily e-mail: where the cap is changed (before the link / the link text). */
  digestChange: "Du kan endre grensen i Mine valg (krever innlogging)",
} as const;

// ─── Owner: «Slik fungerer bestillinger» ─────────────────────────────────────

export const OWNER_ORDER_LIMITS_HEADING = "Hvor mange bestillinger kan du få?";

/** The limit sentences, in order, with the configured numbers. */
export function ownerOrderLimitLines(cfg: OrderLimitsConfig): string[] {
  return [
    "Mange ulike kunder kan bestille fra deg samme dag.",
    `Én kunde kan ha høyst ${cfg.openPerBuyer} ubesvarte bestillinger hos deg om gangen, og sende deg høyst ${cfg.perBuyerPerDay} nye bestillinger per dag.`,
    `Får du flere enn ${cfg.producerCeilingPerDay} bestillinger på én dag, tar vi ikke imot flere til deg resten av dagen. Kundene får da kontaktinformasjonen din i stedet.`,
    "En dag regnes fra midnatt til midnatt.",
  ];
}

/**
 * The auto-cancel sentence. «, og kunden får beskjed» only when the buyer is
 * actually told (ORDER_BUYER_RECEIPTS_ENABLED) — never a promise the
 * platform does not keep.
 */
export function ownerAutocancelLine(hours: number, buyerReceiptsOn: boolean): string {
  return `Er bestillingen fortsatt ubesvart etter ${hours} timer, blir den kansellert${buyerReceiptsOn ? ", og kunden får beskjed" : ""}.`;
}

// ─── Buyer: why this order became a contact request (pakke C) ────────────────

/**
 * The buyer's text for a v2 cap hit (ORDER_CAP_NOTICE_ENABLED only; the
 * caller decides). `n` is the limit in force; the web cart passes the token
 * «{cap}» and fills it in from the response.
 */
export function buyerOrderCapNotice(detail: OrderCapDetail, n: number | string, lang: "no" | "en" = "no"): string {
  if (lang === "en") {
    switch (detail) {
      case "platform_ceiling":
      case "owner_daily_cap":
        return "The producer is not taking more orders through Rett fra Bonden today, so your order was not sent. Contact the producer directly with the details and the message below, or try again tomorrow.";
      case "buyer_open_cap":
        return `You already have ${n} unanswered orders with this producer, so this one was not sent. Wait until the producer has answered, or contact them directly with the details and the message below.`;
      default:
        return `You have sent this producer ${n} orders today, the limit per day, so this one was not sent. Contact the producer directly with the details and the message below.`;
    }
  }
  switch (detail) {
    case "platform_ceiling":
    case "owner_daily_cap":
      return "Produsenten tar ikke imot flere bestillinger gjennom Rett fra Bonden i dag, så bestillingen ble ikke sendt. Ta kontakt med produsenten direkte med kontaktinformasjonen og meldingen under, eller prøv igjen i morgen.";
    case "buyer_open_cap":
      return `Du har allerede ${n} ubesvarte bestillinger hos denne produsenten, så denne ble ikke sendt. Vent til produsenten har svart, eller ta kontakt direkte med kontaktinformasjonen og meldingen under.`;
    default:
      return `Du har sendt ${n} bestillinger til denne produsenten i dag, så denne ble ikke sendt. Ta kontakt med produsenten direkte med kontaktinformasjonen og meldingen under.`;
  }
}

// ─── T12: cancellation and the «Mine ordrer» overview (punkt 6) ──────────────
//
// Owner texts, shown only for a producer on OWNER_FEATURES_ALLOWED_SUBJECTS
// (off the list the three order pages are byte-identical to before).

/** The disclosure that holds the cancellation reasons of a confirmed order. */
export const OWNER_CANCEL_SUMMARY = "Kanseller bestillingen …";

/** The labels of the order buttons (pakke A word list: Avslå before, Kanseller after, «Kunden har avbestilt» both). */
export const OWNER_ORDER_ACTION_LABELS = {
  confirm: "Bekreft",
  decline: "Avslå",
  decline_sold_out: "Avslå – utsolgt",
  complete: "Hentet",
  cancel_sold_out: "Varen er utsolgt",
  cancel_cannot_deliver: "Jeg kan ikke levere likevel",
  buyer_cancelled: "Kunden har avbestilt",
  no_show: "Kunden kom ikke",
} as const;

/** The line under «Kanseller bestillingen …»: whether the buyer is told by the platform. */
export function ownerCancelChooseLine(buyerReceiptsOn: boolean): string {
  return buyerReceiptsOn ? "Velg hvorfor. Kunden får beskjed med en gang." : "Velg hvorfor. Gi kunden beskjed selv.";
}

/** The banner after a cancellation. */
export function ownerCancelledBanner(buyerReceiptsOn: boolean): string {
  return buyerReceiptsOn
    ? "Bestillingen er kansellert. Kunden har fått beskjed."
    : "Bestillingen er kansellert. Husk å gi kunden beskjed.";
}

/** «Kunden kom ikke» before the earliest time (order-lifecycle noShowEarliestMs). */
export function ownerNoShowFromLine(when: string): string {
  return `Kan registreres fra ${when}.`;
}

export const OWNER_ORDER_OVERVIEW_HEADING = "Bestillinger gjennom Rett fra Bonden";
export const OWNER_ORDER_OVERVIEW_EMPTY =
  "Ingen bestillinger ennå. Når kunder bestiller gjennom Rett fra Bonden, ser du dem her.";

// ─── Dev-request 2026-11-29 småfeil fra testen av eiersidene, punkt 2–4 ───────
// Wording approved by the board (styret T9, 2026-12-06), verbatim.

/** Punkt 2: the lead above one line per unmet order requirement (ORDER_REQUIREMENT_TEXTS). */
export const OWNER_ORDERS_NOT_READY_LEAD = "Du kan ikke ta imot bestillinger ennå. Dette mangler:";
/** Punkt 2: the line shown only when missing products is one of the reasons. */
export const OWNER_ORDERS_NO_ITEMS = "Du har ingen varer som kan bestilles ennå.";
/** Punkt 2: its button to the items. */
export const OWNER_ORDERS_GO_TO_ITEMS = "Gå til varene";
/** Punkt 4: «Mine ordrer» when the owner has orders switched off. */
export const OWNER_ORDERS_OFF_LINE = "Du tar ikke imot bestillinger gjennom Rett fra Bonden nå.";
/** Punkt 4: where orders are switched on; `menuName` is the menu's own constant (owner-ui/shell). */
export function ownerOrdersOffHowTo(menuName: string): { before: string; menu: string; after: string } {
  return { before: "Du slår det på under «", menu: menuName, after: "»." };
}

function bestillinger(n: number): string {
  return `${n} ${n === 1 ? "bestilling" : "bestillinger"}`;
}

/** «I november: 4 bestillinger, 3 hentet» (month name in lower case, Oslo month). */
export function ownerOverviewMonthLine(monthName: string, received: number, pickedUp: number): string {
  return `I ${monthName}: ${bestillinger(received)}, ${pickedUp} hentet`;
}

/** «Siden start: 12 bestillinger, 9 hentet» */
export function ownerOverviewTotalLine(received: number, pickedUp: number): string {
  return `Siden start: ${bestillinger(received)}, ${pickedUp} hentet`;
}

// ─── T12: the buyer's cancellation receipt (pakke C, draft) ──────────────────

/**
 * The reason sentence of the buyer's cancellation receipt for a producer
 * cancellation with orders.cancel_detail. Pakke C: used only with
 * ORDER_CANCEL_DETAIL_RECEIPT_ENABLED=1 (order-receipt-service.ts); off, or
 * without a detail, the receipt keeps today's sentence byte for byte.
 * null = no new sentence for this detail (today's sentence applies).
 */
export function buyerCancelDetailSentence(detail: string | null | undefined, producerName: string): string | null {
  if (detail === "sold_out") return `${producerName} har kansellert bestillingen fordi varen er utsolgt.`;
  return null;
}
