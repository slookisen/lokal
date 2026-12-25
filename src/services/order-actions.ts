/**
 * Order-action layer — Fase A1 of dev-request
 * 2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent.
 *
 * ONE function every channel uses to act on an order:
 *
 *   applyOrderAction(orderId, action, actor: { role, channel, ref }, opts)
 *
 * Channels today: the producer page (/produsent/ordre/:token), the admin
 * lifecycle routes and the follow-ups job (order-followups.ts). «Mine ordrer»,
 * MCP and A2A will call the same function later (Fase A2/B — not built here).
 *
 *   seller : confirm (optional pickup time), decline, no_show, buyer_cancelled,
 *            cannot_deliver — plus the existing page buttons «Hentet»
 *            (complete) and the legacy «Klar for henting» (mark_ready).
 *   buyer  : withdraw (pending), cancel (after confirmation), picked_up,
 *            message — the buyer channels are MCP (lokal_order_cancel /
 *            lokal_order_picked_up) and the order card /ordre/:id (Fase B1,
 *            buyer-order-actions.ts); `message` is answered 501 until Fase B2.
 *   system : auto_confirm (T18a, a new order of a producer who has chosen it;
 *            order-auto-confirm.ts), auto_complete, producer_no_response (only for an order whose
 *            producer e-mail was sent, notify_sent_at), payment_expired.
 *   admin  : everything except auto_confirm (an admin uses confirm).
 *
 * What happens on a successful action:
 *   1. cart-service.transitionOrder() writes the status change and ONE
 *      order_events row with actor_role + channel (+ the idempotency key) in
 *      one transaction; completed orders get orders.completion_source.
 *   2. The existing payment step (payment-service.onOrderTransitioned) runs
 *      when the caller passes a payments client — unchanged money rules
 *      (confirm → capture, decline/cancel → release/refund, no_show → kept).
 *      The automatic close never gets a payment step: it moves no money.
 *   3. The existing buyer receipt (ORDER_BUYER_RECEIPTS_ENABLED) for
 *      confirmed / declined / cancelled — fire-and-forget.
 *
 * Idempotency: a repeated idempotencyKey on the same order returns the stored
 * transition (replayed: true) without a new transition, payment step or
 * receipt. Failed attempts store nothing, so they can be retried.
 *
 * Conflict: a buyer «picked_up» on an order the seller already recorded as a
 * no-show, or a seller «no_show» on an order the buyer already reported as
 * picked up, within ORDER_AUTOCOMPLETE_GRACE_HOURS — is NOT decided
 * automatically: no status change, an admin alert, 409 with conflict: true.
 */

import {
  transitionOrder,
  orderPaymentMode,
  PAYMENT_MODE_UNKNOWN,
  IDEMPOTENCY_KEY_TAKEN,
  cartServiceDb,
  type OrderActorRole,
  type OrderCompletionSource,
} from "./cart-service";
import { isPaymentsLifecycleActive, onOrderTransitioned, type OrderPaymentEffect } from "./payment-service";
import type { PaymentsStripeClient } from "./payment-provider";
import { markOrderItemsSoldOut, refreshStockConfirmationForOrder, soldOutIdsFromBody, stockSoftExpiryActiveFor } from "./stock-soft-expiry";
import { ownerFeatureAccess } from "../owner-features/feature-tiers";
import { sendBuyerOrderReceipt, type ReceiptEvent } from "./order-receipt-service";
import { sendAdminOrderAlert, sendProducerBuyerCancelNotice } from "./order-notify-service";
import {
  autoCompleteDueMs,
  isOrderAutoConfirmEnabled,
  isOrderAutocompleteEnabled,
  noShowEarliestMs,
  normalizePickupTime,
  orderAutocompleteGraceHours,
  parseOrderTimestamp,
} from "./order-lifecycle";

let _actionsTestDb: any = null;
export function __setOrderActionsTestDb(db: any): void { _actionsTestDb = db; }

export type OrderAction =
  // seller
  | "confirm" | "decline" | "no_show" | "buyer_cancelled" | "cannot_deliver" | "complete" | "mark_ready"
  // buyer
  | "withdraw" | "cancel" | "picked_up" | "message"
  // system
  | "auto_confirm" | "auto_complete" | "producer_no_response" | "payment_expired";

