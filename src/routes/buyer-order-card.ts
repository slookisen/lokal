/**
 * The buyer's order card (Fase B1 of dev-request 2026-10-21-rfb-mine-ordrer-
 * ett-klikk-og-kjoperagent).
 *
 *   GET  /ordre/:id?ref=<buyer_ref>   the one order, compact and expandable
 *   POST /ordre/:id                   one buyer action (form field ref), PRG
 *
 * Auth: the buyer_ref (the buyer's capability from the cart) and nothing
 * else; no cookie. A missing or wrong ref and an unknown order give the same
 * bare 404. Every transition goes through applyBuyerOrderCommand →
 * applyOrderAction (channel "web"), the same rules as the MCP tools.
 *
 * Not behind ORDER_AGENT_ACTIONS_ENABLED: that switch holds back the MCP
 * contract change (the ChatGPT app review freeze). The card is a new page
 * like «Mine ordrer» (Fase A2, unflagged) and is rolled back by revert
 * (rollback plan of the dev-request).
 *
 * Headers: noindex (meta + X-Robots-Tag), Cache-Control: no-store and
 * Referrer-Policy: no-referrer, so the ref in the URL is not passed on.
 */

import { publicAgentProductName } from "../services/organic-public";
import express, { Router, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { randomUUID } from "crypto";
import { cartServiceDb, getOrderTimeline, orderPaymentMode, PAYMENT_MODE_UNKNOWN, producerContact, producerTraderStatus } from "../services/cart-service";
import { applyBuyerOrderCommand, buyerAvailableActions, EXPECTED_ACTION_MISMATCH, getBuyerOrderRow, postBuyerOrderMessage, type BuyerOrderCommand } from "../services/buyer-order-actions";
import { isOrderMessagesEnabled, listOrderMessages, orderTakesMessages, ORDER_MESSAGE_MAX_CHARS } from "../services/order-messages";
import { CONSUMER_CANCEL_LOSS_SENTENCE } from "../services/order-receipt-service";
import { isPaymentsLifecycleActive, resolvePaymentsStripeClient } from "../services/payment-service";
import type { PaymentsStripeClient } from "../services/payment-provider";
import { formatPickupTimeOslo } from "../services/order-lifecycle";
import { PRICE_BY_AGREEMENT } from "../services/order-pricing";
import { ordersShell, esc, itemsSummary, messageThreadHtml, messageErrorCode, messageBannerHtml } from "./owner-orders-view";
import {
  isCrossSiteWrite, writeGuardRefusedBody, WRITE_GUARD_REFUSED_TITLE, WRITE_GUARD_CONTACT_RFB,
} from "../middleware/same-origin-write";
import { ordresideV2, ordresideV2On } from "./rfb-ordreside-v2";

const router = Router();

export const buyerOrderCardLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: "For mange forespørsler. Prøv igjen om litt.",
});

const COMMANDS: Record<string, BuyerOrderCommand> = Object.assign(Object.create(null), {
  cancel: "cancel",
  picked_up: "picked_up",
});

function param(req: Request, name: string): string {
  const v = (req.params as Record<string, unknown>)[name];
  return Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");
}

function q(req: Request, name: string): string {
  const v = req.query[name];
  return Array.isArray(v) ? String(v[0] ?? "") : typeof v === "string" ? v : "";
}


function cardHeaders(res: Response): void {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
}

/** The page's frame: ordersShell(), or the site's new look while RFB_HANDEL_V2_ENABLED is on. */
type Frame = (title: string, body: string) => string;
const frameFor = (req: Request): Frame => (ordresideV2On(req) ? ordresideV2 : ordersShell);

function notFound(req: Request, res: Response): void {
  cardHeaders(res);
  res.status(404).send(frameFor(req)("Ikke funnet", `<h1>Siden finnes ikke</h1>`));
}

function paymentsClientFor(req: Request): PaymentsStripeClient | null {
  return isPaymentsLifecycleActive()
    ? resolvePaymentsStripeClient(req.app.get("paymentsStripeClient") as PaymentsStripeClient | undefined)
    : null;
}

function idemFrom(body: Record<string, unknown>): string | null {
  const v = body["idem"];
  return typeof v === "string" && /^[A-Za-z0-9-]{8,64}$/.test(v) ? `web:${v}` : null;
}

export function cardPath(orderId: string, ref: string): string {
  return `/ordre/${encodeURIComponent(orderId)}?ref=${encodeURIComponent(ref)}`;
}

