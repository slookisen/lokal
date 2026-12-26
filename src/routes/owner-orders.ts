/**
 * «Mine ordrer» routes (Fase A2 of dev-request 2026-10-21-rfb-mine-ordrer-ett-
 * klikk-og-kjoperagent).
 *
 *   GET  /eier/:agentId/ordrer              owner session; three tabs
 *   POST /eier/:agentId/ordrer/:orderId     owner session; one action, PRG back to the row
 *   GET  /produsent/ordre/:token/kompakt    per-order e-mail token; THAT order only
 *   POST /produsent/ordre/:token/kompakt    per-order e-mail token; one action, PRG
 *
 * Auth: the existing owner session (verifyOwnerSession) is only used, never
 * changed. No session → redirect to the login page of that producer; another
 * producer's session → 403. The token path sets no cookie and reads nothing
 * but the one order the token belongs to.
 *
 * Every transition goes through applyOrderAction (Fase A1). Nothing here
 * touches payments rules, eligibility or the MCP/A2A surface.
 */

import express, { Router, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { getDb } from "../database/init";
import { ownerFeatureAccess } from "../owner-features/feature-tiers";
import { verifyOwnerSession, ownerSessionAllows, isVerifiedOwner } from "./owner-portal";
import { ownerDashboardActiveFor, renderOwnerShellStart } from "../owner-ui/shell";
import { ownerActionCounts, ownerItemsPageActiveFor } from "../owner-ui/overview-data";
import { slugify } from "../utils/slug";
import { readOrderNotificationsOptIn } from "../services/order-opt-in";
import {
  isCrossSiteWrite, writeGuardRefusedBody, WRITE_GUARD_REFUSED_TITLE, WRITE_GUARD_CONTACT_RFB,
} from "../middleware/same-origin-write";
import { applyOrderAction, t12OrderActionsActive, t12SellerActionFrom, type OrderAction, type OrderCancelDetail } from "../services/order-actions";
import { autoConfirmGuardFor } from "../services/order-auto-confirm-guard";
import { isOrderMessagesEnabled, postOrderMessage } from "../services/order-messages";
import { soldOutIdsFromBody, stockSoftExpiryActiveFor } from "../services/stock-soft-expiry";
import { isPaymentsLifecycleActive, resolvePaymentsStripeClient } from "../services/payment-service";
import type { PaymentsStripeClient } from "../services/payment-provider";
import {
  countOwnerOrders, listOwnerOrders, getOwnerOrder, getOwnerOrderByToken, parseTab, tabForStatus,
  renderOrdersPage, renderTokenOrderPage, ordersShell, esc, ROW_ANCHOR, messageErrorCode, getOwnerOrderOverview,
} from "./owner-orders-view";

const router = Router();

// Own limiter (a page that people reload and tap through), so this suite of
// routes does not share the 300/15 min counter of the API.
export const ownerOrdersLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: "For mange forespørsler. Prøv igjen om litt.",
});

const SELLER_ACTIONS: Record<string, OrderAction> = Object.assign(Object.create(null), {
  confirm: "confirm",
  decline: "decline",
  no_show: "no_show",
  buyer_cancelled: "buyer_cancelled",
  cannot_deliver: "cannot_deliver",
  // B3: «Hentet» — the same shared-layer action as the producer page's button.
  complete: "complete",
});

/**
 * The posted action. B2b-1: «Avslå – utsolgt» (`decline_sold_out`, with the
 * chosen `sold_out` product ids) is the shared layer's decline plus the
 * sold-out write — only while the soft-expiry rule is active for the producer;
 * otherwise it is an unknown action, as before.
 */
function sellerActionFrom(
  body: Record<string, unknown>, agentId: string,
): { action: OrderAction; soldOut: { productIds: string[] } | null; cancelDetail?: OrderCancelDetail | null } | null {
  // T12: the cancellation component's actions, for a producer on the allowlist
  // (anything else falls through to today's mapping, e.g. a page opened before).
  if (t12OrderActionsActive(agentId)) {
    const t12 = t12SellerActionFrom(body, agentId);
    if (t12) return t12;
  }
  const raw = String(body["action"] || "");
  if (raw === "decline_sold_out" && stockSoftExpiryActiveFor(agentId)) {
    return { action: "decline", soldOut: { productIds: soldOutIdsFromBody(body["sold_out"]) } };
  }
  const action = SELLER_ACTIONS[raw];
  return action ? { action, soldOut: null } : null;
}