export type OrderChannel = "producer_page" | "owner_portal" | "admin" | "system_job" | "mcp" | "a2a" | "web";

/** T12: orders.cancel_detail values. */
export type OrderCancelDetail = "sold_out" | "cannot_deliver";
export const ORDER_CANCEL_DETAILS: ReadonlySet<string> = new Set<OrderCancelDetail>(["sold_out", "cannot_deliver"]);

export interface OrderActor {
  role: OrderActorRole;
  channel: OrderChannel;
  /** Free-form reference for logs (job name, admin, token prefix). Never personal data. */
  ref?: string | null;
}

export interface OrderActionOptions {
  idempotencyKey?: string | null;
  /** confirm only: the pickup time (ISO, or datetime-local in Oslo time). */
  pickupTime?: string | null;
  /** Free-text reason for logs; the stored cancel_reason comes from the action. */
  reason?: string | null;
  /**
   * B2b-1 «Utsolgt», decline by the seller only: the order's products to set
   * 'out_of_stock' (empty = none, a plain decline). Ignored unless the soft-expiry
   * rule is active for the producer (stock-soft-expiry.ts).
   */
  soldOut?: { productIds?: readonly string[] | null } | null;
  /**
   * T12 (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 6), the
   * seller's `cannot_deliver` only: why the order is cancelled, stored in
   * orders.cancel_detail in the same write. With 'sold_out' the seller may
   * also pass `soldOut` (the items are set out of stock, as «Avslå – utsolgt»).
   */
  cancelDetail?: OrderCancelDetail | null;
  /** The payment step's Stripe client; null/absent = no payment step (payments off, system jobs). */
  payments?: PaymentsStripeClient | null;
  /** Injectable clock and env (tests). */
  now?: Date;
  env?: NodeJS.ProcessEnv;
}

export type OrderActionResult =
  | {
      success: true;
      order_id: string;
      action: OrderAction;
      status: string;
      replayed: boolean;
      payment_effect: OrderPaymentEffect;
    }
  | { success: false; status: number; error: string; conflict?: boolean };

interface ActionSpec {
  from: string[];
  to: string;
  cancelReason?: string;
  /** completion source; "actor" = from the actor's role (seller/admin). */
  completion?: OrderCompletionSource | "actor";
  /** T18a: stored in orders.confirm_source. */
  confirmSource?: "auto";
  /** A cancellation that may involve a captured prepayment (F5 gate). */
  cancelGate?: boolean;
}

// `ready` is the legacy «Klar for henting» status — handled like `confirmed`.
const OPEN_CONFIRMED = ["confirmed", "ready"];

const ACTION_SPECS: Record<Exclude<OrderAction, "message">, ActionSpec> = {
  confirm:              { from: ["pending"], to: "confirmed" },
  decline:              { from: ["pending"], to: "declined" },
  no_show:              { from: OPEN_CONFIRMED, to: "cancelled", cancelReason: "no_show" },
  buyer_cancelled:      { from: ["pending", ...OPEN_CONFIRMED], to: "cancelled", cancelReason: "buyer_cancelled", cancelGate: true },
  cannot_deliver:       { from: OPEN_CONFIRMED, to: "cancelled", cancelReason: "producer_cancelled", cancelGate: true },
  complete:             { from: OPEN_CONFIRMED, to: "completed", completion: "actor" },
  mark_ready:           { from: ["confirmed"], to: "ready" },
  withdraw:             { from: ["pending"], to: "cancelled", cancelReason: "buyer_cancelled", cancelGate: true },
  cancel:               { from: OPEN_CONFIRMED, to: "cancelled", cancelReason: "buyer_cancelled", cancelGate: true },
  picked_up:            { from: OPEN_CONFIRMED, to: "completed", completion: "buyer" },
  auto_confirm:         { from: ["pending"], to: "confirmed", confirmSource: "auto" },
  auto_complete:        { from: OPEN_CONFIRMED, to: "completed", completion: "auto" },
  producer_no_response: { from: ["pending"], to: "cancelled", cancelReason: "producer_no_response" },
  payment_expired:      { from: ["pending"], to: "cancelled", cancelReason: "payment_expired" },
};

