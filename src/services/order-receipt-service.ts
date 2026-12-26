// ─── order-receipt-service.ts ─────────────────────────────────────────
// A2A dev-request 2026-10-09-rfb-forhandsbetaling-stripe-connect,
// prerequisite 1 («Kvittering til kjøper på varig medium», angrerettloven
// § 18): the buyer gets an e-mail when the producer confirms (the contract
// is concluded), declines or cancels an order — with the seller's name,
// contact details and address, the items, the payment state, the rules that
// apply (consumer law for a trader, the Sale of Goods Act for a producer who
// declared they do not sell as a trader), the right-of-withdrawal exceptions
// and the standard withdrawal form in the mail itself (a link to a web page
// is not a durable medium).
//
// Behind ORDER_BUYER_RECEIPTS_ENABLED=1 (default off). Independent of
// PAYMENTS_ENABLED: the § 18 gap exists for pay-at-pickup orders too.
//
// Recipient: the buyer's own e-mail as typed at submit — the order's copy
// (consented) or else the cart's. This is the platform writing to its own
// customer about their own order; nothing is shared with anyone. Skipped
// when the address is not plausible or is suppressed (blocklist). The buyer
// address is NEVER logged: ids only here, and the e-mail service is told to
// redact the recipient (redactRecipientInLogs) and mask addresses in errors.
//
// Reads the payments table directly (no import of payment-service.ts, which
// itself calls this module from its maintenance job).

import { publicAgentProductName } from "./organic-public";
import { getDb } from "../database/init";
import { emailService, maskEmails, type EmailOptions } from "./email-service";
import { isBlocked } from "./blocklist-service";
import { producerContact, producerTraderStatus, TERMS_OF_PURCHASE_URL, type ProducerContact } from "./cart-service";
import { companyOperatorSentence } from "./company-legal";
import { PRICE_BY_AGREEMENT, PARTIAL_SUM_LABEL, summarizePricing } from "./order-pricing";
import { formatPickupTimeOslo, isOrderAutocompleteEnabled } from "./order-lifecycle";
import { buyerCancelDetailSentence } from "../owner-features/order-texts";

/**
 * Tekstpakke C punkt 8: the auto-cancel deadline the receipt names, read from
 * the same setting as the follow-ups job. Lazy (order-followups imports the
 * order action layer, which imports this module).
 */
function orderAutocancelHours(): number {
  const { orderAutocancelHours: hours } = require("./order-followups") as typeof import("./order-followups");
  return hours();
}

export function isBuyerReceiptsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ORDER_BUYER_RECEIPTS_ENABLED === "1";
}

/**
 * T12 (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 6; pakke C):
 * «1» lets the cancellation receipt use orders.cancel_detail for its reason
 * sentence. Default OFF until Daniel has approved text package C: off, the
 * receipt is byte-identical to before for every order.
 */
export function isCancelDetailReceiptEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ORDER_CANCEL_DETAIL_RECEIPT_ENABLED === "1";
}

type SendFn = (opts: EmailOptions) => Promise<{ success: boolean; messageId?: string; error?: string }>;
let _sendOverride: SendFn | null = null;
export function __setBuyerReceiptSendForTesting(fn: SendFn | null): void { _sendOverride = fn; }
let _testDb: any = null;
export function __setBuyerReceiptTestDb(db: any): void { _testDb = db; }

/**
 * "submitted" (F3) is the receipt at submit: the order is a request to the
 * producer, which is not binding until the producer confirms.
 */
export type ReceiptEvent = "submitted" | "confirmed" | "declined" | "cancelled";