function buyerStatusLabel(status: string, cancelReason: string | null, completionSource: string | null): { text: string; cls: string } {
  switch (status) {
    case "pending": return { text: "Venter på svar fra produsenten", cls: "wait" };
    case "confirmed":
    case "ready": return { text: "Bekreftet", cls: "ok" };
    case "declined": return { text: "Avslått av produsenten", cls: "end" };
    case "completed": return { text: completionSource === "auto" ? "Avsluttet automatisk" : "Hentet", cls: "ok" };
    case "cancelled":
      switch (cancelReason) {
        case "buyer_cancelled": return { text: "Avbestilt", cls: "end" };
        case "no_show": return { text: "Registrert som ikke hentet", cls: "end" };
        case "producer_cancelled": return { text: "Kansellert av produsenten", cls: "end" };
        case "producer_no_response": return { text: "Ikke besvart i tide", cls: "end" };
        case "payment_expired": return { text: "Betalingen utløp", cls: "end" };
        default: return { text: "Kansellert", cls: "end" };
      }
    default: return { text: status, cls: "end" };
  }
}

function bannerHtml(done: string, error: string): string {
  // Fase B2: the message banners exist only while the thread is switched on.
  if (isOrderMessagesEnabled()) {
    const m = messageBannerHtml(done, error, "Meldingen er sendt til produsenten.");
    if (m) return m;
  }
  if (error === "endret") return `<div class="mo-banner warn" role="alert">Bestillingen er endret siden du åpnet siden, så ingenting ble gjort. Se status under før du velger på nytt.</div>`;
  if (error === "ugyldig") return `<div class="mo-banner warn" role="alert">Handlingen er ikke mulig for bestillingens status akkurat nå.</div>`;
  if (error) return `<div class="mo-banner warn" role="alert">Kunne ikke oppdatere bestillingen. Prøv igjen.</div>`;
  if (done === "cancelled") return `<div class="mo-banner ok" role="status">Bestillingen er avbestilt. Produsenten får beskjed.</div>`;
  if (done === "completed") return `<div class="mo-banner ok" role="status">Takk! Bestillingen er registrert som hentet.</div>`;
  return "";
}

/** Shown above «Avbestill» on a confirmed order: the same rule the receipt and the MCP answer give. */
function cancelWarningText(producerName: string, traderStatus: "trader" | "non_trader" | null): string {
  if (traderStatus === "non_trader") {
    return `Bestillingen er bekreftet og bindende. ${producerName} har oppgitt at produsenten ikke selger som næringsdrivende, ` +
      `så kjøpsloven gjelder, ikke forbrukerkjøpsloven. Avtal et eventuelt oppgjør med ${producerName} direkte.`;
  }
  return `Bestillingen er bekreftet og bindende. Vil du likevel avbestille? ${CONSUMER_CANCEL_LOSS_SENTENCE}`;
}

const TIMELINE_LABEL: Record<string, string> = {
  pending: "Sendt", confirmed: "Bekreftet", ready: "Bekreftet", declined: "Avslått", completed: "Avsluttet", cancelled: "Kansellert",
};