/**
 * The PRG error code of a refused action. B3: «Hentet» on an order that is
 * already completed (a second click, another tab, the automatic close) is
 * harmless and gets its own clear message instead of «ugyldig».
 */
function actionErrorCode(action: OrderAction, httpStatus: number, currentStatus: string | null | undefined): string {
  if (action === "complete" && currentStatus === "completed") return "allerede-hentet";
  return httpStatus === 400 ? "hentetid" : "ugyldig";
}

function paymentsClientFor(req: Request): PaymentsStripeClient | null {
  return isPaymentsLifecycleActive()
    ? resolvePaymentsStripeClient(req.app.get("paymentsStripeClient") as PaymentsStripeClient | undefined)
    : null;
}

function param(req: Request, name: string): string {
  const v = (req.params as Record<string, unknown>)[name];
  return Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");
}

function q(req: Request, name: string): string {
  const v = req.query[name];
  return Array.isArray(v) ? String(v[0] ?? "") : typeof v === "string" ? v : "";
}

/**
 * A browser form post from another site is refused — the shared check in
 * src/middleware/same-origin-write.ts. Refused: 403 «Kunne ikke lagre» with a
 * link back to the order.
 */
function refuseCrossSite(req: Request, res: Response, route: string, backHref: string): boolean {
  if (!isCrossSiteWrite(req, route)) return false;
  noStore(res);
  res.status(403).send(ordersShell(WRITE_GUARD_REFUSED_TITLE, writeGuardRefusedBody({
    contact: WRITE_GUARD_CONTACT_RFB, backHref, backLabel: "Tilbake til ordren",
  })));
  return true;
}

function noStore(res: Response): void {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
}

function forbiddenPage(res: Response, loginHref: string, ownershipNotVerified = false): void {
  noStore(res);
  if (ownershipNotVerified) {
    // S1b punkt 5 (OWNER_VERIFIED_OWNER_GATE_ENABLED): session for this
    // agent, but the profile has no verified owner.
    res.status(403).send(ordersShell("Ingen tilgang", `<h1>Eierskapet er ikke bekreftet</h1><p>Bekreft eierskap av profilen først. <a href="/selger">Bekreft eierskap</a>.</p>`));
    return;
  }
  res.status(403).send(ordersShell("Ingen tilgang", `<h1>Ingen tilgang</h1><p>Sesjonen din er knyttet til en annen produsent. <a href="${esc(loginHref)}">Logg inn på nytt</a>.</p>`));
}

function notFoundPage(res: Response): void {
  noStore(res);
  res.status(404).send(ordersShell("Ordre ikke funnet", `<h1>Ordren ble ikke funnet</h1><p>Sjekk at du brukte hele lenken fra e-posten.</p>`));
}

function idemFrom(body: Record<string, unknown>): string | null {
  const v = body["idem"];
  return typeof v === "string" && /^[A-Za-z0-9-]{8,64}$/.test(v) ? `mo:${v}` : null;
}

function pickupFrom(body: Record<string, unknown>, action: OrderAction): string | null {
  return action === "confirm" && typeof body["pickup_time"] === "string" ? (body["pickup_time"] as string) : null;
}

// T6: the shared owner theme only for a subject on OWNER_FEATURES_ALLOWED_SUBJECTS
// (off the list = the page is byte-identical to before).
function ownerThemeFor(agentId: string): boolean {
  try { return ownerFeatureAccess("owner_theme", "rfb", agentId).allowed; } catch { return false; }
}

// Småfeil punkt 4: orders.enabled is off (agents.order_notifications_opt_in != 1). Never throws.
function ordersSwitchedOff(agentId: string): boolean {
  try { return readOrderNotificationsOptIn(getDb(), agentId) === false; } catch { return false; }
}

// ── Owner session: the list ────────────────────────────────────────────────

