/**
 * Order follow-ups (F4) — dev-request 2026-10-21-rfb-bestillinger-klar-for-forste-ekte-handel.
 *
 * An order must never die silently. Hourly pass over pay-at-pickup orders:
 *
 *   1. A producer e-mail that FAILED to send (orders.notify_failed_at, set by
 *      order-notify-service) is re-sent once (orders.notify_retried_at). The
 *      admin was told about the first failure at once.
 *      T18a: also an order that was confirmed automatically
 *      (orders.confirm_source 'auto'): this e-mail is the only notice the
 *      producer gets of it. Steps 2 and 3 never apply to it.
 *      T18b-1: and an automatically confirmed order older than one hour with
 *      no stamp at all (the process restarted before the send, or the send
 *      was skipped). For automatically confirmed orders the admin gets exactly
 *      one alert when the attempt does not end in a sent e-mail: a failed one
 *      alerts in order-notify-service, every other outcome alerts here.
 *   1b. T18b-1: the buyer's confirmation of an automatically confirmed order
 *      that FAILED to send (orders.buyer_confirm_failed_at, set by
 *      order-receipt-service) is re-sent once (buyer_confirm_retried_at)
 *      while the order is still `confirmed`; a second failure alerts the
 *      admin. A skip (receipts off, no address, suppressed) is no failure.
 *      Neither step reads ORDER_AUTO_CONFIRM_ENABLED: an order that was
 *      confirmed automatically keeps its safety net after the flag is off.
 *      Both claim before they send: if the process stops between the two, the
 *      e-mail is not tried again (never twice), and step 4 still leaves an
 *      order the producer was never told about open.
 *   2. A `pending` order older than ORDER_REMINDER_HOURS (default 24) gets ONE
 *      reminder to the producer (same tokenized link) and the admin gets an
 *      alert at the same time (orders.reminder_sent_at; never again).
 *   3. A `pending` order older than ORDER_AUTOCANCEL_HOURS (default 72) is set
 *      to `cancelled` with cancel_reason `producer_no_response`. That is not a
 *      decline: cart-service.transitionOrder writes no `order_declined` trust
 *      event for it. The buyer gets the cancellation receipt with the
 *      producer's contact details when ORDER_BUYER_RECEIPTS_ENABLED=1.
 *
 * Steps 2 and 3 only apply to orders the producer actually RECEIVED
 * (orders.notify_sent_at, skive 1b / B1). An order whose producer e-mail was
 * skipped or never sent — including every order created before the strict
 * order gate, which no code ever notified — is never reminded about and never
 * cancelled as «not answered»: that would be a false statement about the
 * producer. A skipped send alerts the admin once (order-notify-service), a
 * failed one alerts and is retried once (step 1). The pre-gate backlog is
 * left for Daniel's one-off clean-up.
 *
 * The 24 h / 72 h clock starts when the producer GOT the order:
 * MAX(created_at, notify_sent_at). After the job was down for longer than the
 * deadline, a first send that only now succeeds (step 1) must not be followed
 * in the same run by a «not answered» cancellation (review round 2 of skive 1b).
 *
 *   4. Fase A1 (dev-request 2026-10-21-rfb-mine-ordrer-ett-klikk-og-
 *      kjoperagent): a `confirmed` (or legacy `ready`) order is closed as
 *      `completed` with completion_source 'auto' at pickup_time +
 *      ORDER_AUTOCOMPLETE_GRACE_HOURS (24), or without a pickup time at the
 *      confirmation + ORDER_AUTOCOMPLETE_DEFAULT_DAYS (3). Only with
 *      ORDER_AUTOCOMPLETE_ENABLED=1 (default off), only for orders confirmed
 *      on/after ORDER_AUTOCOMPLETE_SINCE (default: the A1 deploy,
 *      order-lifecycle A1_DEPLOY_ISO), never while
 *      RFB_DISABLE_ORDER_FOLLOWUPS=1. Applies to prepay orders too, and moves
 *      no money for them (no payment step at all). T18b-1: never an
 *      automatically confirmed order whose producer e-mail was not sent.
 *
 *   5. T18b-3a: an owner who has cancelled many of the automatically confirmed
 *      orders (order-auto-confirm-guard.ts) is reported to the admin once.
 *
 * Every transition goes through the shared action layer (order-actions.ts,
 * actor role «system», channel «system_job»).
 *
 * Prepay orders have their own deadline job (payment-service, payment_expired)
 * and are left alone by steps 1–3. Idempotent: every step claims its row with a guarded
 * UPDATE first, so two overlapping runs (or two instances) do each step once.
 * `now` is injectable so the tests use a fake clock.
 */

