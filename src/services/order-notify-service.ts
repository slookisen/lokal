/**
 * Order-notify service — seller notification for cart orders (RFB).
 * dev-request 2026-07-13-pilot-ordre-loop.
 *
 * Send-guard (L4 condition, Daniel-approved — every clause is mandatory):
 *   1. agents.order_notifications_opt_in = 1 (default 0 → NEVER send).
 *   2. A recipient email exists: order_notification_email (admin-set
 *      override) wins; otherwise contact_email.
 *   3. Verified contact: agent_knowledge.verification_status = 'verified',
 *      OR the recipient is an explicit admin-set order_notification_email
 *      (this is how test notifications go ONLY to Daniel's own inbox —
 *      same pattern as the booking test provider).
 *   4. The recipient email is not blocklisted (blocklist-service.isBlocked,
 *      the same suppression gate the outreach paths use).
 *
 * dev-request 2026-09-16-handleliste-med-produsentvalg-og-bestillingsflyt,
 * skive 2 (hybrid utsending) — Daniel 2026-10-01, «bygg skive 2 uten
 * lempningen»: this gate is UNCHANGED. No clause was widened — in particular
 * there is NO `OR agents.is_verified = 1` alternative on clause 3 (the
 * widening the spec originally asked for was dropped by Daniel's decision,
 * see daniel-responses/2026-10-01-live-go-synk-flagg-og-skive-2-uten-
 * lempning.md). Slice 2 only (a) adds the email template v2 below, which
 * carries the buyer's contact fields when the buyer consented to sharing
 * them, and (b) moves the decision "does this producer get a real order at
 * all" to cart-service.ts's isEligibleForRealOrder(), which is STRICTER than
 * this gate (it additionally requires the internal cross-check, an
 * owner-claimed profile and an active account) — so every order that reaches
 * this send path already has a resolvable recipient unless state changed in
 * between submit and send.
 *
 * A failed/skipped notification must NEVER fail the order submit — callers
 * fire-and-forget (same posture as booking-store.sendProducerNotification).
 *
 * Email template versioning (skive 2): v2 (default) = v1 + a «Kunde» block
 * (name / phone / e-mail / delivery wish — only the fields actually present
 * on the order) + Reply-To set to the buyer's e-mail when given and
 * plausible. v1 is byte-for-byte the original pilot-ordre-loop template and
 * stays selectable via ORDER_NOTIFY_EMAIL_VERSION=v1 («v1 beholdes bak
 * versjonsflagg») — same versioned-render + dispatcher pattern as
 * email-service.ts's renderGardssalgOutreachVariant.
 *
 * Privacy: buyer_name/buyer_email/buyer_phone/delivery_note are personal
 * data — this module NEVER logs them (the log lines below carry ids only).
 */

import { getDb } from "../database/init";
import { isBlocked } from "./blocklist-service";
import { emailService, EmailOptions } from "./email-service";
import { isOrderAutocompleteEnabled } from "./order-lifecycle";
import { PRICE_BY_AGREEMENT, PARTIAL_SUM_LABEL } from "./order-pricing";
import { formatOsloDayLabel, formatOsloDayMonthLabel } from "./order-cap-notice";
import { OWNER_DAILY_CAP_DRAFT_TEXTS, OWNER_ORDER_ACTION_LABELS } from "../owner-features/order-texts";
import type { StockCheckEmailInput } from "./stock-check-reminder";
import { stockSoftExpiryActiveFor } from "./stock-soft-expiry";
import { getSupplyGraphHardStaleDays } from "./supply-graph";

const APP_URL = process.env.APP_URL || "https://rettfrabonden.com";

/** The platform Reply-To every order notification used before skive 2, now named. */
export const DEFAULT_ORDER_NOTIFY_REPLY_TO = "kontakt@rettfrabonden.com";

// Module-local test pins (race-proof, same idiom as cart-service).
let _notifyTestDb: any = null;
export function __setOrderNotifyTestDb(db: any): void { _notifyTestDb = db; }

type SendFn = (opts: EmailOptions) => Promise<{ success: boolean; messageId?: string; error?: string }>;
let _sendOverride: SendFn | null = null;
export function __setOrderNotifySendForTesting(fn: SendFn | null): void { _sendOverride = fn; }

// ─── Recipient resolution (the gate) ────────────────────────────────────────

export type RecipientResolution =
  | { eligible: true; email: string; via: "admin_override" | "verified_contact" }
  | { eligible: false; reason: "agent_not_found" | "not_opted_in" | "no_email" | "unverified_contact" | "blocklisted" };

export function resolveOrderNotificationRecipient(agentId: string): RecipientResolution {
  const db = _notifyTestDb ?? getDb();
  const row = db.prepare(`
    SELECT a.order_notifications_opt_in AS opt_in,
           a.order_notification_email   AS override_email,
           a.contact_email              AS contact_email,
           k.verification_status        AS verification_status
    FROM agents a
    LEFT JOIN agent_knowledge k ON k.agent_id = a.id
    WHERE a.id = ?
  `).get(agentId) as
    | { opt_in: number; override_email: string | null; contact_email: string | null; verification_status: string | null }
    | undefined;

  if (!row) return { eligible: false, reason: "agent_not_found" };
  // Gate 1: explicit opt-in. Default 0 → never send.
  if (row.opt_in !== 1) return { eligible: false, reason: "not_opted_in" };

  // Gate 2: a recipient exists. Admin override wins over contact_email.
  const overrideEmail = (row.override_email || "").trim();
  const email = overrideEmail || (row.contact_email || "").trim();
  if (!email) return { eligible: false, reason: "no_email" };

  // Gate 3: verified contact, unless the admin explicitly set the recipient.
  if (!overrideEmail && row.verification_status !== "verified") {
    return { eligible: false, reason: "unverified_contact" };
  }

  // Gate 4: suppression — never mail a blocklisted address.
  const bl = isBlocked({ email });
  if (bl.blocked) return { eligible: false, reason: "blocklisted" };

  return { eligible: true, email, via: overrideEmail ? "admin_override" : "verified_contact" };
}

// ─── Notification content ───────────────────────────────────────────────────