export const ACTIONS_BY_ROLE: Record<OrderActorRole, ReadonlySet<OrderAction>> = {
  seller: new Set<OrderAction>(["confirm", "decline", "no_show", "buyer_cancelled", "cannot_deliver", "complete", "mark_ready"]),
  buyer:  new Set<OrderAction>(["withdraw", "cancel", "picked_up", "message"]),
  system: new Set<OrderAction>(["auto_confirm", "auto_complete", "producer_no_response", "payment_expired"]),
  admin:  new Set<OrderAction>([
    "confirm", "decline", "no_show", "buyer_cancelled", "cannot_deliver", "complete", "mark_ready",
    "withdraw", "cancel", "picked_up", "message", "auto_complete", "producer_no_response", "payment_expired",
  ]),
};

export function isOrderAction(a: string): a is OrderAction {
  return a === "message" || Object.prototype.hasOwnProperty.call(ACTION_SPECS, a);
}

/**
 * F5 / skive 1b (S6), moved here from the producer page so every channel shares
 * it: a cancellation of an order that is (or may be) a prepay order only while
 * the payment lifecycle is on, as a captured payment must be refunded.
 */
export function cancelActionsEnabled(paymentMode: string | null | undefined): boolean {
  const mayBePrepay = paymentMode === "prepay" || paymentMode === PAYMENT_MODE_UNKNOWN;
  return !mayBePrepay || isPaymentsLifecycleActive();
}

const IDEM_KEY_RE = /^[A-Za-z0-9:_.-]{1,128}$/;

function legacyActor(role: OrderActorRole): string {
  return role === "seller" ? "producer" : role;
}

function receiptEventFor(toStatus: string): ReceiptEvent | null {
  return toStatus === "confirmed" || toStatus === "declined" || toStatus === "cancelled" ? toStatus : null;
}

/** The time the order was confirmed (first order_events row into 'confirmed'), else updated_at. */
export function orderConfirmedAt(db: any, orderId: string): string | null {
  const r = db.prepare(`
    SELECT COALESCE(
      (SELECT MIN(e.created_at) FROM order_events e WHERE e.order_id = o.id AND e.to_status = 'confirmed'),
      o.updated_at) AS confirmed_at
    FROM orders o WHERE o.id = ?
  `).get(orderId) as { confirmed_at: string | null } | undefined;
  return r?.confirmed_at ?? null;
}