export function renderBuyerOrderCard(orderId: string, ref: string, done: string, error: string, frame: Frame = ordersShell): string | null {
  const db = cartServiceDb();
  const o = getBuyerOrderRow(orderId, ref, db);
  if (!o) return null;
  const row = db.prepare("SELECT total_nok, created_at FROM orders WHERE id = ?").get(o.id) as { total_nok: number | null; created_at: string };
  const items = db.prepare("SELECT name_snapshot, qty, line_total FROM order_items WHERE order_id = ? ORDER BY rowid").all(o.id) as
    Array<{ name_snapshot: string | null; qty: number | null; line_total: number | null }>;
  let mode: string | null;
  try { mode = orderPaymentMode(db, o.id); } catch { mode = PAYMENT_MODE_UNKNOWN; }
  const actions = buyerAvailableActions(o.status, mode);
  const contact = producerContact(o.agent_id, o.producer_name);
  const st = buyerStatusLabel(o.status, o.cancel_reason, o.completion_source);
  const pick = o.pickup_time ? `Henting ${formatPickupTimeOslo(o.pickup_time)}` : "Hentetid ikke satt ennå. Avtal med produsenten.";

  // Review B1: each «Avbestill» form says which cancel it offers (expect), so a
  // stale tab never turns a free withdraw into a binding § 41 cancel.
  const form = (cmd: BuyerOrderCommand, label: string, cls: string, expect?: "withdraw" | "cancel") =>
    `<form method="post" action="/ordre/${esc(encodeURIComponent(o.id))}" class="mo-form">` +
    `<input type="hidden" name="ref" value="${esc(ref)}"><input type="hidden" name="action" value="${cmd}">` +
    (expect ? `<input type="hidden" name="expect" value="${expect}">` : "") +
    `<input type="hidden" name="idem" value="${randomUUID()}"><button type="submit" class="mo-btn ${cls}">${esc(label)}</button></form>`;
  const parts: string[] = [];
  if (actions.includes("picked_up")) parts.push(form("picked_up", "Jeg har hentet", "mo-primary"));
  if (actions.includes("withdraw")) {
    parts.push(`<p class="mo-hint">Produsenten har ikke bekreftet ennå, så du kan avbestille gratis.</p>`);
    parts.push(form("cancel", "Avbestill", "mo-secondary", "withdraw"));
  }
  if (actions.includes("cancel")) {
    parts.push(`<p class="mo-hint">${esc(cancelWarningText(o.producer_name, producerTraderStatus(db, o.agent_id)))}</p>`);
    parts.push(form("cancel", "Avbestill", "mo-secondary", "cancel"));
  }
  const actionsHtml = parts.length ? `<div class="mo-actions">${parts.join("")}</div>` : "";

  // Fase B2: the message thread and the buyer's form (ORDER_MESSAGES_ENABLED only).
  let threadHtml = "";
  if (isOrderMessagesEnabled()) {
    const st0 = db.prepare("SELECT updated_at FROM orders WHERE id = ?").get(o.id) as { updated_at: string | null } | undefined;
    const canWrite = orderTakesMessages({ status: o.status, updated_at: st0?.updated_at ?? null });
    const msgForm = canWrite
      ? `<form method="post" action="/ordre/${esc(encodeURIComponent(o.id))}" class="mo-form">` +
        `<input type="hidden" name="ref" value="${esc(ref)}"><input type="hidden" name="action" value="message">` +
        `<input type="hidden" name="idem" value="${randomUUID()}">` +
        `<label class="mo-pick">Skriv til ${esc(o.producer_name)}<textarea name="message" rows="3" maxlength="${ORDER_MESSAGE_MAX_CHARS}" required style="display:block;width:100%;margin-top:4px;padding:10px;font-size:1rem;border:1px solid #d8dbd2;border-radius:8px"></textarea></label>` +
        `<button type="submit" class="mo-btn mo-secondary">Send melding</button></form>`
      : "";
    threadHtml = messageThreadHtml(listOrderMessages(o.id, db), "buyer", o.producer_name, "meldinger") + msgForm;
  }

  const itemRows = items.map((i) =>
    `<li><span>${esc(i.qty ?? "?")} × ${esc(publicAgentProductName(o.agent_id, i.name_snapshot, db) || "Vare")}</span><span>${i.line_total != null ? `${esc(i.line_total)} kr` : esc(PRICE_BY_AGREEMENT)}</span></li>`,
  ).join("");
  const sum = row.total_nok != null ? `<p class="mo-sum">Sum: ${esc(row.total_nok)} kr</p>` : "";
  const contactHtml = [
    contact.phone ? `<div><strong>Telefon:</strong> <a href="tel:${esc(contact.phone.replace(/\s+/g, ""))}">${esc(contact.phone)}</a></div>` : "",
    contact.email ? `<div><strong>E-post:</strong> <a href="mailto:${esc(contact.email)}">${esc(contact.email)}</a></div>` : "",
    contact.address ? `<div><strong>Adresse:</strong> ${esc(contact.address)}</div>` : "",
    `<div><a href="${esc(contact.profile_url)}" rel="noreferrer">Produsentens profil</a></div>`,
  ].filter(Boolean).join("");
  const timeline = getOrderTimeline(o.id);
  const tl = timeline.length
    ? `<div class="mo-block"><strong>Tidslinje</strong><ul class="mo-tl">${timeline.map((e) =>
        `<li>${esc(formatPickupTimeOslo(e.created_at))}: ${esc(TIMELINE_LABEL[e.to_status] || e.to_status)}</li>`).join("")}</ul></div>`
    : "";

  return frame(`Bestilling ${o.id.slice(0, 8)}`, `
<h1>Bestillingen din hos ${esc(o.producer_name)}</h1>
<p class="mo-sub">Ordre ${esc(o.id.slice(0, 8))}</p>
${bannerHtml(done, error)}
<div class="mo-row">
  <div class="mo-detail" style="border-top:none">
    <p class="mo-top"><span class="mo-who">${esc(itemsSummary(items))}</span><span class="mo-badge mo-${st.cls}">${esc(st.text)}</span></p>
    <p class="mo-pick-line">${esc(pick)}</p>
    ${actionsHtml}${threadHtml}
  </div>
  <details class="mo-row" style="border:none;margin:0">
    <summary>Vis varer og kontaktinfo</summary>
    <div class="mo-detail">
      <div class="mo-block"><strong>Varer</strong><ul class="mo-items">${itemRows}</ul>${sum}</div>
      <div class="mo-block"><strong>Kontakt ${esc(o.producer_name)}</strong>${contactHtml}</div>
      ${tl}
    </div>
  </details>
</div>
<p class="mo-hint">Lenken er personlig for denne bestillingen. Ikke del den videre.</p>`);
}