export interface OrderNotificationInput {
  order_id: string;
  agent_id: string;
  producer_name: string;
  buyer_ref: string;
  confirm_token: string;
  pickup_time: string | null;
  /**
   * The sum over the lines that have a price; null = no line has a price (no
   * sum row is rendered — F6, never «0 kr»).
   */
  total_nok: number | null;
  /** F6: at least one line has no price, so the sum is labelled «Sum for varer med pris». */
  total_is_partial?: boolean;
  /** `line_total: null` (explicit) = the line has no price → «Pris avtales med produsenten». */
  items: Array<{ name: string; qty: number; unit: string | null; line_total?: number | null }>;
  // skive 2 (hybrid utsending): optional buyer contact fields. cart-service's
  // submitCart() only ever passes them when the buyer explicitly consented
  // (contact_consent=true) — a null/absent field is simply left out of the
  // rendered mail, never shown as a blank row. NEVER logged.
  buyer_name?: string | null;
  buyer_email?: string | null;
  buyer_phone?: string | null;
  delivery_note?: string | null;
  // Prepayment (A2A dev-request 2026-10-09-rfb-forhandsbetaling-stripe-
  // connect, skive 2). Absent on every order without a prepayment attempt —
  // then both templates are byte-for-byte what they were. Present only on
  // the notification payment-service.ts sends when the payment is
  // authorized ("authorized") or when a prepay order fell back to paying at
  // pickup ("not_prepaid"); it replaces the «Ingen betaling skjer via
  // plattformen» line, which would be false for a prepaid order (also in v1).
  /** F4: the single reminder for an order the producer has not answered (same link). */
  reminder?: boolean;
  /** T18a: the platform has confirmed the order for the producer (orders.confirm_source 'auto'): own subject, nothing to answer. */
  auto_confirmed?: true;
  /** T18a: why the order was not confirmed automatically, for a producer who has that on (the {grunn} of notAutoConfirmedLine). */
  not_auto_confirmed_reason?: string;
  payment?:
    | { status: "authorized"; amount_nok: number; confirm_by: string | null }
    | { status: "not_prepaid" }
    | { status: "payment_released" };
}

export type OrderNotifyEmailVersion = "v1" | "v2";

/**
 * v2 is the default (it is what actually delivers the buyer's contact info
 * to the producer — the point of skive 2); v1 is reachable ONLY via an
 * explicit opt-out, for rollback. Read fresh on every call (never cached at
 * module load) so an operator can flip it without a restart and tests can
 * flip it per case.
 */
export function resolveOrderNotifyEmailVersion(): OrderNotifyEmailVersion {
  return process.env.ORDER_NOTIFY_EMAIL_VERSION === "v1" ? "v1" : "v2";
}