export async function applyOrderAction(
  orderId: string,
  action: string,
  actor: OrderActor,
  opts: OrderActionOptions = {},
): Promise<OrderActionResult> {
  // Same DB as transitionOrder writes to (cart-service's pin, else getDb()).
  const db = _actionsTestDb ?? cartServiceDb();
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;

  if (!isOrderAction(action)) return { success: false, status: 400, error: `Unknown order action '${action}'` };
  const allowedForRole = ACTIONS_BY_ROLE[actor.role];
  if (!allowedForRole || !allowedForRole.has(action)) {
    return { success: false, status: 403, error: `Action '${action}' is not allowed for role '${actor.role}'` };
  }

  const idemKey = opts.idempotencyKey != null && String(opts.idempotencyKey) !== "" ? String(opts.idempotencyKey) : null;
  if (idemKey !== null && !IDEM_KEY_RE.test(idemKey)) {
    return { success: false, status: 400, error: "idempotencyKey must be 1–128 characters [A-Za-z0-9:_.-]" };
  }

  const order = db.prepare(`
    SELECT id, agent_id, status, cancel_reason, completion_source, pickup_time, notify_sent_at, updated_at
    FROM orders WHERE id = ?
  `).get(orderId) as
    | {
        id: string; agent_id: string; status: string; cancel_reason: string | null; completion_source: string | null;
        pickup_time: string | null; notify_sent_at: string | null; updated_at: string;
      }
    | undefined;
  if (!order) return { success: false, status: 404, error: "Order not found" };

  if (action === "message") {
    return { success: false, status: 501, error: "Order messages are not available yet" };
  }
  const spec = ACTION_SPECS[action];

  // AC5: the same key + the same action on the same order → the stored
  // transition, no new one. The same key with a DIFFERENT action is a key
  // collision (S9): 409, never a silent «success».
  if (idemKey !== null) {
    const replay = findReplay(db, orderId, idemKey, action, actor.role);
    if (replay) return replay;
  }

  // Conflict (AC2): buyer and seller contradict each other within the grace
  // window. Never decided automatically: admin alert, no status change.
  const conflict = detectConflict(action, actor.role, order, now, env);
  if (conflict) {
    console.error(`[order-actions] CONFLICT order=${orderId} action=${action} role=${actor.role} status=${order.status}`);
    void sendAdminOrderAlert(
      `Motstrid på ordre ${orderId.slice(0, 8)}: ${conflict.short}`,
      `Ordre ${orderId} (produsent ${order.agent_id}): ${conflict.detail} ` +
        `Plattformen avgjør ikke dette automatisk, og ordrestatusen er uendret (${order.status}). ` +
        `Kanal: ${actor.channel}. Avklar med kjøper og produsent, og rett ordren manuelt ved behov.`,
    ).catch(() => { /* never fails the action */ });
    return { success: false, status: 409, error: conflict.short, conflict: true };
  }

  if (!spec.from.includes(order.status)) {
    return {
      success: false,
      status: 409,
      error: `Action '${action}' is not possible for an order in '${order.status}'`,
    };
  }

  // S2: «Kunden kom ikke» only once the pickup time has passed (without a
  // pickup time: confirmation + ORDER_NO_SHOW_MIN_HOURS). Admin may correct anytime.
  if (action === "no_show" && actor.role !== "admin") {
    const earliest = noShowEarliestMs({ pickup_time: order.pickup_time, confirmed_at: orderConfirmedAt(db, orderId) }, env);
    if (earliest !== null && now.getTime() < earliest) {
      return { success: false, status: 409, error: "no_show is only possible after the pickup time" };
    }
  }

  if (spec.cancelGate) {
    let mode: string | null;
    try { mode = orderPaymentMode(db, orderId); } catch { mode = PAYMENT_MODE_UNKNOWN; }
    if (!cancelActionsEnabled(mode)) {
      return { success: false, status: 409, error: "cancellation of a prepay order requires PAYMENTS_ENABLED=1 or drain" };
    }
  }

  if (action === "producer_no_response" && !order.notify_sent_at) {
    // Skive 1b (B1): an order the producer never received is never «not answered».
    return { success: false, status: 409, error: "producer_no_response needs an order whose producer e-mail was sent" };
  }

  if (action === "auto_confirm") {
    // T18a: the conditions are decided by order-auto-confirm.ts; the switch
    // and «never a prepay order» hold whoever calls.
    if (!isOrderAutoConfirmEnabled(env)) {
      return { success: false, status: 409, error: "automatic confirmation is off (ORDER_AUTO_CONFIRM_ENABLED)" };
    }
    const mode = orderPaymentMode(db, orderId);
    if (mode !== null && mode !== "at_pickup") {
      return { success: false, status: 409, error: "a prepay order is never confirmed automatically" };
    }
  }

  if (action === "auto_complete") {
    if (!isOrderAutocompleteEnabled(env)) {
      return { success: false, status: 409, error: "automatic close is off (ORDER_AUTOCOMPLETE_ENABLED)" };
    }
    const due = autoCompleteDueMs({ pickup_time: order.pickup_time, confirmed_at: orderConfirmedAt(db, orderId) }, env);
    if (due === null || now.getTime() < due) {
      return { success: false, status: 409, error: "the order is not due for the automatic close yet" };
    }
  }

  const cancelDetail = opts.cancelDetail ?? null;
  if (cancelDetail !== null) {
    if (action !== "cannot_deliver") return { success: false, status: 400, error: "cancelDetail is only accepted with cannot_deliver" };
    if (!ORDER_CANCEL_DETAILS.has(cancelDetail)) return { success: false, status: 400, error: "cancelDetail must be sold_out or cannot_deliver" };
  }
  if (opts.soldOut && action === "cannot_deliver" && cancelDetail !== "sold_out") {
    return { success: false, status: 400, error: "soldOut with cannot_deliver needs cancelDetail sold_out" };
  }

  let pickupTime: string | null = null;
  if (opts.pickupTime != null && String(opts.pickupTime).trim() !== "") {
    if (action !== "confirm") return { success: false, status: 400, error: "pickupTime is only accepted with confirm" };
    const norm = normalizePickupTime(opts.pickupTime, now);
    if (norm === "invalid") return { success: false, status: 400, error: "pickupTime is not a valid time" };
    pickupTime = norm;
  }

  const completionSource: OrderCompletionSource | null =
    spec.completion === "actor" ? (actor.role === "admin" ? "admin" : actor.role === "buyer" ? "buyer" : "seller")
    : spec.completion ?? null;

  const t = transitionOrder(orderId, spec.to, {
    actor: legacyActor(actor.role),
    actorRole: actor.role,
    channel: actor.channel,
    cancelReason: spec.cancelReason ?? null,
    idempotencyKey: idemKey,
    completionSource,
    confirmSource: spec.confirmSource ?? null,
    pickupTime,
    // Tekstpakke C punkt 10: «Avslå – utsolgt» (a seller's decline with the
    // sold-out choice) stores 'sold_out' on the declined order, so the
    // decline receipt can say why. A plain decline stores nothing.
    cancelDetail: action === "decline" && actor.role === "seller" && opts.soldOut ? "sold_out" : cancelDetail,
  });
  if (!t.success) {
    if (idemKey !== null && t.error === IDEMPOTENCY_KEY_TAKEN) {
      const replay = findReplay(db, orderId, idemKey, action, actor.role);
      if (replay) return replay;
      return { success: false, status: 409, error: IDEM_KEY_CONFLICT };
    }
    return t;
  }
  console.log(
    `[order-actions] order=${orderId} action=${action} role=${actor.role} channel=${actor.channel}` +
    `${actor.ref ? ` ref=${actor.ref}` : ""} ${order.status}→${spec.to}`,
  );

  // B2b-1 (soft stock expiry): the producer's confirmation of the order
  // confirms the stock of its producer_dashboard items; «Utsolgt» sets the
  // chosen items to out of stock — on a decline, and (T12) on «Varen er
  // utsolgt» (cannot_deliver with cancelDetail sold_out). Only with the rule
  // active for the producer; never fails the action.
  const soldOutWrite = (action === "decline" || (action === "cannot_deliver" && cancelDetail === "sold_out")) && !!opts.soldOut;
  if (actor.role === "seller" && (action === "confirm" || soldOutWrite) && stockSoftExpiryActiveFor(order.agent_id, env)) {
    try {
      if (action === "confirm") refreshStockConfirmationForOrder(db, orderId, order.agent_id, now);
      else markOrderItemsSoldOut(db, orderId, order.agent_id, opts.soldOut?.productIds ?? null, now, action === "decline" ? "declined" : "cancelled");
    } catch (err) {
      console.error(`[order-actions] B2b-1 stock write failed order=${orderId} action=${action}:`, err instanceof Error ? err.message : "error");
    }
  }

  // Payment step (unchanged rules). The automatic close moves no money.
  let payment_effect: OrderPaymentEffect = "none";
  if (opts.payments && action !== "auto_complete") {
    payment_effect = await onOrderTransitioned({
      db, stripe: opts.payments, orderId, toStatus: spec.to, cancelReason: spec.cancelReason ?? null,
    });
  }

  const receipt = receiptEventFor(spec.to);
  if (receipt) void sendBuyerOrderReceipt(orderId, receipt).catch(() => { /* never fails the action */ });
  // Fase B1: the buyer's own withdraw / cancel (MCP, order card) is told to
  // the producer by e-mail. Not for a replay (returned above) or an admin.
  if (actor.role === "buyer" && (action === "withdraw" || action === "cancel")) {
    void sendProducerBuyerCancelNotice(orderId, action).catch(() => { /* never fails the action */ });
  }

  return { success: true, order_id: orderId, action, status: spec.to, replayed: false, payment_effect };
}

