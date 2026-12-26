/**
 * Automatic confirmation of a new order (orders.auto_confirm) — dev-request
 * 2026-10-30-rfb-eierportal-testrunde-1, T18a (B5 and «B5-tillegg» in
 * 2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier).
 *
 * decideAutoConfirm() answers, read-only, whether a pending order may be
 * confirmed right away for the producer. autoConfirmNewOrder() asks it for an
 * order submitCart() has just written and runs the shared action
 * `auto_confirm` (order-actions.ts, role system). Neither ever throws: any
 * doubt or error means the order stays an ordinary request.
 *
 * Every condition must hold:
 *   - ORDER_AUTO_CONFIRM_ENABLED on (default off; nothing is read while off);
 *   - the producer has «Mine valg» (as ownerDailyCapFor: a choice the owner
 *     can neither see nor change is never applied), the registry entry is
 *     live, and orders.auto_confirm resolves to on. The live check is on top
 *     of featureValue: an admin lock answers with its stored value also while
 *     the entry is «Kommer snart»;
 *   - pay at pickup, an order that is still pending, and a producer who does
 *     not take prepayment (T18b-3a: autoConfirmOffered() gives such a buyer no
 *     notice, so the order must not become binding without one);
 *   - buyer receipts on (the buyer must get the confirmation);
 *   - every line is a product the producer stated is in stock, confirmed
 *     within getSupplyGraphStaleDays() days (both producer-stated sources;
 *     never the soft window), and has a price;
 *   - the buyer consented and gave a valid, not suppressed e-mail address;
 *   - the owner's own daily cap is set and today's active orders, this one
 *     included, are within it.
 *
 * When the owner has it on and a condition fails, `reason` completes the line
 * «Denne bestillingen ble ikke bekreftet automatisk fordi {grunn}.» in the
 * ordinary order e-mail. No reason when the owner has it off, for a prepay
 * order (its own flow) or when something could not be read.
 *
 * T18b-2: autoConfirmOffered() answers the same question before there is an
 * order, for the buyer's notice in every channel (offers, cart, /handleliste).
 */

import { ownerDailyCapFor } from "../owner-features/daily-cap";
import { ownerFeatureAccess } from "../owner-features/feature-tiers";
import { getOwnerFeature, ownerFeatureStatus } from "../owner-features/registry";
import { featureValue } from "../owner-features/resolve";
import { getDb } from "../database/init";
import { isBlocked } from "./blocklist-service";
import { cartServiceDb, isEligibleForRealOrder, isProducerStatedSource, orderPaymentMode, OWNER_CAP_FREE_STATUSES } from "./cart-service";
import { applyOrderAction } from "./order-actions";
import { osloDayStartUtc } from "./order-cap-notice";
import { isOrderAutoConfirmEnabled } from "./order-lifecycle";
import { isBuyerReceiptsEnabled, plausibleEmail } from "./order-receipt-service";
import { canProducerTakePrepayment } from "./payment-service";
import { getSupplyGraphStaleDays, producerStockExpiresAt } from "./supply-graph";

const FEATURE_KEY = "orders.auto_confirm";

export type AutoConfirmBlock =
  | "owner_off"          // flag, access, registry status or the owner's own switch
  | "not_pending"
  | "prepay"
  | "receipts_off"
  | "item_not_in_stock"
  | "item_not_fresh"
  | "item_no_price"
  | "buyer_no_email"
  | "buyer_email_blocked"
  | "no_daily_cap"
  | "daily_cap_reached"
  | "read_error";

export type AutoConfirmDecision =
  | { confirm: true }
  | { confirm: false; block: AutoConfirmBlock; /** the {grunn} phrase for the producer's e-mail; null = no line */ reason: string | null };

/** The {grunn} phrases (Norwegian). A block without one gives no line. */
export function autoConfirmReasonText(block: AutoConfirmBlock): string | null {
  switch (block) {
    case "receipts_off": return "kunden ikke kan få bekreftelsen på e-post ennå";
    case "item_not_in_stock": return "en vare i bestillingen ikke er merket som på lager";
    case "item_not_fresh": return `du ikke har bekreftet lagerstatusen for alle varene de siste ${getSupplyGraphStaleDays()} dagene`;
    case "item_no_price": return "en vare i bestillingen mangler pris";
    case "buyer_no_email": return "kunden ikke har oppgitt en gyldig e-postadresse";
    case "buyer_email_blocked": return "vi ikke kan sende e-post til kunden";
    case "no_daily_cap": return "du ikke har satt en grense for nye bestillinger per dag";
    case "daily_cap_reached": return "du har fått flere bestillinger i dag enn grensen du har satt";
    default: return null;
  }
}

interface DecisionOptions { db?: any; now?: Date; env?: NodeJS.ProcessEnv }

/** The entry is live and the owner, who has «Mine valg», has it on. Throws on a read error. */
export function ownerHasAutoConfirmOn(agentId: string, db: any, env: NodeJS.ProcessEnv): boolean {
  if (!ownerFeatureAccess("mine_valg", "rfb", agentId, env).allowed) return false;
  if (ownerFeatureStatus(getOwnerFeature(FEATURE_KEY), env) !== "live") return false;
  return featureValue("rfb", agentId, FEATURE_KEY, { db, env }) === true;
}