router.get("/eier/:agentId/ordrer", ownerOrdersLimiter, (req: Request, res: Response) => {
  const agentId = param(req, "agentId");
  try {
    const session = verifyOwnerSession(req);
    if (!session.valid) return res.redirect(302, `/eier/${encodeURIComponent(agentId)}`);
    if (!ownerSessionAllows(agentId, session)) return forbiddenPage(res, `/eier/${encodeURIComponent(agentId)}`, session.agentId === agentId);

    const agent = getDb().prepare("SELECT id, name FROM agents WHERE id = ?").get(agentId) as { id: string; name: string } | undefined;
    if (!agent) return notFoundPage(res);

    const counts = countOwnerOrders(agentId);
    let tab = parseTab(req.query["tab"]);
    if (!tab) tab = counts.venter > 0 ? "venter" : "kommende";
    const orders = listOwnerOrders(agentId, tab);
    noStore(res);
    return res.send(renderOrdersPage({
      agentId, producerName: agent.name, tab, counts, orders,
      openId: q(req, "o") || null, done: q(req, "done"), error: q(req, "error"),
      ownerTheme: ownerThemeFor(agentId),
      // T12: the cancellation component and the overview, allowlisted producers only.
      // Småfeil punkt 4: the overview says when orders are switched off.
      ...(t12OrderActionsActive(agentId)
        ? { t12: { overview: { ...getOwnerOrderOverview(agentId), ordersOff: ordersSwitchedOff(agentId) }, autoConfirmGuard: autoConfirmGuardFor(agentId) } }
        : {}),
      // T15a: the shared owner shell — flag + allowlist + verified owner; absent = page as before.
      // T15c: with the Varer page, the menu's Varer goes there.
      ...(ownerDashboardActiveFor("rfb", agentId, isVerifiedOwner(agentId, session))
        ? { ownerShellHtml: renderOwnerShellStart({
          agentId, current: "ordrer", profileSlug: slugify(String(agent.name || "")), counts: ownerActionCounts(getDb(), agentId),
          ...(ownerItemsPageActiveFor(agentId, true) ? { itemsPage: true } : {}),
          // T15d: the dashboard is active here, so Mer → Statistikk goes to its page.
          statsPage: true,
        }) }
        : {}),
    }));
  } catch (err) {
    console.error("[owner-orders] GET list failed:", err instanceof Error ? err.message : "error");
    noStore(res);
    return res.status(500).send(ordersShell("Feil", `<h1>Noe gikk galt</h1><p>Prøv igjen senere.</p>`));
  }
});

// ── Owner session: one action ──────────────────────────────────────────────

router.post("/eier/:agentId/ordrer/:orderId", ownerOrdersLimiter, express.urlencoded({ extended: false }), async (req: Request, res: Response) => {
  const agentId = param(req, "agentId");
  const orderId = param(req, "orderId");
  const base = `/eier/${encodeURIComponent(agentId)}/ordrer`;
  try {
    const session = verifyOwnerSession(req);
    if (!session.valid) return res.redirect(302, `/eier/${encodeURIComponent(agentId)}`);
    if (!ownerSessionAllows(agentId, session)) return forbiddenPage(res, `/eier/${encodeURIComponent(agentId)}`, session.agentId === agentId);
    if (refuseCrossSite(req, res, "/eier/:agentId/ordrer/:orderId", `${base}?o=${encodeURIComponent(orderId)}#${ROW_ANCHOR(orderId)}`)) return;

    const order = getOwnerOrder(agentId, orderId);
    if (!order) return notFoundPage(res);

    const body = (req.body || {}) as Record<string, unknown>;
    const chosen = sellerActionFrom(body, order.agent_id);
    const back = (tab: string, extra: string) => `${base}?tab=${tab}&o=${encodeURIComponent(orderId)}${extra}#${ROW_ANCHOR(orderId)}`;
    if (!chosen) return res.redirect(303, back(tabForStatus(order.status), "&error=ugyldig"));
    const action = chosen.action;

    const result = await applyOrderAction(
      orderId, action,
      { role: "seller", channel: "owner_portal", ref: `owner:${agentId.slice(0, 8)}` },
      {
        payments: paymentsClientFor(req), idempotencyKey: idemFrom(body), pickupTime: pickupFrom(body, action), soldOut: chosen.soldOut,
        ...(chosen.cancelDetail ? { cancelDetail: chosen.cancelDetail } : {}),
      },
    );
    if (!result.success) {
      const cur = getOwnerOrder(agentId, orderId);
      return res.redirect(303, back(tabForStatus(cur?.status ?? order.status), `&error=${actionErrorCode(action, result.status, cur?.status)}`));
    }
    return res.redirect(303, back(tabForStatus(result.status), `&done=${encodeURIComponent(result.status)}`));
  } catch (err) {
    console.error("[owner-orders] POST action failed:", err instanceof Error ? err.message : "error");
    return res.redirect(303, `${base}?error=feil`);
  }
});

// ── Owner session: a message to the buyer (Fase B2) ────────────────────────
//
// Behind ORDER_MESSAGES_ENABLED (off → 404, the route does not exist). The
// same owner-session checks as the actions above; the order must belong to
// the producer. The buyer is e-mailed (order-messages.ts); the seller never
// sees the buyer's address through this.