// ─── T12: the seller's form actions behind the owner-features allowlist ─────

/**
 * T12 (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 6): the
 * cancellation component's posted `action` → the shared layer's action, for
 * the three order pages («Mine ordrer», the compact page from the e-mail and
 * the old order page). No new transitions: «Varen er utsolgt» and «Jeg kan
 * ikke levere likevel» are `cannot_deliver` with orders.cancel_detail;
 * «Avslå – utsolgt» is `decline` with the sold-out write. The sold-out write
 * keeps B2b-1's gate (stockSoftExpiryActiveFor): with the rule off,
 * «Avslå – utsolgt» stays an unknown action and «Varen er utsolgt» cancels
 * without touching the items. null = not a T12 action. The caller checks
 * the allowlist (t12OrderActionsActive) first.
 */
export function t12SellerActionFrom(body: Record<string, unknown>, agentId: string, env: NodeJS.ProcessEnv = process.env): {
  action: OrderAction;
  soldOut: { productIds: string[] } | null;
  cancelDetail: OrderCancelDetail | null;
} | null {
  const raw = String(body["action"] ?? "");
  switch (raw) {
    case "confirm":
    case "decline":
    case "complete":
    case "no_show":
    case "buyer_cancelled":
      return { action: raw, soldOut: null, cancelDetail: null };
    case "decline_sold_out":
      return stockSoftExpiryActiveFor(agentId, env)
        ? { action: "decline", soldOut: { productIds: soldOutIdsFromBody(body["sold_out"]) }, cancelDetail: null }
        : null;
    case "cancel_sold_out":
      return {
        action: "cannot_deliver",
        soldOut: stockSoftExpiryActiveFor(agentId, env) ? { productIds: soldOutIdsFromBody(body["sold_out"]) } : null,
        cancelDetail: "sold_out",
      };
    case "cancel_cannot_deliver":
      return { action: "cannot_deliver", soldOut: null, cancelDetail: "cannot_deliver" };
    default:
      return null;
  }
}