import { getDb } from "../database/init";
import { buildOrderNotificationInput } from "./cart-service";
import { sendOrderNotificationForOrder, sendAdminOrderAlert, type OrderNotifyOutcome } from "./order-notify-service";
import { sendBuyerOrderReceipt } from "./order-receipt-service";
import { applyOrderAction } from "./order-actions";
import { AUTO_CONFIRM_GUARD_DAYS, claimAutoConfirmGuardAlerts } from "./order-auto-confirm-guard";
import { autoCompleteDueMs, isOrderAutocompleteEnabled } from "./order-lifecycle";

let _followupTestDb: any = null;
export function __setOrderFollowupsTestDb(db: any): void { _followupTestDb = db; }

function envHours(name: string, dflt: number, env: NodeJS.ProcessEnv): number {
  const n = Number(env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}
export function orderReminderHours(env: NodeJS.ProcessEnv = process.env): number { return envHours("ORDER_REMINDER_HOURS", 24, env); }
export function orderAutocancelHours(env: NodeJS.ProcessEnv = process.env): number { return envHours("ORDER_AUTOCANCEL_HOURS", 72, env); }

export interface OrderFollowupsResult {
  examined: number;
  retried: number;
  /** T18b-1: re-sends of the buyer's confirmation (step 1b), whatever the outcome. */
  receipts_retried: number;
  reminders_sent: number;
  cancelled: number;
  /** Fase A1: orders closed automatically (completion_source 'auto'). */
  auto_completed: number;
  /** T18b-3a: producers reported to the admin (step 5). */
  guard_alerts: number;
  errors: number;
}

/** SQLite `datetime('now')` is UTC without a zone marker. */
function sqliteUtcMs(ts: string): number {
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(ts) ? ts : ts.replace(" ", "T") + "Z");
}
function sqliteStamp(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Step 4's selection (also the dry run in GET /admin/orders/pilot-status):
 * confirmed/ready orders that are due for the automatic close at `now`.
 * Orders confirmed before ORDER_AUTOCOMPLETE_SINCE (default: the A1 deploy)
 * are never selected, nor (T18b-1) an automatically confirmed order the
 * producer was never told about (no notify_sent_at). Ignores the on/off switch — callers check that.
 */
export function listAutoCompleteDue(db: any, now: Date, env: NodeJS.ProcessEnv = process.env): Array<{ id: string }> {
  const open = db.prepare(`
    SELECT o.id, o.pickup_time,
           COALESCE((SELECT MIN(e.created_at) FROM order_events e WHERE e.order_id = o.id AND e.to_status = 'confirmed'),
                    o.updated_at) AS confirmed_at
    FROM orders o
    WHERE o.status IN ('confirmed', 'ready')
      AND (COALESCE(o.confirm_source, '') <> 'auto' OR o.notify_sent_at IS NOT NULL)
  `).all() as Array<{ id: string; pickup_time: string | null; confirmed_at: string | null }>;
  return open.filter((o) => {
    const due = autoCompleteDueMs(o, env);
    return due !== null && now.getTime() >= due;
  });
}

/** T18b-1: how old an automatically confirmed order without any send stamp must be before step 1 sends it. */
const UNSENT_AUTO_ORDER_MS = 3600_000;

export async function processOrderFollowups(
  opts: { now?: Date; db?: any; env?: NodeJS.ProcessEnv } = {},
): Promise<OrderFollowupsResult> {
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;
  const db = opts.db ?? _followupTestDb ?? getDb();
  const reminderMs = orderReminderHours(env) * 3600_000;
  const cancelMs = orderAutocancelHours(env) * 3600_000;
  const out: OrderFollowupsResult = { examined: 0, retried: 0, receipts_retried: 0, reminders_sent: 0, cancelled: 0, auto_completed: 0, guard_alerts: 0, errors: 0 };
  const stamp = sqliteStamp(now);

  // 1. one re-send of a producer e-mail that failed, or (automatically
  // confirmed orders only) that left no stamp within an hour
  const failed = db.prepare(`
    SELECT o.id, o.agent_id, o.confirm_source, a.name AS producer_name
    FROM orders o LEFT JOIN agents a ON a.id = o.agent_id
    WHERE o.notify_retried_at IS NULL AND COALESCE(o.payment_mode, '') <> 'prepay'
      AND (
        (o.status = 'pending' AND o.notify_failed_at IS NOT NULL)
        OR (o.status = 'confirmed' AND o.confirm_source = 'auto' AND o.notify_sent_at IS NULL
            AND (o.notify_failed_at IS NOT NULL OR datetime(o.created_at) < ?))
      )
  `).all(sqliteStamp(new Date(now.getTime() - UNSENT_AUTO_ORDER_MS))) as
    Array<{ id: string; agent_id: string; confirm_source: string | null; producer_name: string | null }>;
  for (const r of failed) {
    const auto = r.confirm_source === "auto";
    let claimed = false;
    let outcome: OrderNotifyOutcome | "error" = "error";
    try {
      // An automatically confirmed order may have been cancelled while an
      // earlier one in this run was being sent: then there is nothing to tell.
      claimed = db.prepare(
        "UPDATE orders SET notify_retried_at = ? WHERE id = ? AND notify_retried_at IS NULL" +
        (auto ? " AND status = 'confirmed' AND notify_sent_at IS NULL" : ""),
      ).run(stamp, r.id).changes === 1;
      if (!claimed) continue;
      const input = buildOrderNotificationInput(r.id);
      if (input) {
        outcome = await sendOrderNotificationForOrder(input, { retry: true });
        out.retried++;
      }
    } catch (err) {
      out.errors++;
      console.error(`[order-followups] retry failed order=${r.id}:`, err);
    }
    // «failed» has already alerted in order-notify-service.
    if (auto && claimed && (outcome === "skipped" || outcome === "error")) {
      await sendAdminOrderAlert(
        `Ordre ${r.id.slice(0, 8)}: produsenten har ikke fått beskjed`,
        `Ordre ${r.id} (produsent ${r.producer_name ?? "ukjent"}, ${r.agent_id}) er bekreftet automatisk til kjøperen, men produsenten har ikke fått beskjed om den.\n` +
        (outcome === "skipped"
          ? "E-posten ble ikke sendt ved nytt forsøk, fordi produsenten ikke kan motta bestillinger på e-post nå.\n"
          : "E-posten ble ikke sendt ved nytt forsøk på grunn av en teknisk feil.\n") +
        "Ingen flere forsøk. Kontakt produsenten direkte.",
      );
    }
  }

  // 1b. one re-send of the buyer's confirmation that failed (T18b-1). The
  // alert carries ids only, never the buyer's address or the transport error.
  const unconfirmed = db.prepare(`
    SELECT id, agent_id FROM orders
    WHERE status = 'confirmed' AND confirm_source = 'auto'
      AND buyer_confirm_failed_at IS NOT NULL AND buyer_confirm_retried_at IS NULL
      AND COALESCE(payment_mode, '') <> 'prepay'
  `).all() as Array<{ id: string; agent_id: string }>;
  for (const r of unconfirmed) {
    try {
      const claimed = db.prepare(
        "UPDATE orders SET buyer_confirm_retried_at = ? WHERE id = ? AND buyer_confirm_retried_at IS NULL AND status = 'confirmed'"
      ).run(stamp, r.id);
      if (claimed.changes !== 1) continue;
      const outcome = await sendBuyerOrderReceipt(r.id, "confirmed");
      out.receipts_retried++;
      console.log(`[order-followups] buyer confirmation retried order=${r.id} outcome=${outcome}`);
      if (outcome === "failed") {
        await sendAdminOrderAlert(
          `Ordre ${r.id.slice(0, 8)}: kjøperen har ikke fått bekreftelsen`,
          `Ordre ${r.id} (produsent ${r.agent_id}) er bekreftet automatisk, men e-posten med bekreftelsen til kjøperen kunne ikke sendes, heller ikke ved nytt forsøk.\n` +
          "Ingen flere forsøk. Kontakt kjøperen direkte.",
        );
      }
    } catch (err) {
      out.errors++;
      console.error(`[order-followups] buyer confirmation retry failed order=${r.id}:`, err);
    }
  }

  // 2 + 3. reminder and auto-cancel of orders nobody answered — only orders
  // the producer actually received (notify_sent_at, B1).
  const pending = db.prepare(`
    SELECT o.id, o.agent_id, o.created_at, o.notify_sent_at, o.reminder_sent_at, a.name AS producer_name
    FROM orders o INNER JOIN agents a ON a.id = o.agent_id
    WHERE o.status = 'pending' AND COALESCE(o.payment_mode, '') <> 'prepay'
      AND o.notify_sent_at IS NOT NULL
  `).all() as Array<{ id: string; agent_id: string; created_at: string; notify_sent_at?: string | null; reminder_sent_at: string | null; producer_name: string }>;
  for (const o of pending) {
    out.examined++;
    try {
      const sentMs = o.notify_sent_at ? sqliteUtcMs(o.notify_sent_at) : NaN;
      const startMs = Math.max(sqliteUtcMs(o.created_at), Number.isFinite(sentMs) ? sentMs : -Infinity);
      const ageMs = now.getTime() - startMs;
      if (!Number.isFinite(ageMs)) continue;
      if (ageMs >= cancelMs) {
        // The action layer sends the buyer's cancellation receipt itself.
        const res = await applyOrderAction(
          o.id, "producer_no_response",
          { role: "system", channel: "system_job", ref: "order-followups" },
          { idempotencyKey: `followups:producer_no_response:${o.id}`, now, env },
        );
        if (res.success && !res.replayed) {
          out.cancelled++;
          console.log(`[order-followups] cancelled order=${o.id} reason=producer_no_response`);
        }
        continue;
      }
      if (ageMs >= reminderMs && o.reminder_sent_at == null) {
        const claimed = db.prepare(
          "UPDATE orders SET reminder_sent_at = ? WHERE id = ? AND reminder_sent_at IS NULL AND status = 'pending'"
        ).run(stamp, o.id);
        if (claimed.changes !== 1) continue;
        const input = buildOrderNotificationInput(o.id);
        const outcome = input ? await sendOrderNotificationForOrder({ ...input, reminder: true }, { reminder: true }) : "skipped";
        // S4: the alert states what actually happened to the reminder.
        const reminderLine =
          outcome === "sent" ? "Produsenten har fått én påminnelse."
          : outcome === "failed" ? "Påminnelsen til produsenten kunne ikke sendes."
          : "Påminnelsen ble ikke sendt, fordi produsenten ikke lenger kan motta bestillinger på e-post.";
        await sendAdminOrderAlert(
          `Ordre ${o.id.slice(0, 8)} er ubesvart etter ${orderReminderHours(env)} t`,
          `Ordre ${o.id} hos ${o.producer_name} (${o.agent_id}) har stått som «venter på bekreftelse» siden ${o.created_at} (UTC). ` +
          `${reminderLine} Uten svar blir ordren kansellert etter ${orderAutocancelHours(env)} t.`,
        );
        if (outcome === "sent") out.reminders_sent++;
      }
    } catch (err) {
      out.errors++;
      console.error(`[order-followups] step failed order=${o.id}:`, err);
    }
  }

  // 4. Fase A1: automatic close of confirmed orders after the pickup.
  // Off unless ORDER_AUTOCOMPLETE_ENABLED=1; also off while the whole job is
  // stopped (RFB_DISABLE_ORDER_FOLLOWUPS=1 — checked here as well, so a manual
  // run can never close orders while Daniel has the job stopped).
  if (isOrderAutocompleteEnabled(env) && env.RFB_DISABLE_ORDER_FOLLOWUPS !== "1") {
    for (const o of listAutoCompleteDue(db, now, env)) {
      try {
        const res = await applyOrderAction(
          o.id, "auto_complete",
          { role: "system", channel: "system_job", ref: "order-followups" },
          { idempotencyKey: `followups:auto_complete:${o.id}`, now, env },
        );
        if (res.success && !res.replayed) {
          out.auto_completed++;
          console.log(`[order-followups] auto-completed order=${o.id}`);
        }
      } catch (err) {
        out.errors++;
        console.error(`[order-followups] auto-complete failed order=${o.id}:`, err);
      }
    }
  }

  // 5. T18b-3a: tell the admin once about an owner who cancels many of the
  // automatically confirmed orders. Ids and counts only, no buyer data.
  try {
    for (const g of claimAutoConfirmGuardAlerts({ db, now, env })) {
      out.guard_alerts++;
      await sendAdminOrderAlert(
        `${g.producer_name ?? "Ukjent produsent"} kansellerer mange automatisk bekreftede bestillinger`,
        `Produsenten ${g.producer_name ?? "ukjent"} (${g.agent_id}) har kansellert ${g.cancelled} av de siste ${g.of} bestillingene som ble bekreftet automatisk de siste ${AUTO_CONFIRM_GUARD_DAYS} dagene.\n` +
        "Eieren får spørsmål i «Mine ordrer» og «Mine valg» om å bekrefte hver bestilling selv. Ingenting er slått av.",
      );
    }
  } catch (err) {
    out.errors++;
    console.error("[order-followups] auto-confirm guard failed:", err);
  }
  return out;
}