/** One order line or cart line with its product row; product_id null = no such product of this producer. */
interface AutoConfirmLine {
  price: number | null; product_id: string | null; availability: string | null; source: string | null; confirmed_at: string | null;
}

/** The conditions on the lines: stated in stock by the producer, recently confirmed, with a price. */
function lineBlock(lines: AutoConfirmLine[], now: Date): AutoConfirmBlock | null {
  if (lines.some((l) => l.product_id === null || l.availability !== "in_stock")) return "item_not_in_stock";
  const fresh = (l: AutoConfirmLine): boolean => {
    const until = producerStockExpiresAt(l.confirmed_at);
    return isProducerStatedSource(l.source) && until !== null && now.getTime() <= until.getTime();
  };
  if (!lines.every(fresh)) return "item_not_fresh";
  // A price of 0 is no price to bind a buyer to.
  if (lines.some((l) => typeof l.price !== "number" || !(l.price > 0))) return "item_no_price";
  return null;
}

/** Today's orders that count against the owner's own daily cap. */
function activeOrdersToday(agentId: string, db: any, now: Date): number {
  const today = db.prepare("SELECT status FROM orders WHERE agent_id = ? AND created_at >= ?")
    .all(agentId, osloDayStartUtc(now)) as Array<{ status: string }>;
  return today.filter((r) => !OWNER_CAP_FREE_STATUSES.has(r.status)).length;
}

/** Throws on a read error (decideAutoConfirm turns that into a «no»). */
function firstBlock(orderId: string, db: any, now: Date, env: NodeJS.ProcessEnv): AutoConfirmBlock | null {
  const o = db.prepare(
    "SELECT agent_id, status, buyer_email, contact_consent_at FROM orders WHERE id = ?",
  ).get(orderId) as { agent_id: string; status: string; buyer_email: string | null; contact_consent_at: string | null } | undefined;
  if (!o) return "not_pending";
  if (!ownerHasAutoConfirmOn(o.agent_id, db, env)) return "owner_off";
  if (o.status !== "pending") return "not_pending";

  // 'prepay' or an unreadable mode: never automatic.
  const mode = orderPaymentMode(db, orderId);
  if (mode !== null && mode !== "at_pickup") return "prepay";
  if (canProducerTakePrepayment(db, o.agent_id, env)) return "prepay";
  if (!isBuyerReceiptsEnabled(env)) return "receipts_off";

  const lines = db.prepare(`
    SELECT oi.unit_price_snapshot AS price, p.id AS product_id, p.availability AS availability,
           p.availability_source AS source, p.availability_updated_at AS confirmed_at
    FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id AND p.agent_id = ?
    WHERE oi.order_id = ?
  `).all(o.agent_id, orderId) as AutoConfirmLine[];
  if (lines.length === 0) return "read_error";
  const line = lineBlock(lines, now);
  if (line) return line;

  const email = o.contact_consent_at ? plausibleEmail(o.buyer_email) : null;
  if (!email) return "buyer_no_email";
  // isBlocked() lets through on a read error; here an unreadable list means «no».
  getDb().prepare("SELECT 1 FROM agent_blocklist LIMIT 1").get();
  if (isBlocked({ email }).blocked) return "buyer_email_blocked";

  const cap = ownerDailyCapFor(o.agent_id, { db, env });
  if (cap === null) return "no_daily_cap";
  // The order is already written and counts itself, hence «over», not «reached».
  if (activeOrdersToday(o.agent_id, db, now) > cap) return "daily_cap_reached";
  return null;
}

/** May this order be confirmed automatically? Read-only; never throws. */
export function decideAutoConfirm(orderId: string, opts: DecisionOptions = {}): AutoConfirmDecision {
  const env = opts.env ?? process.env;
  if (!isOrderAutoConfirmEnabled(env)) return { confirm: false, block: "owner_off", reason: null };
  try {
    const block = firstBlock(orderId, opts.db ?? cartServiceDb(), opts.now ?? new Date(), env);
    return block === null ? { confirm: true } : { confirm: false, block, reason: autoConfirmReasonText(block) };
  } catch (err) {
    console.error(`[order-auto-confirm] decision failed order=${orderId}:`, (err as any)?.message ?? "error");
    return { confirm: false, block: "read_error", reason: null };
  }
}

/**
 * T18b-2: would an order for these lines be confirmed right away? Asked before
 * the order exists, so the buyer can be told that sending it is binding. The
 * same conditions as firstBlock(), with these differences:
 *   - the producer must take real orders at all, and must not take prepayment
 *     (a prepay order is never confirmed automatically);
 *   - there must be room for one more order under the owner's daily cap;
 *   - the buyer's e-mail address is not known yet and is not asked about.
 * An answer, not a promise: submit decides again. Read-only; never throws
 * (any error = false). With the flag off nothing is read.
 */