/** T12: the cancellation component and its actions only for a producer on OWNER_FEATURES_ALLOWED_SUBJECTS. */
export function t12OrderActionsActive(agentId: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!agentId) return false;
  try { return ownerFeatureAccess("orders", "rfb", agentId, env).allowed; } catch { return false; }
}

const IDEM_KEY_CONFLICT = "idempotencyKey was already used for a different action on this order";

/**
 * The stored transition for (order, key), or null when the key is unused.
 * A key that was used for a different action (other target status, cancel
 * reason or completion source) is a 409 collision, not a replay.
 */
function findReplay(db: any, orderId: string, key: string, action: Exclude<OrderAction, "message">, role: OrderActorRole): OrderActionResult | null {
  const ev = db.prepare(
    "SELECT to_status FROM order_events WHERE order_id = ? AND idempotency_key = ? ORDER BY created_at, rowid LIMIT 1",
  ).get(orderId, key) as { to_status: string } | undefined;
  if (!ev) return null;
  const spec = ACTION_SPECS[action];
  let same = ev.to_status === spec.to;
  if (same && (spec.to === "cancelled" || spec.to === "completed")) {
    const o = db.prepare("SELECT cancel_reason, completion_source FROM orders WHERE id = ?")
      .get(orderId) as { cancel_reason: string | null; completion_source: string | null } | undefined;
    if (spec.to === "cancelled") same = (o?.cancel_reason ?? null) === (spec.cancelReason ?? null);
    else {
      const expected = spec.completion === "actor" ? (role === "admin" ? "admin" : role === "buyer" ? "buyer" : "seller") : spec.completion ?? null;
      same = (o?.completion_source ?? null) === expected;
    }
  }
  if (!same) return { success: false, status: 409, error: IDEM_KEY_CONFLICT };
  return { success: true, order_id: orderId, action, status: ev.to_status, replayed: true, payment_effect: "none" };
}

function detectConflict(
  action: OrderAction,
  role: OrderActorRole,
  order: { status: string; cancel_reason: string | null; completion_source: string | null; updated_at: string },
  now: Date,
  env: NodeJS.ProcessEnv,
): { short: string; detail: string } | null {
  if (role === "admin") return null; // admin resolves; plain rules apply
  const closedMs = parseOrderTimestamp(order.updated_at);
  if (!Number.isFinite(closedMs)) return null;
  const withinGrace = now.getTime() - closedMs <= orderAutocompleteGraceHours(env) * 3600_000;
  if (!withinGrace) return null;
  if (action === "no_show" && order.status === "completed" && order.completion_source === "buyer") {
    return {
      short: "kjøperen har meldt henting, produsenten melder «kom ikke»",
      detail: "Kjøperen har meldt at varene er hentet, men produsenten vil registrere at kunden ikke kom.",
    };
  }
  if (action === "picked_up" && order.status === "cancelled" && order.cancel_reason === "no_show") {
    return {
      short: "produsenten har meldt «kom ikke», kjøperen melder henting",
      detail: "Produsenten har registrert at kunden ikke kom, men kjøperen melder at varene er hentet.",
    };
  }
  return null;
}