router.get("/ordre/:id", buyerOrderCardLimiter, (req: Request, res: Response) => {
  try {
    const html = renderBuyerOrderCard(param(req, "id"), q(req, "ref"), q(req, "done"), q(req, "error"), frameFor(req));
    if (!html) return notFound(req, res);
    cardHeaders(res);
    return res.send(html);
  } catch (err) {
    console.error("[buyer-order-card] GET failed:", err instanceof Error ? err.message : "error");
    cardHeaders(res);
    return res.status(500).send(frameFor(req)("Feil", `<h1>Noe gikk galt</h1><p>Prøv igjen senere.</p>`));
  }
});

router.post("/ordre/:id", buyerOrderCardLimiter, express.urlencoded({ extended: false }), async (req: Request, res: Response) => {
  const orderId = param(req, "id");
  const body = (req.body || {}) as Record<string, unknown>;
  const ref = typeof body["ref"] === "string" ? (body["ref"] as string) : "";
  try {
    if (!getBuyerOrderRow(orderId, ref)) return notFound(req, res);
    // A browser form post from another site is refused — the shared check in src/middleware/same-origin-write.ts.
    if (isCrossSiteWrite(req, "/ordre/:id")) {
      cardHeaders(res);
      return res.status(403).send(frameFor(req)(WRITE_GUARD_REFUSED_TITLE, writeGuardRefusedBody({
        contact: WRITE_GUARD_CONTACT_RFB, backHref: cardPath(orderId, ref), backLabel: "Tilbake til ordren",
      })));
    }
    const back = cardPath(orderId, ref);
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    // Fase B2: a message to the producer (ORDER_MESSAGES_ENABLED only; off,
    // "message" is an unknown action as before).
    if (String(body["action"] || "") === "message" && isOrderMessagesEnabled()) {
      const m = await postBuyerOrderMessage(orderId, ref, body["message"], "web", { idempotencyKey: idemFrom(body) });
      if (!m.success) return res.redirect(303, `${back}&error=${messageErrorCode(m)}#meldinger`);
      return res.redirect(303, `${back}&done=melding#meldinger`);
    }
    const command = COMMANDS[String(body["action"] || "")];
    if (!command) return res.redirect(303, `${back}&error=ugyldig`);
    // Review B1: a cancel from the card must say which cancel the buyer saw.
    const rawExpect = String(body["expect"] || "");
    const expect = rawExpect === "withdraw" || rawExpect === "cancel" ? rawExpect : null;
    if (command === "cancel" && !expect) return res.redirect(303, `${back}&error=ugyldig`);
    const result = await applyBuyerOrderCommand(orderId, ref, command, "web", {
      idempotencyKey: idemFrom(body), expectedAction: expect, payments: paymentsClientFor(req),
    });
    if (!result.success) {
      const code = result.error.startsWith(EXPECTED_ACTION_MISMATCH) ? "endret" : result.status === 409 ? "ugyldig" : "feil";
      return res.redirect(303, `${back}&error=${code}`);
    }
    return res.redirect(303, `${back}&done=${encodeURIComponent(result.status)}`);
  } catch (err) {
    console.error("[buyer-order-card] POST failed:", err instanceof Error ? err.message : "error");
    cardHeaders(res);
    return res.status(500).send(frameFor(req)("Feil", `<h1>Noe gikk galt</h1><p>Prøv igjen senere.</p>`));
  }
});

export default router;