const messagesGate = (_req: Request, _res: Response, next: express.NextFunction) => (isOrderMessagesEnabled() ? next() : next("route"));

router.post("/eier/:agentId/ordrer/:orderId/melding", messagesGate, ownerOrdersLimiter, express.urlencoded({ extended: false }), async (req: Request, res: Response) => {
  const agentId = param(req, "agentId");
  const orderId = param(req, "orderId");
  const base = `/eier/${encodeURIComponent(agentId)}/ordrer`;
  try {
    const session = verifyOwnerSession(req);
    if (!session.valid) return res.redirect(302, `/eier/${encodeURIComponent(agentId)}`);
    if (!ownerSessionAllows(agentId, session)) return forbiddenPage(res, `/eier/${encodeURIComponent(agentId)}`, session.agentId === agentId);
    if (refuseCrossSite(req, res, "/eier/:agentId/ordrer/:orderId/melding", `${base}?o=${encodeURIComponent(orderId)}#${ROW_ANCHOR(orderId)}`)) return;

    const order = getOwnerOrder(agentId, orderId);
    if (!order) return notFoundPage(res);

    const body = (req.body || {}) as Record<string, unknown>;
    const idem = typeof body["idem"] === "string" && /^[A-Za-z0-9-]{8,64}$/.test(body["idem"] as string) ? `s:mo:${body["idem"]}` : null;
    const back = (extra: string) => `${base}?tab=${tabForStatus(order.status)}&o=${encodeURIComponent(orderId)}${extra}#${ROW_ANCHOR(orderId)}`;
    const result = await postOrderMessage(order.id, "seller", body["message"], "owner_portal", { idempotencyKey: idem });
    if (!result.success) return res.redirect(303, back(`&error=${messageErrorCode(result)}`));
    return res.redirect(303, back("&done=melding"));
  } catch (err) {
    console.error("[owner-orders] POST message failed:", err instanceof Error ? err.message : "error");
    return res.redirect(303, `${base}?error=feil`);
  }
});

// ── Per-order token (e-mail link): that order only ─────────────────────────

router.get("/produsent/ordre/:token/kompakt", ownerOrdersLimiter, (req: Request, res: Response) => {
  try {
    const token = param(req, "token");
    const order = getOwnerOrderByToken(token);
    if (!order) return notFoundPage(res);
    noStore(res);
    return res.send(renderTokenOrderPage(order, `/produsent/ordre/${encodeURIComponent(token)}/kompakt`, q(req, "done"), q(req, "error"),
      undefined, t12OrderActionsActive(order.agent_id)));
  } catch (err) {
    console.error("[owner-orders] GET token view failed:", err instanceof Error ? err.message : "error");
    noStore(res);
    return res.status(500).send(ordersShell("Feil", `<h1>Noe gikk galt</h1><p>Prøv igjen senere.</p>`));
  }
});

router.post("/produsent/ordre/:token/kompakt", ownerOrdersLimiter, express.urlencoded({ extended: false }), async (req: Request, res: Response) => {
  const token = param(req, "token");
  const back = `/produsent/ordre/${encodeURIComponent(token)}/kompakt`;
  try {
    const order = getOwnerOrderByToken(token);
    if (!order) return notFoundPage(res);
    if (refuseCrossSite(req, res, "/produsent/ordre/:token/kompakt", back)) return;

    const body = (req.body || {}) as Record<string, unknown>;
    const chosen = sellerActionFrom(body, order.agent_id);
    if (!chosen) return res.redirect(303, `${back}?error=ugyldig`);
    const action = chosen.action;

    const result = await applyOrderAction(
      order.id, action,
      { role: "seller", channel: "producer_page", ref: `token:${order.id.slice(0, 8)}` },
      {
        payments: paymentsClientFor(req), idempotencyKey: idemFrom(body), pickupTime: pickupFrom(body, action), soldOut: chosen.soldOut,
        ...(chosen.cancelDetail ? { cancelDetail: chosen.cancelDetail } : {}),
      },
    );
    if (!result.success) {
      const cur = getOwnerOrderByToken(token);
      return res.redirect(303, `${back}?error=${actionErrorCode(action, result.status, cur?.status)}`);
    }
    return res.redirect(303, `${back}?done=${encodeURIComponent(result.status)}`);
  } catch (err) {
    console.error("[owner-orders] POST token action failed:", err instanceof Error ? err.message : "error");
    return res.redirect(303, `${back}?error=feil`);
  }
});

export default router;