export function autoConfirmOffered(
  agentId: string,
  lines: ReadonlyArray<{ product_id: string | null; price: number | null }>,
  opts: DecisionOptions = {},
): boolean {
  const env = opts.env ?? process.env;
  if (!isOrderAutoConfirmEnabled(env) || lines.length === 0) return false;
  try {
    const db = opts.db ?? cartServiceDb();
    const now = opts.now ?? new Date();
    if (!ownerHasAutoConfirmOn(agentId, db, env) || !isBuyerReceiptsEnabled(env)) return false;
    const read = db.prepare(`
      SELECT id AS product_id, availability, availability_source AS source, availability_updated_at AS confirmed_at
      FROM products WHERE id = ? AND agent_id = ?
    `);
    const rows = lines.map((l): AutoConfirmLine => {
      const r = l.product_id === null ? undefined : read.get(l.product_id, agentId) as Omit<AutoConfirmLine, "price"> | undefined;
      return { product_id: null, availability: null, source: null, confirmed_at: null, ...r, price: l.price };
    });
    if (lineBlock(rows, now) !== null) return false;
    const cap = ownerDailyCapFor(agentId, { db, env });
    if (cap === null || activeOrdersToday(agentId, db, now) >= cap) return false;
    return isEligibleForRealOrder(agentId, db) && !canProducerTakePrepayment(db, agentId, env);
  } catch (err) {
    console.error(`[order-auto-confirm] notice lookup failed agent=${agentId}:`, (err as any)?.message ?? "error");
    return false;
  }
}

/** T18b-2: what the buyer is told before submitting («{produsent}» is the producer's name). */
export const AUTO_CONFIRM_BUYER_NOTICE: Record<"no" | "en", string> = {
  no: "{produsent} bekrefter bestillinger med en gang. Bestillingen er bindende når du sender den.",
  en: "{produsent} confirms orders right away. The order is binding when you send it.",
};

/** T18b-2: the additive fields of an offer or a cart group. */
export interface AutoConfirmNotice {
  /** Present (true) when an order for this is confirmed right away and is binding when sent. */
  auto_confirm?: true;
  /** The buyer's text for it (bokmål). */
  auto_confirm_note?: string;
}

/** The fields for these lines, or {} (then the answer is as before). */
export function autoConfirmNotice(
  agentId: string,
  producerName: string,
  lines: ReadonlyArray<{ product_id: string | null; price: number | null }>,
  opts: DecisionOptions = {},
): AutoConfirmNotice {
  if (!autoConfirmOffered(agentId, lines, opts)) return {};
  return { auto_confirm: true, auto_confirm_note: AUTO_CONFIRM_BUYER_NOTICE.no.split("{produsent}").join(producerName) };
}

/** T18b-2: the offers with the fields on those they hold for; the same array while the flag is off. */
export function withAutoConfirmNotices<T extends { product_id: string | null; price_nok: number | null; producer: { agent_id: string; name: string } }>(
  offers: T[],
  opts: DecisionOptions = {},
): Array<T & AutoConfirmNotice> {
  if (!isOrderAutoConfirmEnabled(opts.env ?? process.env)) return offers;
  return offers.map((o) => {
    const notice = autoConfirmNotice(o.producer.agent_id, o.producer.name, [{ product_id: o.product_id, price: o.price_nok }], opts);
    if (!notice.auto_confirm) return o;
    const { producer, ...rest } = o;
    return { ...rest, ...notice, producer } as unknown as T & AutoConfirmNotice;
  });
}

export interface AutoConfirmOutcome {
  /** True only when the row, read back, is confirmed with confirm_source 'auto'. */
  confirmed: boolean;
  /** The {grunn} phrase for the ordinary order e-mail; null = no line. */
  reason: string | null;
}

/**
 * submitCart(), right after its transaction: decide, and confirm. Without a
 * payment step applyOrderAction() writes the transition before its first
 * await, so the row is final when it returns its promise; the outcome is read
 * from the row, never assumed. Never throws.
 */
export function autoConfirmNewOrder(orderId: string, opts: DecisionOptions = {}): AutoConfirmOutcome {
  const env = opts.env ?? process.env;
  const decision = decideAutoConfirm(orderId, { ...opts, env });
  if (!decision.confirm) return { confirmed: false, reason: decision.reason };
  try {
    void applyOrderAction(
      orderId, "auto_confirm",
      { role: "system", channel: "system_job", ref: "submit" },
      { idempotencyKey: `auto_confirm:${orderId}`, now: opts.now, env },
    ).then(
      (r) => { if (!r.success) console.error(`[order-auto-confirm] not confirmed order=${orderId}: ${r.error}`); },
      (err) => { console.error(`[order-auto-confirm] action failed order=${orderId}:`, (err as any)?.message ?? "error"); },
    );
    const row = (opts.db ?? cartServiceDb()).prepare("SELECT status, confirm_source FROM orders WHERE id = ?").get(orderId) as
      { status: string; confirm_source: string | null } | undefined;
    return { confirmed: row?.status === "confirmed" && row.confirm_source === "auto", reason: null };
  } catch (err) {
    console.error(`[order-auto-confirm] failed order=${orderId}:`, (err as any)?.message ?? "error");
    return { confirmed: false, reason: null };
  }
}