// Reply-To is a MAIL HEADER. A buyer-supplied value is used only when it is a
// single, plausible address with no whitespace, angle brackets, quotes or
// separators (header-injection / display-name-smuggling guard); anything
// else — including an empty value — falls back to the platform default.
const REPLY_TO_EMAIL_RE = /^[^\s@<>,;"'()\\\x00-\x1f\x7f]+@[^\s@<>,;"'()\\\x00-\x1f\x7f]+\.[A-Za-z0-9-]{2,}$/;

export function resolveReplyTo(buyerEmail: string | null | undefined): string {
  const e = (buyerEmail || "").trim();
  return e && e.length <= 254 && REPLY_TO_EMAIL_RE.test(e) ? e : DEFAULT_ORDER_NOTIFY_REPLY_TO;
}

export interface RenderedOrderNotificationEmail {
  subject: string;
  htmlContent: string;
  textContent: string;
  replyTo: string;
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// The buyer_ref is the BUYER's capability token (it authorizes order reads).
// The producer only needs it as an opaque reference, so we surface a
// truncated form — never the full token (mirror of the booking-side
// commission-integrity rule: capability tokens go only to their own party).
function maskBuyerRef(buyerRef: string): string {
  return buyerRef.length <= 12 ? buyerRef : `${buyerRef.slice(0, 12)}…`;
}

function renderItemRowsHtml(items: OrderNotificationInput["items"]): string {
  return items
    .map(
      (i) =>
        `<tr><td style="padding:4px 12px 4px 0">${escHtml(i.name)}</td><td>${i.qty}${i.unit ? " " + escHtml(i.unit) : ""}</td>${i.line_total === null ? `<td style="padding-left:12px">${escHtml(PRICE_BY_AGREEMENT)}</td>` : ""}</tr>`
    )
    .join("\n  ");
}

function renderItemLinesText(items: OrderNotificationInput["items"]): string {
  return items.map((i) => `- ${i.name}: ${i.qty}${i.unit ? " " + i.unit : ""}${i.line_total === null ? ` — ${PRICE_BY_AGREEMENT}` : ""}`).join("\n");
}

/** F6: the sum row label (partial sums say so); the row is omitted when total_nok is null. */
function sumLabelOf(order: OrderNotificationInput): string {
  return order.total_is_partial ? PARTIAL_SUM_LABEL : "Sum";
}

const NO_PAYMENT_HTML = "<p>Ingen betaling skjer via plattformen; oppgjør ved henting som vanlig.</p>";
const NO_PAYMENT_TEXT = "Ingen betaling skjer via plattformen; oppgjør ved henting som vanlig.";
/**
 * Tekstpakke C punkt 1 (approved 2026-11-09): the v2 payment line for an
 * order without prepayment — the same sentence as the short order page
 * (tekstpakke A). v1 (the pinned rollback template) keeps NO_PAYMENT_*.
 */
export const OWNER_PAY_AT_PICKUP_TEXT = "Kunden betaler deg når varene hentes. Rett fra Bonden tar ikke betalt.";

function formatNok(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(".", ",");
}

/** v2 «Ny henteordre» HTML wrapper: the one font family for the whole mail (the sans-serif the tables use). */
export const ORDER_MAIL_FONT_OPEN = '<div style="font-family:sans-serif">';
export const ORDER_MAIL_FONT_CLOSE = "</div>";

/** T18a: the line of an ordinary order e-mail when the producer has automatic confirmation on. */
export function notAutoConfirmedLine(reason: string): string {
  return `Denne bestillingen ble ikke bekreftet automatisk fordi ${reason}. Bekreft eller avslå den.`;
}
/** T18a: the texts of the «bekreftet automatisk» e-mail. */
export const AUTO_CONFIRMED_MAIL_TEXTS = {
  subject: (ref: string): string => `Ny bestilling, bekreftet automatisk — ${ref}`,
  intro: "Du har fått en ny bestilling via Rett fra Bonden. Den er bekreftet automatisk, og kjøpet er bindende",
  link: "Se bestillingen",
  noAnswer: "Du trenger ikke svare.",
  autoClose: "Bestillingen avsluttes av seg selv etter henting.",
  cannotDeliverLead: "Har du ikke varen?",
  // T18b-2: the same words as the button on the order page the link opens.
  cannotDeliver: OWNER_ORDER_ACTION_LABELS.cancel_cannot_deliver,
  cannotDeliverHelp: "Lenken åpner bestillingen. Når du kansellerer den der, får kunden beskjed med en gang.",
} as const;

/** The payment line + subject for a notification (unchanged when `payment` is absent). */
interface PaymentCopy { html: string; text: string; subject: string; intro?: string; link?: string }
const DEFAULT_INTRO = "Du har fått en ny henteordre via Rett fra Bonden";
const DEFAULT_LINK = "Bekreft eller avslå ordren her";
function paymentCopy(order: OrderNotificationInput, orderRef: string): Required<PaymentCopy> {
  const c = paymentCopyInner(order, orderRef);
  const merged = { intro: DEFAULT_INTRO, link: DEFAULT_LINK, ...c };
  if (order.reminder) {
    return {
      ...merged,
      // Tekstpakke C punkt 2 (approved 2026-11-09): «bestilling» in sentences.
      subject: `Påminnelse: bestilling venter på svar — ${orderRef}`,
      intro: "Påminnelse: du har en bestilling via Rett fra Bonden som ikke er besvart ennå. Kunden venter på svar",
    };
  }
  return merged;
}
function paymentCopyInner(order: OrderNotificationInput, orderRef: string): PaymentCopy {
  const p = order.payment;
  if (p?.status === "authorized") {
    const deadline = p.confirm_by ? ` Bekreft innen ${p.confirm_by}, ellers frigjøres reservasjonen automatisk og ordren kanselleres.` : "";
    const sentence = `Beløpet er reservert på kundens betalingskort og trekkes først når du bekrefter ordren. Avslår du, frigjøres reservasjonen.${deadline} Pengene går til din egen Stripe-konto.`;
    return {
      html: `<p><strong>Kunden har betalt ${formatNok(p.amount_nok)} kr på forhånd.</strong> ${escHtml(sentence)}</p>`,
      text: `Kunden har betalt ${formatNok(p.amount_nok)} kr på forhånd. ${sentence}`,
      subject: `Ny forhåndsbetalt henteordre — ${orderRef}`,
    };
  }
  if (p?.status === "payment_released") {
    return {
      html: "<p><strong>Rettelse:</strong> Forhåndsbetalingen for denne ordren er frigjort og blir ikke trukket. Oppgjør ved henting som vanlig.</p>",
      text: "Rettelse: Forhåndsbetalingen for denne ordren er frigjort og blir ikke trukket. Oppgjør ved henting som vanlig.",
      subject: `Endring i henteordre — ${orderRef}`,
      // Not a new order: the producer already got this one (review finding).
      intro: "Det er en endring i en henteordre du allerede har fått via Rett fra Bonden",
      link: "Se ordren her",
    };
  }
  if (p?.status === "not_prepaid") {
    return {
      html: "<p>Kunden betalte ikke på forhånd. Oppgjør ved henting som vanlig.</p>",
      text: "Kunden betalte ikke på forhånd. Oppgjør ved henting som vanlig.",
      subject: `Ny henteordre — ${orderRef}`,
    };
  }
  if (order.auto_confirmed) {
    const t = AUTO_CONFIRMED_MAIL_TEXTS;
    return { html: NO_PAYMENT_HTML, text: NO_PAYMENT_TEXT, subject: t.subject(orderRef), intro: t.intro, link: t.link };
  }
  return { html: NO_PAYMENT_HTML, text: NO_PAYMENT_TEXT, subject: `Ny henteordre — ${orderRef}` };
}

/**
 * T18a: what an order e-mail says about automatic confirmation: `before` the
 * button (the reason line of an ordinary order) and `after` it («Kan ikke
 * levere», which opens the order page: a GET changes nothing). Both empty for
 * every order the producer has no automatic confirmation on for.
 */
function autoConfirmCopy(order: OrderNotificationInput, orderUrl: string): { on: boolean; beforeHtml: string; beforeText: string; afterHtml: string; afterText: string } {
  const none = { on: false, beforeHtml: "", beforeText: "", afterHtml: "", afterText: "" };
  if (order.reminder || order.payment) return none;
  if (order.auto_confirmed) {
    const t = AUTO_CONFIRMED_MAIL_TEXTS;
    const status = isOrderAutocompleteEnabled() ? `${t.noAnswer} ${t.autoClose}` : t.noAnswer;
    return {
      ...none,
      on: true,
      afterHtml: `<p>${escHtml(status)}</p>\n<p>${escHtml(t.cannotDeliverLead)} <a href="${orderUrl}">${escHtml(t.cannotDeliver)}</a><br>\n${escHtml(t.cannotDeliverHelp)}</p>\n`,
      afterText: `${status}\n\n${t.cannotDeliverLead} ${t.cannotDeliver}: ${orderUrl}\n${t.cannotDeliverHelp}\n\n`,
    };
  }
  if (!order.not_auto_confirmed_reason) return none;
  const line = notAutoConfirmedLine(order.not_auto_confirmed_reason);
  return { ...none, beforeHtml: `<p>${escHtml(line)}</p>\n`, beforeText: `${line}\n\n` };
}

/**
 * v1 — the ORIGINAL pilot-ordre-loop template, byte-for-byte unchanged.
 * Never includes buyer contact fields, whatever the order carries — that is
 * the whole point of being able to pin v1.
 */
export function renderOrderNotificationEmailV1(order: OrderNotificationInput): RenderedOrderNotificationEmail {
  const orderRef = order.order_id.slice(0, 8);
  const confirmUrl = `${APP_URL}/produsent/ordre/${encodeURIComponent(order.confirm_token)}`;
  const itemRows = renderItemRowsHtml(order.items);
  const itemLines = renderItemLinesText(order.items);
  const pay = paymentCopy(order, orderRef);
  const auto = autoConfirmCopy(order, confirmUrl);

  const htmlContent = `
<p>Hei,</p>
<p>${escHtml(pay.intro)}:</p>
<table style="border-collapse:collapse;font-family:sans-serif">
  <tr><td style="padding:4px 12px 4px 0;font-weight:bold">Ordre-ref:</td><td>${escHtml(orderRef)}</td></tr>
  <tr><td style="padding:4px 12px 4px 0;font-weight:bold">Kjøper-ref:</td><td>${escHtml(maskBuyerRef(order.buyer_ref))}</td></tr>
  ${order.pickup_time ? `<tr><td style="padding:4px 12px 4px 0;font-weight:bold">Hentetid:</td><td>${escHtml(order.pickup_time)}</td></tr>` : ""}
  ${order.total_nok != null ? `<tr><td style="padding:4px 12px 4px 0;font-weight:bold">${sumLabelOf(order)}:</td><td>${order.total_nok} kr</td></tr>` : ""}
</table>
<p style="font-weight:bold;margin-bottom:4px">Varer:</p>
<table style="border-collapse:collapse;font-family:sans-serif">
  ${itemRows}
</table>
${auto.beforeHtml}<p><a href="${confirmUrl}">${escHtml(pay.link)}</a>${auto.on ? "" : " — her bekrefter eller avslår du ordren."}<br>
Lenken er personlig for denne ordren — ikke del den videre.</p>
${auto.afterHtml}${pay.html}
<p>Hilsen<br>Rett fra Bonden</p>
    `.trim();

  const textContent = `Hei,\n\n${pay.intro}.\nOrdre-ref: ${orderRef}\nKjøper-ref: ${maskBuyerRef(order.buyer_ref)}${order.pickup_time ? `\nHentetid: ${order.pickup_time}` : ""}${order.total_nok != null ? `\n${sumLabelOf(order)}: ${order.total_nok} kr` : ""}\n\nVarer:\n${itemLines}\n\n${auto.beforeText}${pay.link} (personlig lenke, ikke del videre):\n${confirmUrl}\n\n${auto.afterText}${pay.text}\n\nHilsen\nRett fra Bonden`;

  return { subject: pay.subject, htmlContent, textContent, replyTo: DEFAULT_ORDER_NOTIFY_REPLY_TO };
}

/**
 * v2 (default) — everything v1 has, PLUS a «Kunde» block with the buyer's
 * name / phone / e-mail / delivery wish (only the fields present) and
 * Reply-To set to the buyer's e-mail when given and plausible (else the same
 * platform default v1 uses). With no buyer fields at all the rendered mail
 * is identical to v1 apart from nothing — the block is omitted entirely.
 */
export function renderOrderNotificationEmailV2(order: OrderNotificationInput): RenderedOrderNotificationEmail {
  const orderRef = order.order_id.slice(0, 8);
  // Fase A2: the main button opens THIS order in the compact «Mine ordrer» view
  // (per-order token, no login); «Se alle bestillingene dine» needs a login.
  const confirmUrl = `${APP_URL}/produsent/ordre/${encodeURIComponent(order.confirm_token)}/kompakt`;
  const allOrdersUrl = `${APP_URL}/eier/${encodeURIComponent(order.agent_id)}/ordrer`;
  const itemRows = renderItemRowsHtml(order.items);
  const itemLines = renderItemLinesText(order.items);
  const pay0 = paymentCopy(order, orderRef);
  // Tekstpakke C punkt 1: no prepayment → the approved payment line (v1 unchanged).
  const pay = pay0.text === NO_PAYMENT_TEXT
    ? { ...pay0, html: `<p>${escHtml(OWNER_PAY_AT_PICKUP_TEXT)}</p>`, text: OWNER_PAY_AT_PICKUP_TEXT }
    : pay0;
  const linkLabel = pay.link === DEFAULT_LINK ? "Se og bekreft bestillingen" : pay.link;
  const auto = autoConfirmCopy(order, confirmUrl);
  // Only the new-order mail promises the automatic close, and only while it is switched on (never a promise the platform does not keep).
  const autoCloseLine = !auto.on && !order.reminder && !order.payment?.status?.startsWith("payment_") && isOrderAutocompleteEnabled()
    ? "Du trenger bare å bekrefte eller avslå. Bestillingen avsluttes av seg selv etter henting." : "";

  const buyerName = (order.buyer_name || "").trim() || null;
  const buyerEmail = (order.buyer_email || "").trim() || null;
  const buyerPhone = (order.buyer_phone || "").trim() || null;
  const deliveryNote = (order.delivery_note || "").trim() || null;

  const buyerRowsHtml = [
    buyerName ? `<tr><td style="padding:4px 12px 4px 0;font-weight:bold">Navn:</td><td>${escHtml(buyerName)}</td></tr>` : "",
    buyerPhone ? `<tr><td style="padding:4px 12px 4px 0;font-weight:bold">Telefon:</td><td>${escHtml(buyerPhone)}</td></tr>` : "",
    buyerEmail ? `<tr><td style="padding:4px 12px 4px 0;font-weight:bold">E-post:</td><td>${escHtml(buyerEmail)}</td></tr>` : "",
    deliveryNote ? `<tr><td style="padding:4px 12px 4px 0;font-weight:bold">Leveringsønske:</td><td>${escHtml(deliveryNote)}</td></tr>` : "",
  ]
    .filter(Boolean)
    .join("\n  ");
  const buyerBlockHtml = buyerRowsHtml
    ? `<p style="font-weight:bold;margin-bottom:4px">Kunde:</p>\n<table style="border-collapse:collapse;font-family:sans-serif">\n  ${buyerRowsHtml}\n</table>\n`
    : "";

  const buyerLinesText = [
    buyerName ? `Navn: ${buyerName}` : "",
    buyerPhone ? `Telefon: ${buyerPhone}` : "",
    buyerEmail ? `E-post: ${buyerEmail}` : "",
    deliveryNote ? `Leveringsønske: ${deliveryNote}` : "",
  ].filter(Boolean);
  const buyerBlockText = buyerLinesText.length ? `\nKunde:\n${buyerLinesText.join("\n")}\n` : "";

  // Dev-request 2026-11-29 punkt 6: one font in the whole HTML mail. The
  // tables already use sans-serif; the wrapper gives the paragraphs the same
  // font instead of the mail client's default (often a serif). Text unchanged.
  const htmlContent = `${ORDER_MAIL_FONT_OPEN}
<p>Hei,</p>
<p>${escHtml(pay.intro)}:</p>
<table style="border-collapse:collapse;font-family:sans-serif">
  <tr><td style="padding:4px 12px 4px 0;font-weight:bold">Bestilling:</td><td>${escHtml(orderRef)}</td></tr>
  ${order.pickup_time ? `<tr><td style="padding:4px 12px 4px 0;font-weight:bold">Hentetid:</td><td>${escHtml(order.pickup_time)}</td></tr>` : ""}
  ${order.total_nok != null ? `<tr><td style="padding:4px 12px 4px 0;font-weight:bold">${sumLabelOf(order)}:</td><td>${order.total_nok} kr</td></tr>` : ""}
</table>
${buyerBlockHtml}<p style="font-weight:bold;margin-bottom:4px">Varer:</p>
<table style="border-collapse:collapse;font-family:sans-serif">
  ${itemRows}
</table>
${auto.beforeHtml}<p><a href="${confirmUrl}" style="display:inline-block;background:#2c5b3f;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">${escHtml(linkLabel)}</a><br>
Lenken er personlig for denne bestillingen. Ikke del den videre.</p>
${autoCloseLine ? `<p>${escHtml(autoCloseLine)}</p>\n` : ""}${auto.afterHtml}<p><a href="${allOrdersUrl}">Se alle bestillingene dine</a> (krever innlogging)</p>
${pay.html}
<p>Hilsen<br>Rett fra Bonden</p>
${ORDER_MAIL_FONT_CLOSE}`.trim();

  const textContent = `Hei,\n\n${pay.intro}.\nBestilling: ${orderRef}${order.pickup_time ? `\nHentetid: ${order.pickup_time}` : ""}${order.total_nok != null ? `\n${sumLabelOf(order)}: ${order.total_nok} kr` : ""}\n${buyerBlockText}\nVarer:\n${itemLines}\n\n${auto.beforeText}${linkLabel} (personlig lenke, ikke del videre):\n${confirmUrl}\n\n${autoCloseLine ? autoCloseLine + "\n\n" : ""}${auto.afterText}Se alle bestillingene dine (krever innlogging): ${allOrdersUrl}\n\n${pay.text}\n\nHilsen\nRett fra Bonden`;

  return {
    subject: pay.subject,
    htmlContent,
    textContent,
    replyTo: resolveReplyTo(buyerEmail),
  };
}

/** The one dispatcher the send path goes through — single source for the version switch. */
export function renderOrderNotificationEmail(
  version: OrderNotifyEmailVersion,
  order: OrderNotificationInput
): RenderedOrderNotificationEmail {
  return version === "v1" ? renderOrderNotificationEmailV1(order) : renderOrderNotificationEmailV2(order);
}

// ─── Notification send ──────────────────────────────────────────────────────

export type OrderNotifyOutcome = "sent" | "skipped" | "failed";

/**
 * F4: records that the producer e-mail for an order FAILED (a skip because the
 * producer is not eligible is no failure). Best-effort: a DB without the
 * column (minimal test schema) is tolerated.
 */
function markNotifyFailed(orderId: string): void {
  try {
    const db = _notifyTestDb ?? getDb();
    db.prepare("UPDATE orders SET notify_failed_at = COALESCE(notify_failed_at, datetime('now')) WHERE id = ?").run(orderId);
  } catch { /* best-effort */ }
}

/**
 * Skive 1b (B1): records that the producer e-mail for an order was actually
 * SENT (the first send or the follow-ups retry, never the reminder). The
 * follow-ups job only reminds about and auto-cancels orders carrying this
 * stamp. Best-effort like markNotifyFailed: a DB without the column is
 * tolerated (the order then simply gets no follow-ups, the safe side).
 */
function markNotifySent(orderId: string): void {
  try {
    const db = _notifyTestDb ?? getDb();
    db.prepare("UPDATE orders SET notify_sent_at = COALESCE(notify_sent_at, datetime('now')) WHERE id = ?").run(orderId);
  } catch { /* best-effort */ }
}

/**
 * F4: the admin alert («den eksisterende varselkanalen» = the admin
 * notification e-mail, ADMIN_NOTIFICATION_EMAIL, same as the claim
 * notifications). No address configured → logged only. Never throws.
 */
export async function sendAdminOrderAlert(subject: string, text: string): Promise<boolean> {
  const to = (process.env.ADMIN_NOTIFICATION_EMAIL || "").trim();
  console.error(`[order-followup] ALERT ${subject}`);
  if (!to) return false;
  try {
    const send: SendFn = _sendOverride ?? ((opts) => emailService.sendEmail(opts));
    const res = await send({ to, subject, textContent: text, omitAgentHeader: true });
    return !!res?.success;
  } catch (err) {
    console.error("[order-followup] admin alert send failed:", err);
    return false;
  }
}

/**
 * Fire-and-forget seller notification for one freshly created order.
 * Resolves the gated recipient, sends via emailService, and logs
 * `[order-notify] sent <ms>` on success so the <1 min SLA is measurable.
 * Never throws.
 *
 * F4: a FAILED send (transport error, not a skip) marks the order
 * (orders.notify_failed_at) and alerts the admin once; the followups job then
 * retries once (`opts.retry`). A failed retry alerts again.
 */
export async function sendOrderNotificationForOrder(order: OrderNotificationInput, opts: { retry?: boolean; reminder?: boolean } = {}): Promise<OrderNotifyOutcome> {
  const started = Date.now();
  const fail = async (why: string): Promise<OrderNotifyOutcome> => {
    // The reminder is its own single send: it neither re-arms the retry of
    // the original e-mail nor gets retried itself.
    if (!opts.retry && !opts.reminder) markNotifyFailed(order.order_id);
    const what = opts.reminder ? "påminnelsen til produsenten" : "produsent-e-posten";
    await sendAdminOrderAlert(
      opts.retry ? `Ordre ${order.order_id.slice(0, 8)}: nytt forsøk på produsent-e-post feilet` : `Ordre ${order.order_id.slice(0, 8)}: ${what} feilet`,
      `${what[0]!.toUpperCase()}${what.slice(1)} for ordre ${order.order_id} (produsent ${order.producer_name}, ${order.agent_id}) kunne ikke sendes${opts.retry ? " heller ved nytt forsøk" : ""}.\nÅrsak: ${why}\n` +
      (opts.retry || opts.reminder ? "Ingen flere forsøk. Kontakt produsenten direkte." : "Systemet prøver én gang til."),
    );
    return "failed";
  };
  try {
    const recipient = resolveOrderNotificationRecipient(order.agent_id);
    if (!recipient.eligible) {
      console.log(
        `[order-notify] skipped order=${order.order_id} agent=${order.agent_id} reason=${recipient.reason}`
      );
      // Skive 1b (B1): an order that exists but never reached the producer
      // (they turned orders off, or the address was blocklisted, between the
      // submit and this send) gets no notify_sent_at, so the follow-ups never
      // call it «not answered». The admin is told once, here, instead. The
      // reminder reports its own outcome (order-followups), and so does a
      // skipped retry of an automatically confirmed order (T18b-1), so neither
      // alerts here.
      if (!opts.retry && !opts.reminder) {
        // Review round 2 (S4): an order that already reached the producer
        // once (e.g. a prepay order notified at authorization whose later
        // fallback notice is skipped) is still followed up as usual.
        let sentBefore: string | null = null;
        try {
          const db = _notifyTestDb ?? getDb();
          sentBefore = (db.prepare("SELECT notify_sent_at FROM orders WHERE id = ?").get(order.order_id) as { notify_sent_at: string | null } | undefined)?.notify_sent_at ?? null;
        } catch { /* best-effort */ }
        await sendAdminOrderAlert(
          `Ordre ${order.order_id.slice(0, 8)}: produsent-e-posten ble ikke sendt`,
          `Ordre ${order.order_id} (produsent ${order.producer_name}, ${order.agent_id}) ble ikke sendt til produsenten (${recipient.reason}).\n` +
          (sentBefore
            ? `Produsenten fikk ordren tidligere (${sentBefore} UTC), så den følges opp som vanlig.`
            : order.auto_confirmed
            ? "Ordren er bekreftet automatisk til kjøperen, men produsenten har ikke fått beskjed om den. Kontakt produsenten direkte."
            : "Ordren står som «venter på bekreftelse», men får verken påminnelse eller automatisk kansellering. Kontakt produsenten eller kjøperen direkte."),
        );
      }
      return "skipped";
    }

    const rendered = renderOrderNotificationEmail(resolveOrderNotifyEmailVersion(), order);

    const send: SendFn = _sendOverride ?? ((opts) => emailService.sendEmail(opts));
    const result = await send({
      to: recipient.email,
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      replyTo: rendered.replyTo,
      // F8: an order mail is transactional, not outreach.
      omitAgentHeader: true,
    });

    const ms = Date.now() - started;
    if (result && result.success) {
      // Latency log line — the <1 min notification SLA is measured off this.
      console.log(`[order-notify] sent ${ms}ms order=${order.order_id} agent=${order.agent_id} via=${recipient.via}`);
      if (!opts.reminder) markNotifySent(order.order_id);
      return "sent";
    }
    console.error(
      `[order-notify] send FAILED order=${order.order_id} agent=${order.agent_id}: ${result?.error || "unknown error"}`
    );
    return await fail(String(result?.error || "unknown error").slice(0, 200));
  } catch (err) {
    console.error(`[order-notify] send FAILED order=${order.order_id} agent=${order.agent_id}:`, err);
    return await fail(String((err as any)?.message || err).slice(0, 200));
  }
}

/**
 * Fase B1 (dev-request 2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent):
 * the producer is told when the BUYER withdraws (pending) or cancels (after
 * confirmation) through a buyer channel (MCP, the order card). Same gated
 * recipient (resolveOrderNotificationRecipient) and the same send path as the
 * order e-mail; no buyer contact data in it. Only for an order whose order
 * e-mail actually reached the producer (notify_sent_at): a producer who never
 * got the order has nothing to stop. Fire-and-forget; never throws.
 */
export async function sendProducerBuyerCancelNotice(orderId: string, kind: "withdraw" | "cancel"): Promise<OrderNotifyOutcome> {
  try {
    const db = _notifyTestDb ?? getDb();
    const o = db.prepare(`
      SELECT o.id, o.agent_id, o.notify_sent_at, o.confirm_source, a.name AS producer_name
      FROM orders o INNER JOIN agents a ON a.id = o.agent_id
      WHERE o.id = ?
    `).get(orderId) as { id: string; agent_id: string; notify_sent_at: string | null; confirm_source: string | null; producer_name: string } | undefined;
    if (!o) return "skipped";
    if (!o.notify_sent_at) {
      console.log(`[order-notify] buyer-cancel notice skipped order=${orderId} reason=order_not_sent`);
      return "skipped";
    }
    const recipient = resolveOrderNotificationRecipient(o.agent_id);
    if (!recipient.eligible) {
      console.log(`[order-notify] buyer-cancel notice skipped order=${orderId} agent=${o.agent_id} reason=${recipient.reason}`);
      return "skipped";
    }
    const items = db.prepare("SELECT name_snapshot, qty FROM order_items WHERE order_id = ? ORDER BY rowid").all(orderId) as
      Array<{ name_snapshot: string | null; qty: number | null }>;
    const orderRef = o.id.slice(0, 8);
    const allOrdersUrl = `${APP_URL}/eier/${encodeURIComponent(o.agent_id)}/ordrer`;
    const what = kind === "withdraw"
      ? `Kunden har trukket bestillingen ${orderRef} før du bekreftet den. Bestillingen er kansellert. Du trenger ikke gjøre noe.`
      : `Kunden har avbestilt bestillingen ${orderRef} etter at ${o.confirm_source === "auto" ? "den ble bekreftet automatisk" : "du bekreftet den"}. Bestillingen er kansellert, så du trenger ikke holde av varene.`;
    const itemLines = items.map((i) => `- ${i.qty ?? "?"} × ${i.name_snapshot || "Vare"}`).join("\n");
    const textContent = `Hei,\n\n${what}\n\nVarer:\n${itemLines}\n\nSe alle bestillingene dine (krever innlogging): ${allOrdersUrl}\n\nHilsen\nRett fra Bonden`;
    const subject = kind === "withdraw" ? `Kunden har trukket bestillingen (${orderRef})` : `Kunden har avbestilt (${orderRef})`;
    const send: SendFn = _sendOverride ?? ((opts) => emailService.sendEmail(opts));
    const res = await send({
      to: recipient.email,
      subject,
      htmlContent: `<p>Hei,</p>\n<p>${escHtml(what)}</p>\n<p><a href="${allOrdersUrl}">Se alle bestillingene dine</a> (krever innlogging)</p>\n<p>Hilsen<br>Rett fra Bonden</p>`,
      textContent,
      replyTo: DEFAULT_ORDER_NOTIFY_REPLY_TO,
      // F8: transactional, not outreach.
      omitAgentHeader: true,
    });
    if (res && res.success) {
      console.log(`[order-notify] buyer-cancel notice sent order=${orderId} agent=${o.agent_id} kind=${kind}`);
      return "sent";
    }
    console.error(`[order-notify] buyer-cancel notice FAILED order=${orderId} agent=${o.agent_id}: ${res?.error || "unknown error"}`);
    return "failed";
  } catch (err) {
    console.error(`[order-notify] buyer-cancel notice FAILED order=${orderId}:`, err);
    return "failed";
  }
}

/**
 * Fase B2 (dev-request 2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent):
 * the producer is told that the BUYER wrote a message on an order (MCP
 * lokal_order_message or the order card). Same gated recipient
 * (resolveOrderNotificationRecipient) and the same send path as the order
 * e-mail, and like sendProducerBuyerCancelNotice only for an order whose
 * order e-mail reached the producer (notify_sent_at). The mail carries the
 * message text (escaped) and links to the order: the per-order view of the
 * order e-mail (no login) and «Mine ordrer» (login), where the producer
 * answers. No buyer contact data in it: the Reply-To is the platform
 * address, so a reply never reveals anything new to either side.
 * Fire-and-forget; never throws; the text is never logged.
 */
export async function sendProducerOrderMessageNotice(orderId: string, messageText: string): Promise<OrderNotifyOutcome> {
  try {
    const db = _notifyTestDb ?? getDb();
    const o = db.prepare(`
      SELECT o.id, o.agent_id, o.notify_sent_at, o.confirm_token, a.name AS producer_name
      FROM orders o INNER JOIN agents a ON a.id = o.agent_id
      WHERE o.id = ?
    `).get(orderId) as { id: string; agent_id: string; notify_sent_at: string | null; confirm_token: string | null; producer_name: string } | undefined;
    if (!o) return "skipped";
    if (!o.notify_sent_at) {
      console.log(`[order-notify] message notice skipped order=${orderId} reason=order_not_sent`);
      return "skipped";
    }
    const recipient = resolveOrderNotificationRecipient(o.agent_id);
    if (!recipient.eligible) {
      console.log(`[order-notify] message notice skipped order=${orderId} agent=${o.agent_id} reason=${recipient.reason}`);
      return "skipped";
    }
    const orderRef = o.id.slice(0, 8);
    const orderUrl = o.confirm_token ? `${APP_URL}/produsent/ordre/${encodeURIComponent(o.confirm_token)}/kompakt` : null;
    const mineUrl = `${APP_URL}/eier/${encodeURIComponent(o.agent_id)}/ordrer?o=${encodeURIComponent(o.id)}#o-${encodeURIComponent(o.id)}`;
    const quoted = messageText.split("\n").map((l) => `> ${l}`).join("\n");
    const textContent =
      `Hei,\n\nKunden har skrevet en melding om bestillingen ${orderRef}:\n\n${quoted}\n\n` +
      (orderUrl ? `Se bestillingen: ${orderUrl}\n` : "") +
      `Svar kunden i Mine ordrer (krever innlogging): ${mineUrl}\n\n` +
      `Ikke svar på denne e-posten. Svaret ditt kommer fram når du skriver det i Mine ordrer.\n\nHilsen\nRett fra Bonden`;
    const htmlContent =
      `<p>Hei,</p>\n<p>Kunden har skrevet en melding om bestillingen ${escHtml(orderRef)}:</p>\n` +
      `<blockquote style="margin:0 0 12px;padding:8px 12px;border-left:3px solid #ccc;white-space:pre-wrap">${escHtml(messageText)}</blockquote>\n` +
      (orderUrl ? `<p><a href="${escHtml(orderUrl)}">Se bestillingen</a></p>\n` : "") +
      `<p><a href="${escHtml(mineUrl)}">Svar kunden i Mine ordrer</a> (krever innlogging)</p>\n` +
      `<p>Ikke svar på denne e-posten. Svaret ditt kommer fram når du skriver det i Mine ordrer.</p>\n<p>Hilsen<br>Rett fra Bonden</p>`;
    const send: SendFn = _sendOverride ?? ((opts) => emailService.sendEmail(opts));
    const res = await send({
      to: recipient.email,
      subject: `Ny melding fra kunden (${orderRef})`,
      htmlContent,
      textContent,
      replyTo: DEFAULT_ORDER_NOTIFY_REPLY_TO,
      // F8: transactional, not outreach.
      omitAgentHeader: true,
    });
    if (res && res.success) {
      console.log(`[order-notify] message notice sent order=${orderId} agent=${o.agent_id}`);
      return "sent";
    }
    console.error(`[order-notify] message notice FAILED order=${orderId} agent=${o.agent_id}: ${res?.error || "unknown error"}`);
    return "failed";
  } catch (err) {
    console.error(`[order-notify] message notice FAILED order=${orderId}:`, (err as any)?.message ?? "error");
    return "failed";
  }
}

/**
 * B4 (dev-request 2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier):
 * the producer's daily digest of submits the daily cap turned into contact
 * requests. FIRST VERSION — Daniel approves this text (recorded in
 * daniel-responses/) before ORDER_CAP_NOTICE_ENABLED is turned on (AC8).
 * No buyer data in it.
 *
 * Tekstpakke C punkt 4: with `v2` (set by processOrderCapNotices when
 * ORDER_CAP_V2_ENABLED is on) the digest is the platform-ceiling text;
 * without it, byte-identical to before.
 *
 * T17: `owner_count` = how many of `count` were stopped by the owner's own
 * cap (orders.daily_cap). Those are never described as the platform ceiling:
 * only the owner's cap → its own text; both → the ceiling text for the
 * ceiling hits plus one sentence for the owner's (OWNER_DAILY_CAP_DRAFT_TEXTS).
 */
export type OrderCapNoticeInput = { agent_id: string; count: number; cap: number; oslo_day: string; v2?: boolean; owner_count?: number };
export function renderOrderCapNoticeEmail(input: OrderCapNoticeInput): {
  subject: string; textContent: string; htmlContent: string;
} {
  const n = Math.max(0, Math.floor(input.count));
  const mineUrl = `${APP_URL}/eier/${encodeURIComponent(input.agent_id)}/ordrer`;
  const ownerN = input.v2 ? Math.min(n, Math.max(0, Math.floor(input.owner_count ?? 0))) : 0;
  if (ownerN > 0) return renderOwnerDailyCapNoticeEmail(input, n, ownerN, mineUrl);
  if (input.v2) {
    // Tekstpakke C punkt 4 (approved 2026-11-09), ORDER_CAP_V2_ENABLED only:
    // the digest covers the platform ceiling alone; `cap` is the ceiling
    // in force when the hits were recorded. No «døgn», no old cap.
    const dayV2 = formatOsloDayMonthLabel(input.oslo_day);
    const leadV2 = ceilingDigestLead(dayV2, input.cap, n);
    const subjectV2 = capDigestSubject(n);
    return {
      subject: subjectV2,
      textContent:
        `Hei,\n\n${leadV2}\n\n` +
        `Se bestillingene du har fått i Mine ordrer (krever innlogging): ${mineUrl}\n\n` +
        `Du får høyst én slik e-post per dag.\n\nHilsen\nRett fra Bonden`,
      htmlContent:
        `<p>Hei,</p>\n<p>${escHtml(leadV2)}</p>\n` +
        `<p><a href="${escHtml(mineUrl)}">Se bestillingene i Mine ordrer</a> (krever innlogging)</p>\n` +
        `<p>Du får høyst én slik e-post per dag.</p>\n<p>Hilsen<br>Rett fra Bonden</p>`,
    };
  }
  const day = formatOsloDayLabel(input.oslo_day);
  const what = n === 1 ? "1 bestilling kom" : `${n} bestillinger kom`;
  const lead = `${what} etter grensen din på ${input.cap} bestillinger per døgn i går (${day}) og ble sendt som kontaktforespørsel.`;
  const explain = "Kundene fikk kontaktinformasjonen din i stedet for å sende bestillingen, så de kan ta kontakt med deg direkte.";
  const subject = `${what} etter grensen din i går`;
  const textContent =
    `Hei,\n\n${lead}\n\n${explain}\n\n` +
    `Se bestillingene du har fått i Mine ordrer (krever innlogging): ${mineUrl}\n\n` +
    `Du får høyst én slik e-post per dag.\n\nHilsen\nRett fra Bonden`;
  const htmlContent =
    `<p>Hei,</p>\n<p>${escHtml(lead)}</p>\n<p>${escHtml(explain)}</p>\n` +
    `<p><a href="${escHtml(mineUrl)}">Se bestillingene i Mine ordrer</a> (krever innlogging)</p>\n` +
    `<p>Du får høyst én slik e-post per dag.</p>\n<p>Hilsen<br>Rett fra Bonden</p>`;
  return { subject, textContent, htmlContent };
}

/** Tekstpakke C punkt 4 (approved 2026-11-09): the platform-ceiling sentence for `n` customers. */
function ceilingDigestLead(day: string, cap: number, n: number): string {
  return `I går (${day}) fikk du mer enn ${cap} bestillinger gjennom Rett fra Bonden. ` +
    (n === 1 ? "Den neste kunden fikk" : `De neste ${n} kundene fikk`) +
    " kontaktinformasjonen din i stedet, så de kan ta kontakt med deg direkte.";
}

/** Tekstpakke C punkt 4 (approved 2026-11-09): the subject; true for either limit. */
function capDigestSubject(n: number): string {
  return `${n === 1 ? "1 kunde" : `${n} kunder`} fikk kontaktinformasjonen din i går`;
}

/** T17: the digest of a day where the owner's own cap stopped `ownerN` of the `n` customers. */
function renderOwnerDailyCapNoticeEmail(input: OrderCapNoticeInput, n: number, ownerN: number, mineUrl: string): {
  subject: string; textContent: string; htmlContent: string;
} {
  const T = OWNER_DAILY_CAP_DRAFT_TEXTS;
  const day = formatOsloDayMonthLabel(input.oslo_day);
  const ceilingN = n - ownerN;
  const paragraphs = ceilingN > 0
    ? [ceilingDigestLead(day, input.cap, ceilingN), T.digestAlso(ownerN)]
    : [T.digestLead(day, ownerN)];
  const choicesUrl = `${APP_URL}/eier/${encodeURIComponent(input.agent_id)}/valg`;
  return {
    subject: capDigestSubject(n),
    textContent:
      `Hei,\n\n${paragraphs.join("\n\n")}\n\n` +
      `${T.digestChange}: ${choicesUrl}\n\n` +
      `Se bestillingene du har fått i Mine ordrer (krever innlogging): ${mineUrl}\n\n` +
      `Du får høyst én slik e-post per dag.\n\nHilsen\nRett fra Bonden`,
    htmlContent:
      `<p>Hei,</p>\n${paragraphs.map((p) => `<p>${escHtml(p)}</p>\n`).join("")}` +
      `<p><a href="${escHtml(choicesUrl)}">${escHtml(T.digestChange)}</a></p>\n` +
      `<p><a href="${escHtml(mineUrl)}">Se bestillingene i Mine ordrer</a> (krever innlogging)</p>\n` +
      `<p>Du får høyst én slik e-post per dag.</p>\n<p>Hilsen<br>Rett fra Bonden</p>`,
  };
}

/** B4: sends the daily digest (same gated recipient as the order e-mail). Never throws. */
export async function sendProducerOrderCapNotice(input: OrderCapNoticeInput): Promise<OrderNotifyOutcome> {
  try {
    const recipient = resolveOrderNotificationRecipient(input.agent_id);
    if (!recipient.eligible) {
      console.log(`[order-notify] cap notice skipped agent=${input.agent_id} day=${input.oslo_day} reason=${recipient.reason}`);
      return "skipped";
    }
    const rendered = renderOrderCapNoticeEmail(input);
    const send: SendFn = _sendOverride ?? ((opts) => emailService.sendEmail(opts));
    const res = await send({
      to: recipient.email,
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      replyTo: DEFAULT_ORDER_NOTIFY_REPLY_TO,
      // F8: transactional, not outreach.
      omitAgentHeader: true,
    });
    if (res && res.success) {
      console.log(`[order-notify] cap notice sent agent=${input.agent_id} day=${input.oslo_day} count=${input.count}`);
      return "sent";
    }
    console.error(`[order-notify] cap notice FAILED agent=${input.agent_id} day=${input.oslo_day}: ${res?.error || "unknown error"}`);
    return "failed";
  } catch (err) {
    console.error(`[order-notify] cap notice FAILED agent=${input.agent_id}:`, (err as any)?.message ?? "error");
    return "failed";
  }
}

/**
 * B2 (dev-request 2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier):
 * the stock-check reminder, «Bekreft at varene fortsatt er på lager». FIRST
 * VERSION — Daniel approves this text (recorded in daniel-responses/) before
 * STOCK_CHECK_EMAIL_ENABLED is turned on (AC8). The link opens a page that
 * shows what will be confirmed; nothing changes before the owner presses the
 * button there.
 */
/**
 * B2 reminder e-mail. B2b-3: with the soft-expiry rule active for the producer
 * (stockSoftExpiryActiveFor — flag AND allowlist; `env` for tests) the lead,
 * item lines and «why» describe the soft rule (still orderable, customers see
 * the stock status is not recently confirmed, hard stop after
 * getSupplyGraphHardStaleDays()). Rule off → byte-identical to before.
 */
export function renderStockCheckReminderEmail(input: StockCheckEmailInput, env: NodeJS.ProcessEnv = process.env): {
  subject: string; textContent: string; htmlContent: string;
} {
  const date = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("nb-NO", { timeZone: "Europe/Oslo", day: "2-digit", month: "2-digit", year: "numeric" });
  };
  const one = input.items.length === 1;
  const soft = stockSoftExpiryActiveFor(input.agent_id, env);
  const subject = "Bekreft at varene fortsatt er på lager";
  const lead = soft
    ? (one
      ? "Lagerstatusen for denne varen er snart ikke lenger bekreftet nylig:"
      : `Lagerstatusen for ${input.items.length} av varene dine er snart ikke lenger bekreftet nylig:`)
    : (one
      ? "Lagerstatusen for denne varen går snart ut:"
      : `Lagerstatusen for ${input.items.length} av varene dine går snart ut:`);
  const lines = input.items.map((i) => `${i.name} (${soft ? "bekreftet til" : "gjelder til"} ${date(i.expires_at)})`);
  const why = soft
    ? "Kundene kan fortsatt bestille varen, men fra denne datoen ser de at lagerstatusen ikke er bekreftet nylig. Når du bekrefter varen, fornyes datoen. " +
      `Har ingen bekreftet varen på ${getSupplyGraphHardStaleDays()} dager, kan den ikke bestilles før du har bekreftet den igjen.`
    : "Når lagerstatusen har gått ut, kan kundene ikke bestille varen hos deg gjennom Rett fra Bonden før du har bekreftet den igjen.";
  const how = `Lenken viser først hvilke varer som blir bekreftet. Ingenting endres før du trykker «Bekreft». Lenken gjelder til ${date(input.link_expires_at)}.`;
  const portalUrl = `${APP_URL}/eier/${encodeURIComponent(input.agent_id)}/portal`;
  const notAny = "Har du ikke varen lenger, kan du endre lagerstatusen når du er logget inn";
  const optOut = "Du får høyst én slik e-post hver 14. dag. Vil du ikke ha disse påminnelsene, svarer du på denne e-posten, så slår vi dem av.";
  const textContent =
    `Hei,\n\n${lead}\n\n${lines.map((l) => `- ${l}`).join("\n")}\n\n${why}\n\n` +
    `Bekreft at varene fortsatt er på lager: ${input.confirm_url}\n\n${how}\n\n` +
    `${notAny}: ${portalUrl}\n\n${optOut}\n\nHilsen\nRett fra Bonden`;
  const htmlContent =
    `<p>Hei,</p>\n<p>${escHtml(lead)}</p>\n<ul>${lines.map((l) => `<li>${escHtml(l)}</li>`).join("")}</ul>\n` +
    `<p>${escHtml(why)}</p>\n` +
    `<p><a href="${escHtml(input.confirm_url)}">Bekreft at varene fortsatt er på lager</a></p>\n` +
    `<p>${escHtml(how)}</p>\n` +
    `<p>${escHtml(notAny)}: <a href="${escHtml(portalUrl)}">${escHtml(portalUrl)}</a></p>\n` +
    `<p>${escHtml(optOut)}</p>\n<p>Hilsen<br>Rett fra Bonden</p>`;
  return { subject, textContent, htmlContent };
}

/** B2: sends the stock-check reminder (same gated recipient as the order e-mail). Never throws. */
export async function sendProducerStockCheckReminder(input: StockCheckEmailInput): Promise<OrderNotifyOutcome> {
  try {
    const recipient = resolveOrderNotificationRecipient(input.agent_id);
    if (!recipient.eligible) {
      console.log(`[order-notify] stock-check reminder skipped agent=${input.agent_id} reason=${recipient.reason}`);
      return "skipped";
    }
    const rendered = renderStockCheckReminderEmail(input);
    const send: SendFn = _sendOverride ?? ((opts) => emailService.sendEmail(opts));
    const res = await send({
      to: recipient.email,
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      replyTo: DEFAULT_ORDER_NOTIFY_REPLY_TO,
      // Transactional (the owner's own order setting), not outreach.
      omitAgentHeader: true,
    });
    if (res && res.success) {
      console.log(`[order-notify] stock-check reminder sent agent=${input.agent_id} items=${input.items.length}`);
      return "sent";
    }
    console.error(`[order-notify] stock-check reminder FAILED agent=${input.agent_id}: ${res?.error || "unknown error"}`);
    return "failed";
  } catch (err) {
    console.error(`[order-notify] stock-check reminder FAILED agent=${input.agent_id}:`, (err as any)?.message ?? "error");
    return "failed";
  }
}