const EMAIL_RE = /^[^\s@<>,;"'()\\\x00-\x1f\x7f]+@[^\s@<>,;"'()\\\x00-\x1f\x7f]+\.[A-Za-z0-9-]{2,}$/;
export function plausibleEmail(e: string | null | undefined): string | null {
  const v = (e || "").trim();
  return v && v.length <= 254 && EMAIL_RE.test(v) ? v : null;
}

function kr(ore: number): string {
  const v = ore / 100;
  return Number.isInteger(v) ? `${v} kr` : `${v.toFixed(2).replace(".", ",")} kr`;
}
function krNok(n: number | null): string {
  if (n == null) return "–";
  return Number.isInteger(n) ? `${n} kr` : `${n.toFixed(2).replace(".", ",")} kr`;
}

export interface RenderedReceipt {
  subject: string;
  text: string;
}

export interface ReceiptPayment {
  status: string;
  amount_ore: number;
  refunded_ore: number;
  /** Set once the card was ever reserved — decides «frigjort» vs «ikke belastet». */
  authorized_at: string | null;
}

export interface ReceiptData {
  orderRef: string;
  producerName: string;
  contact: ProducerContact;
  /** The producer's own declaration; null = none collected (treated as a trader, like /kjopsvilkar). */
  traderStatus: "trader" | "non_trader" | null;
  items: Array<{ name: string; qty: number; line_total: number | null }>;
  totalNok: number | null;
  cancelReason: string | null;
  payment: ReceiptPayment | null;
  /** Fase A1: the pickup time the producer set when confirming (ISO / SQLite UTC); null = none. */
  pickupTime?: string | null;
  /** Fase A1: ORDER_AUTOCOMPLETE_ENABLED — the confirmation then says the order closes by itself. */
  autoCloseOn?: boolean;
  /** T18a: orders.confirm_source 'auto' — the confirmation says the producer confirms right away. */
  autoConfirmed?: boolean;
  /** Fase B1: the buyer's order card (/ordre/:id?ref=…); null/absent = no link line. */
  cardUrl?: string | null;
  /** T12: orders.cancel_detail — passed only with ORDER_CANCEL_DETAIL_RECEIPT_ENABLED=1; absent = today's text. */
  cancelDetail?: string | null;
  /** Tekstpakke C punkt 10: orders.cancel_detail of a declined order ('sold_out' = «Avslå – utsolgt»). */
  declineDetail?: string | null;
  /** Tekstpakke C punkt 8: the auto-cancel deadline in hours; absent = orderAutocancelHours(). */
  autocancelHours?: number;
}

/**
 * The § 41 sentence of the confirmation receipt (forbrukerkjøpsloven § 41).
 * Fase B1 reuses it for a buyer cancellation after confirmation, so the
 * receipt and the agent / order-card answers say the same thing.
 */
export const CONSUMER_CANCEL_LOSS_SENTENCE =
  "Produsenten kan da kreve dekket dokumentert tap avbestillingen påfører produsenten (forbrukerkjøpsloven § 41).";

/**
 * Fase B1: what applies when the buyer cancels an order the producer has
 * confirmed. A trader (or no declaration, treated as a trader like
 * /kjopsvilkar): forbrukerkjøpsloven § 41. A producer who declared they do not
 * sell as a trader: the Sale of Goods Act, as in the confirmation receipt.
 */
export function buyerCancelAfterConfirmationText(producerName: string, traderStatus: "trader" | "non_trader" | null): string {
  if (traderStatus === "non_trader") {
    return `Avbestillingen er registrert. ${producerName} har oppgitt at produsenten ikke selger som næringsdrivende. ` +
      `Da gjelder kjøpsloven for kjøpet, ikke forbrukerkjøpsloven. Avtal et eventuelt oppgjør med ${producerName} direkte.`;
  }
  return `Avbestillingen er registrert etter at ${producerName} bekreftet bestillingen. ${CONSUMER_CANCEL_LOSS_SENTENCE}`;
}

const PLATFORM_CONTACT = "kontakt@rettfrabonden.com";

const RELEASED = " Reservasjonen på betalingskortet ditt blir frigjort, og du belastes ikke.";
const NOT_CHARGED = " Du er ikke belastet.";
const REFUND = " Du får pengene tilbake til samme betalingsmåte. Det tar vanligvis 5–10 virkedager, avhengig av banken.";

/** What happened to an un-captured payment: reserved → released; never reserved → not charged. */
function notChargedLine(p: ReceiptPayment | null): string {
  if (!p) return "";
  if (p.status === "captured" || p.status === "refunded") return "";
  return p.authorized_at ? RELEASED : NOT_CHARGED;
}

function angreskjemaText(producerName: string): string {
  return (
    "Angreskjema (angrerettloven § 8 h)\n" +
    "Fyll ut og send dette skjemaet til produsenten dersom du ønsker å gå fra avtalen. Du kan også gi beskjed på annen måte, for eksempel på e-post.\n" +
    `Til: ${producerName} (kontaktinformasjon over)\n` +
    "Jeg/vi underretter herved om at jeg/vi ønsker å gå fra min/vår avtale om kjøp av følgende varer: ……………\n" +
    "Varen ble mottatt (hentet) den (dato): ……………\n" +
    "Forbrukerens navn: ……………\nForbrukerens adresse: ……………\nDato: ……………\n" +
    "Forbrukerens underskrift (bare hvis skjemaet sendes på papir): ……………"
  );
}

/** Pure renderer — tested on its own. Norwegian, plain text (durable, printable). */
export function renderBuyerReceipt(event: ReceiptEvent, d: ReceiptData): RenderedReceipt | null {
  const contactLines = [
    d.contact.address ? `Adresse: ${d.contact.address}` : "",
    d.contact.phone ? `Telefon: ${d.contact.phone}` : "",
    d.contact.email ? `E-post: ${d.contact.email}` : "",
    `Profil: ${d.contact.profile_url}`,
  ].filter(Boolean).join("\n");
  // F6: a line without a price says so, never «0 kr»; the sum only covers the
  // lines with a price and is labelled when some line has none.
  const itemLines = d.items.map((i) => `- ${i.qty} × ${i.name} — ${i.line_total != null ? krNok(i.line_total) : PRICE_BY_AGREEMENT}`).join("\n");
  const pricing = summarizePricing(d.items);
  const sumLine = d.items.length === 0
    ? `Sum: ${krNok(d.totalNok)}`
    : !pricing.any_priced
      ? `Pris: ${PRICE_BY_AGREEMENT}`
      : pricing.is_partial
        ? `${PARTIAL_SUM_LABEL}: ${krNok(pricing.priced_total)}`
        : `Sum: ${krNok(d.totalNok ?? pricing.priced_total)}`;
  const p = d.payment;
  const nonTrader = d.traderStatus === "non_trader";
  const footer =
    `Kjøpsvilkår: ${TERMS_OF_PURCHASE_URL}\n\n` +
    `Rett fra Bonden formidler bestillingen; ${d.producerName} er selger. ${companyOperatorSentence("nb").replace(/^Operatør: /, "Rett fra Bonden drives av ")}`;

  if (event === "submitted") {
    const text =
      `Hei!\n\nVi har sendt bestillingen din til ${d.producerName}. Dette er en forespørsel: bestillingen gjelder ikke før ${d.producerName} har bekreftet den, og du får en ny e-post når produsenten svarer.\n\n` +
      `Bestilling: ${d.orderRef}\nSelger: ${d.producerName}\n${contactLines}\n\n` +
      `Varer:\n${itemLines}\n${sumLine}\n\n` +
      `Henting: Du henter varene hos ${d.producerName}. Avtal tid og sted med produsenten.\n` +
      `Betaling: Du betaler ${d.producerName} ved henting. Ingenting er belastet nå.\n\n` +
      (d.cardUrl ? `Se bestillingen, eller trekk den gratis før produsenten har bekreftet: ${d.cardUrl}\n\n` : "") +
      `Hører du ikke fra produsenten, kan du kontakte dem direkte (kontaktinformasjon over). Svarer ikke produsenten innen ${d.autocancelHours ?? orderAutocancelHours()} timer, blir bestillingen kansellert, og du får beskjed.\n\n` +
      footer;
    return { subject: `Bestillingen din er sendt til ${d.producerName} (${d.orderRef})`, text };
  }

  if (event === "confirmed") {
    let pay: string;
    if (p && p.status === "captured") pay = `Du har betalt ${kr(p.amount_ore)} på forhånd. Beløpet går direkte til ${d.producerName}.`;
    else if (p && p.status === "authorized") pay = `${kr(p.amount_ore)} er reservert på betalingskortet ditt og trekkes nå. Beløpet går direkte til ${d.producerName}.`;
    else pay = `Du betaler ${d.producerName} ved henting.`;
    const rights = nonTrader
      ? `Hvilke regler som gjelder: ${d.producerName} har oppgitt at produsenten ikke selger som næringsdrivende. Da gjelder kjøpsloven for kjøpet, ikke forbrukerkjøpsloven og angrerettloven. ` +
        `Vil du avbestille, eller er det feil ved varene, tar du kontakt med ${d.producerName} direkte.\n\n`
      : `Avbestilling: Vil du avbestille før henting, kontakter du ${d.producerName} direkte. ${CONSUMER_CANCEL_LOSS_SENTENCE}\n` +
        `Angrerett: Som hovedregel har du 14 dagers angrerett fra dagen du henter varene. Den gjelder ikke for varer som forringes eller raskt går ut på dato (angrerettloven § 22 b), ` +
        `og ikke for forseglede varer som av hensyn til helsevern eller hygiene ikke er egnet for retur, når forseglingen er brutt etter henting (§ 22 g). ` +
        `Bruker du angreretten, gir du ${d.producerName} beskjed innen fristen og leverer varene tilbake senest 14 dager etter beskjeden. Du dekker returkostnaden. ` +
        `Produsenten betaler tilbake det du har betalt innen 14 dager etter beskjeden, men kan vente til varene er mottatt.\n` +
        `Reklamasjon: Er det feil ved varene, gir du ${d.producerName} beskjed innen rimelig tid etter at du oppdaget feilen (forbrukerkjøpsloven § 27).\n\n` +
        `${angreskjemaText(d.producerName)}\n\n`;
    const lead = d.autoConfirmed
      ? `Bestillingen din hos ${d.producerName} via Rett fra Bonden er bekreftet. ${d.producerName} bekrefter bestillinger med en gang, og kjøpet er dermed bindende. `
      : `${d.producerName} har bekreftet bestillingen din via Rett fra Bonden. Kjøpet er dermed bindende. `;
    const text =
      `Hei!\n\n${lead}` +
      `Denne e-posten er bekreftelsen din – ta vare på den.\n\n` +
      `Bestilling: ${d.orderRef}\nSelger: ${d.producerName}\n${contactLines}\n\n` +
      `Varer:\n${itemLines}\n${sumLine}\n\n` +
      (d.pickupTime
        ? `Henting: Du henter varene hos ${d.producerName}. Hentetid: ${formatPickupTimeOslo(d.pickupTime)}.\n`
        : `Henting: Du henter varene hos ${d.producerName}. Avtal tid og sted med produsenten.\n`) +
      `Betaling: ${pay}\n\n` +
      (d.cardUrl ? `Bestillingen din: se den, avbestill eller si fra at du har hentet: ${d.cardUrl}\n\n` : "") +
      // Fase A1: only promised while the automatic close is actually on.
      (d.autoCloseOn
        ? `Du trenger ikke gjøre noe mer etter hentingen: bestillingen avsluttes av seg selv etter hentetiden. ` +
          `Stemmer ikke noe – for eksempel hvis du ikke fikk hentet varene – sier du fra til ${d.producerName} (kontaktinformasjon over) ` +
          `eller til Rett fra Bonden på ${PLATFORM_CONTACT}, så retter vi det.\n\n`
        : "") +
      rights +
      footer;
    if (d.autoConfirmed) return { subject: `Bestillingen din hos ${d.producerName} er bekreftet (${d.orderRef})`, text };
    return { subject: `Bestillingen er bekreftet av ${d.producerName} (${d.orderRef})`, text };
  }

  if (event === "declined") {
    const text =
      // Tekstpakke C punkt 10: «Avslå – utsolgt» stores cancel_detail 'sold_out' on the declined order.
      `Hei!\n\n${d.producerName} kunne dessverre ikke ta imot bestillingen din${d.declineDetail === "sold_out" ? " fordi varen er utsolgt" : ""} (bestilling ${d.orderRef}).${notChargedLine(p)}\n\n` +
      `Vil du spørre produsenten direkte:\n${contactLines}\n\n` + footer;
    return { subject: `Bestillingen ble ikke bekreftet (${d.orderRef})`, text };
  }

  // cancelled
  let why: string;
  let pay = "";
  const paid = !!p && (p.status === "captured" || p.status === "refunded" || p.refunded_ore > 0);
  switch (d.cancelReason) {
    case "payment_expired":
      why = `${d.producerName} bekreftet ikke bestillingen innen fristen, så den er kansellert.`;
      pay = notChargedLine(p);
      break;
    case "producer_no_response":
      // F4: nobody answered within the deadline. Neutral about the producer
      // (no blame) and gives the contact details so the buyer can ask directly.
      why = `${d.producerName} har ikke svart på bestillingen din innen fristen, så den er kansellert.`;
      pay = notChargedLine(p);
      break;
    case "producer_cancelled":
      why = buyerCancelDetailSentence(d.cancelDetail, d.producerName) ?? `${d.producerName} har kansellert bestillingen fordi den ikke kan leveres.`;
      // A captured payment is refunded automatically (and retried by the
      // maintenance job if Stripe failed), so «captured» also gets the line.
      pay = paid ? REFUND : notChargedLine(p);
      break;
    case "buyer_cancelled":
      why = "Avbestillingen din er registrert.";
      if (paid) {
        pay = nonTrader
          ? ` Avtal tilbakebetaling med ${d.producerName}.`
          : ` ${d.producerName} refunderer deg, med fradrag for eventuelt dokumentert tap avbestillingen påfører produsenten (forbrukerkjøpsloven § 41).`;
      } else {
        pay = notChargedLine(p);
      }
      break;
    case "no_show": {
      // Fase A1 (AC2): the producer recorded that the order was not picked
      // up. The buyer gets a receipt so a wrong registration can be corrected.
      why = `${d.producerName} har registrert at bestillingen ikke ble hentet. ` +
        `Har du hentet varene, eller stemmer ikke dette, sier du fra til ${d.producerName} eller til Rett fra Bonden på ${PLATFORM_CONTACT}.`;
      const settled = !!p && (p.status === "captured" || p.status === "authorized");
      pay = settled ? ` Betalingen for en bestilling som ikke hentes, behandles etter kjøpsvilkårene (${TERMS_OF_PURCHASE_URL}).` : "";
      break;
    }
    default:
      return null; // other reasons: no receipt
  }
  const text = `Hei!\n\n${why}${pay} (Bestilling ${d.orderRef}.)\n\nKontakt produsenten:\n${contactLines}\n\n` + footer;
  if (d.cancelReason === "no_show") return { subject: `Bestillingen er registrert som ikke hentet (${d.orderRef})`, text };
  return { subject: `Bestillingen er kansellert (${d.orderRef})`, text };
}

const CARD_BASE_URL = process.env.BASE_URL || "https://rettfrabonden.com";

/** Fase B1: the buyer's order card for one order (the buyer_ref is the buyer's own capability). */
export function buyerOrderCardUrl(orderId: string, buyerRef: string): string {
  return `${CARD_BASE_URL}/ordre/${encodeURIComponent(orderId)}?ref=${encodeURIComponent(buyerRef)}`;
}

export type ReceiptOutcome = "sent" | "skipped" | "failed";

/**
 * T18b-1: records that the confirmation of an AUTOMATICALLY confirmed order
 * failed, so the follow-ups job sends it once more. The guard is in the SQL:
 * no other order is ever stamped. Best-effort, never throws.
 */
function markAutoConfirmationFailed(orderId: string): void {
  try {
    (_testDb ?? getDb()).prepare(
      "UPDATE orders SET buyer_confirm_failed_at = datetime('now') WHERE id = ? AND confirm_source = 'auto' AND buyer_confirm_failed_at IS NULL",
    ).run(orderId);
  } catch (err: any) {
    console.error(`[buyer-receipt] could not record the failure order=${orderId}: ${maskEmails(String(err?.message || err))}`);
  }
}

/**
 * Fire-and-forget after an order transition. Never throws. The outcome is for
 * the follow-ups job; «skipped» (receipts off, no address, suppressed) is no
 * failure.
 */
export async function sendBuyerOrderReceipt(orderId: string, event: ReceiptEvent): Promise<ReceiptOutcome> {
  if (!isBuyerReceiptsEnabled()) return "skipped";
  const fail = (): ReceiptOutcome => {
    if (event === "confirmed") markAutoConfirmationFailed(orderId);
    return "failed";
  };
  try {
    const db = _testDb ?? getDb();
    const o = db.prepare(`
      SELECT o.id, o.agent_id, o.buyer_ref, o.total_nok, o.cancel_reason, o.cancel_detail, o.confirm_source, o.pickup_time, o.buyer_email AS order_email, c.buyer_email AS cart_email,
             a.name AS producer_name
      FROM orders o INNER JOIN agents a ON a.id = o.agent_id LEFT JOIN carts c ON c.id = o.cart_id
      WHERE o.id = ?
    `).get(orderId) as
      | { id: string; agent_id: string; buyer_ref: string; total_nok: number | null; cancel_reason: string | null; cancel_detail: string | null; confirm_source: string | null; pickup_time: string | null; order_email: string | null; cart_email: string | null; producer_name: string }
      | undefined;
    if (!o) return "skipped";
    const to = plausibleEmail(o.order_email) ?? plausibleEmail(o.cart_email);
    if (!to) {
      console.log(`[buyer-receipt] skipped order=${orderId} reason=no_email`);
      return "skipped";
    }
    if (isBlocked({ email: to }).blocked) {
      console.log(`[buyer-receipt] skipped order=${orderId} reason=suppressed`);
      return "skipped";
    }
    const items = db.prepare(`SELECT name_snapshot AS name, qty, line_total FROM order_items WHERE order_id = ? ORDER BY rowid`).all(orderId) as
      Array<{ name: string | null; qty: number | null; line_total: number | null }>;
    let payment: ReceiptPayment | null = null;
    try {
      payment = (db.prepare(`SELECT status, amount_ore, refunded_ore, authorized_at FROM payments WHERE order_id = ?`).get(orderId) as ReceiptPayment | undefined) ?? null;
    } catch { payment = null; }
    const contact = producerContact(o.agent_id, o.producer_name);
    const rendered = renderBuyerReceipt(event, {
      orderRef: o.id.slice(0, 8),
      producerName: o.producer_name,
      contact,
      traderStatus: producerTraderStatus(db, o.agent_id),
      items: items.map((i) => ({ name: publicAgentProductName(o.agent_id, i.name, db) ?? "Vare", qty: i.qty ?? 0, line_total: i.line_total })),
      totalNok: o.total_nok,
      cancelReason: o.cancel_reason,
      payment,
      pickupTime: o.pickup_time,
      autoCloseOn: isOrderAutocompleteEnabled(),
      // Fase B1: the buyer's order card, from the receipts that leave the order open.
      cardUrl: event === "submitted" || event === "confirmed" ? buyerOrderCardUrl(o.id, o.buyer_ref) : null,
      ...(o.confirm_source === "auto" ? { autoConfirmed: true } : {}),
      // T12 (pakke C): the cancel detail only with its own switch on.
      ...(isCancelDetailReceiptEnabled() ? { cancelDetail: o.cancel_detail } : {}),
      // Tekstpakke C punkt 10: the reason of «Avslå – utsolgt» (no flag: approved text).
      ...(event === "declined" ? { declineDetail: o.cancel_detail } : {}),
    });
    if (!rendered) return "skipped";
    const replyTo = plausibleEmail(contact.email) ?? "kontakt@rettfrabonden.com";
    const send: SendFn = _sendOverride ?? ((opts) => emailService.sendEmail(opts));
    // F8: a receipt is transactional mail, not outreach: no outreach header.
    const res = await send({ to, subject: rendered.subject, textContent: rendered.text, replyTo, redactRecipientInLogs: true, omitAgentHeader: true });
    if (res?.success) {
      console.log(`[buyer-receipt] sent order=${orderId} event=${event}`);
      return "sent";
    }
    console.error(`[buyer-receipt] send FAILED order=${orderId} event=${event}: ${maskEmails(String(res?.error || "unknown error"))}`);
    return fail();
  } catch (err: any) {
    console.error(`[buyer-receipt] FAILED order=${orderId} event=${event}: ${maskEmails(String(err?.message || err))}`);
    return fail();
  }
}

/**
 * Fase B2 (dev-request 2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent):
 * the buyer is told that the producer answered in the order's message
 * thread, with the text and a link to the order card (/ordre/:id?ref=). Only
 * when the order has a buyer address (the order's consented copy, else the
 * cart's, as the receipts); none → nothing is sent. Not behind
 * ORDER_BUYER_RECEIPTS_ENABLED: the thread has its own switch
 * (ORDER_MESSAGES_ENABLED, checked before the message is stored). The
 * Reply-To is the platform address (not the producer's), so a reply by
 * e-mail never hands the producer the buyer's address. The address and the
 * text are never logged. Fire-and-forget; never throws.
 */
export async function sendBuyerOrderMessageNotice(orderId: string, messageText: string): Promise<"sent" | "skipped" | "failed"> {
  try {
    const db = _testDb ?? getDb();
    const o = db.prepare(`
      SELECT o.id, o.buyer_ref, o.buyer_email AS order_email, c.buyer_email AS cart_email, a.name AS producer_name
      FROM orders o INNER JOIN agents a ON a.id = o.agent_id LEFT JOIN carts c ON c.id = o.cart_id
      WHERE o.id = ?
    `).get(orderId) as
      | { id: string; buyer_ref: string; order_email: string | null; cart_email: string | null; producer_name: string }
      | undefined;
    if (!o) return "skipped";
    const to = plausibleEmail(o.order_email) ?? plausibleEmail(o.cart_email);
    if (!to) {
      console.log(`[buyer-message] skipped order=${orderId} reason=no_email`);
      return "skipped";
    }
    if (isBlocked({ email: to }).blocked) {
      console.log(`[buyer-message] skipped order=${orderId} reason=suppressed`);
      return "skipped";
    }
    const orderRef = o.id.slice(0, 8);
    const quoted = messageText.split("\n").map((l) => `> ${l}`).join("\n");
    const text =
      `Hei!\n\n${o.producer_name} har svart på bestillingen din (bestilling ${orderRef}):\n\n${quoted}\n\n` +
      `Se bestillingen og svar: ${buyerOrderCardUrl(o.id, o.buyer_ref)}\n\n` +
      `Ikke svar på denne e-posten. Svaret ditt kommer fram når du skriver det på bestillingssiden.\n\nHilsen\nRett fra Bonden`;
    const send: SendFn = _sendOverride ?? ((opts) => emailService.sendEmail(opts));
    const res = await send({
      to, subject: `Ny melding om bestillingen din (${orderRef})`, textContent: text,
      replyTo: "kontakt@rettfrabonden.com", redactRecipientInLogs: true, omitAgentHeader: true,
    });
    if (res?.success) { console.log(`[buyer-message] sent order=${orderId}`); return "sent"; }
    console.error(`[buyer-message] send FAILED order=${orderId}: ${maskEmails(String(res?.error || "unknown error"))}`);
    return "failed";
  } catch (err: any) {
    console.error(`[buyer-message] FAILED order=${orderId}: ${maskEmails(String(err?.message || err))}`);
    return "failed";
  }
}
