// ─── Admin: order-notification opt-in + seller order inbox ──────────────────
//
// dev-request 2026-07-13-pilot-ordre-loop. Mounted at /admin/orders.
//
//   POST /admin/orders/notification-optin   { agent_id, opt_in, email? }
//     Sets agents.order_notifications_opt_in (0/1) and optionally the
//     admin-set recipient override agents.order_notification_email. The
//     override both wins over contact_email AND satisfies the
//     verified-contact clause of the send gate (an admin explicitly chose
//     it) — this is how Daniel points a test agent at his own inbox
//     (da.fredriksen@gmail.com) without the agent being 'verified'.
//     Passing email: null (or "") clears the override.
//
//   GET /admin/orders/inbox?agent_id=<id>
//     Lists OPEN orders (pending/confirmed/ready) with items + timeline
//     counts — per producer when agent_id is given, across all producers
//     otherwise. Read-only; the producer dashboard can consume this later.
//
//   POST /admin/orders/close-stale   { order_ids, reason, older_than, dry_run? }
//     Closes old pending/confirmed orders as cancelled / legacy_cleanup with
//     no e-mail, trust event or payment change (dry run by default).
//
// Auth follows the same convention as admin-runs.ts / admin-db-table-sizes:
// X-Admin-Key header checked against ADMIN_KEY (ANALYTICS_ADMIN_KEY fallback).

import { Router, Request, Response } from "express";
import { randomUUID } from "crypto";
import { getDb } from "../database/init";
import { isEligibleForRealOrder, orderCapNewPerBuyerPerDay, orderCapNewPerDay, orderCapOpenPerBuyer, orderCapProducerCeilingPerDay } from "../services/cart-service";
import { orderReminderHours, listAutoCompleteDue } from "../services/order-followups";
import { isOrderCapNoticeEnabled, isOrderCapV2Enabled, isOwnerDailyCapEnabled, listOrderCapStats, ORDER_CAP_CEILING_PREWARN_AT } from "../services/order-cap-notice";
import { isOrderAutocompleteEnabled, orderAutocompleteSinceMs } from "../services/order-lifecycle";
import { autoConfirmStats } from "../services/order-auto-confirm-guard";
import { getCartContactSweepStatus } from "../services/cart-contact-sweep";
import { countRfbOrdersByStatus, combineRfbStatusCounts, sqliteDaysAgo } from "../services/admin-order-stats";

const router = Router();

// Module-local test-DB pin (same race-proof idiom as cart-service).
let _adminOrdersTestDb: any = null;
export function __setAdminOrdersTestDb(db: any): void { _adminOrdersTestDb = db; }

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  const provided = (req.headers["x-admin-key"] as string) || "";
  if (provided !== expected) {
    res.status(403).json({ error: "Requires X-Admin-Key header" });
    return false;
  }
  return true;
}

// F10: 401 (not 403) for a missing or wrong key, so a probe without the key
// reads as «unauthorised». 503 when no admin key is configured at all.
export function requirePilotAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  const provided = (req.headers["x-admin-key"] as string) || "";
  if (provided !== expected) {
    res.status(401).json({ error: "Requires X-Admin-Key header" });
    return false;
  }
  return true;
}

// Minimal syntactic email sanity check — the real protection on the send
// path is the gate in order-notify-service (opt-in + suppression), this just
// rejects obvious typos at write time.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ─── POST /notification-optin ───────────────────────────────────────────────
router.post("/notification-optin", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const body = req.body || {};
  const agentId = typeof body.agent_id === "string" ? body.agent_id.trim() : "";
  if (!agentId) {
    res.status(400).json({ success: false, error: "agent_id is required" });
    return;
  }
  if (typeof body.opt_in !== "boolean" && body.opt_in !== 0 && body.opt_in !== 1) {
    res.status(400).json({ success: false, error: "opt_in must be a boolean (or 0/1)" });
    return;
  }
  const optIn = body.opt_in === true || body.opt_in === 1 ? 1 : 0;

  // email semantics: omitted → leave override unchanged; null/"" → clear;
  // a string → validate + set.
  let emailProvided = Object.prototype.hasOwnProperty.call(body, "email");
  let email: string | null = null;
  if (emailProvided) {
    if (body.email === null || body.email === "") {
      email = null;
    } else if (typeof body.email === "string" && EMAIL_RE.test(body.email.trim())) {
      email = body.email.trim();
    } else {
      res.status(400).json({ success: false, error: "email must be a valid email address, null, or omitted" });
      return;
    }
  }

  try {
    const db = _adminOrdersTestDb ?? getDb();
    const agent = db.prepare("SELECT id FROM agents WHERE id = ?").get(agentId);
    if (!agent) {
      res.status(404).json({ success: false, error: "Agent not found" });
      return;
    }

    if (emailProvided) {
      db.prepare(
        "UPDATE agents SET order_notifications_opt_in = ?, order_notification_email = ? WHERE id = ?"
      ).run(optIn, email, agentId);
    } else {
      db.prepare(
        "UPDATE agents SET order_notifications_opt_in = ? WHERE id = ?"
      ).run(optIn, agentId);
    }

    const row = db.prepare(
      "SELECT order_notifications_opt_in AS opt_in, order_notification_email AS email FROM agents WHERE id = ?"
    ).get(agentId) as { opt_in: number; email: string | null };

    console.log(
      `[order-notify] opt-in updated agent=${agentId} opt_in=${row.opt_in} override_email=${row.email ? "set" : "none"}`
    );
    res.json({ success: true, agent_id: agentId, opt_in: row.opt_in === 1, order_notification_email: row.email });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

// ─── GET /inbox?agent_id= ───────────────────────────────────────────────────
router.get("/inbox", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const qp = req.query["agent_id"];
  const agentId = typeof qp === "string" && qp.trim() ? qp.trim() : null;

  try {
    const db = _adminOrdersTestDb ?? getDb();
    const where = agentId ? "WHERE o.status IN ('pending','confirmed','ready') AND o.agent_id = ?" : "WHERE o.status IN ('pending','confirmed','ready')";
    const params = agentId ? [agentId] : [];
    const rows = db.prepare(`
      SELECT o.id AS order_id, o.agent_id, a.name AS producer_name, o.status,
             o.pickup_time, o.total_nok, o.created_at, o.updated_at,
             (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count
      FROM orders o
      INNER JOIN agents a ON a.id = o.agent_id
      ${where}
      ORDER BY o.agent_id, o.created_at DESC
      LIMIT 500
    `).all(...params) as Array<{
      order_id: string; agent_id: string; producer_name: string; status: string;
      pickup_time: string | null; total_nok: number | null; created_at: string;
      updated_at: string; item_count: number;
    }>;

    res.json({ success: true, agent_id: agentId, open_orders: rows.length, orders: rows });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

// ─── GET /pilot-status ──────────────────────────────────────────────────────
// F10 (dev-request 2026-10-21-rfb-bestillinger-klar-for-forste-ekte-handel):
// where the order pilot stands. Read-only; no buyer data (no names, e-mail
// addresses or phone numbers), only producers, counts and order ids.
//   opt_in           : producers with order_notifications_opt_in = 1
//   passes_gate      : of those, who pass cart-service.isEligibleForRealOrder()
//   verified_count   : owner-verified producers (the pool the pilot draws from)
//   orders_30d       : orders created in the last 30 days, per status; completed
//                      split into completed_auto / completed_confirmed (Fase A1)
//   auto_confirm     : automatically confirmed orders in the last 30 days, and how
//                      many of them were cancelled and by whom (T18b-3a)
//   unanswered       : pay-at-pickup orders still pending after ORDER_REMINDER_HOURS (24)
router.get("/pilot-status", (req: Request, res: Response) => {
  if (!requirePilotAdmin(req, res)) return;
  try {
    const db = _adminOrdersTestDb ?? getDb();
    const optIn = db.prepare(
      "SELECT id, name FROM agents WHERE order_notifications_opt_in = 1 ORDER BY name"
    ).all() as Array<{ id: string; name: string }>;
    const passes = optIn.filter((a) => isEligibleForRealOrder(a.id, db));
    const verified = db.prepare("SELECT COUNT(*) AS n FROM agents WHERE is_verified = 1").get() as { n: number };

    // S2 of the admin order-statistics dev-request: the 30-day counts come
    // from services/admin-order-stats.ts (the module behind
    // GET /admin/api/ordre/oversikt), so both read the same SQL. Semantics
    // unchanged: every order (test producers included, real + test added),
    // created_at >= datetime('now', '-30 days').
    // Fase A1 (dev-request 2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent):
    // completed orders split by who closed them; 'auto' = closed by the
    // follow-ups job (henting ikke bekreftet), shown apart from confirmed ones.
    const split = countRfbOrdersByStatus(db, sqliteDaysAgo(new Date(), 30));
    const counts30d = combineRfbStatusCounts(split.real, split.test);
    const byStatus = counts30d.by_status;
    const completedAuto = counts30d.completed_auto;

    // B2: dry run of the automatic close — how many confirmed/ready orders the
    // job WOULD close right now (whether or not the switch is on). Ids only.
    const dueNow = listAutoCompleteDue(db, new Date()).map((o) => o.id);
    const hours = orderReminderHours();
    const unanswered = db.prepare(
      `SELECT o.id AS order_id, o.agent_id, a.name AS producer_name, o.created_at
         FROM orders o INNER JOIN agents a ON a.id = o.agent_id
        WHERE o.status = 'pending' AND COALESCE(o.payment_mode, '') <> 'prepay'
          AND o.created_at <= datetime('now', ?)
        ORDER BY o.created_at LIMIT 200`
    ).all(`-${Math.round(hours * 60)} minutes`) as Array<{ order_id: string; agent_id: string; producer_name: string; created_at: string }>;

    res.json({
      success: true,
      opt_in: { count: optIn.length, producers: optIn },
      passes_gate: { count: passes.length, producers: passes },
      verified_count: verified.n,
      orders_30d: {
        window_days: 30, by_status: byStatus, total: Object.values(byStatus).reduce((a, b) => a + b, 0),
        completed_auto: completedAuto,
        completed_confirmed: Math.max(0, (byStatus.completed ?? 0) - completedAuto),
      },
      auto_complete: {
        enabled: isOrderAutocompleteEnabled(),
        since: new Date(orderAutocompleteSinceMs()).toISOString(),
        would_auto_complete: dueNow.length,
        order_ids: dueNow.slice(0, 50),
      },
      auto_confirm: autoConfirmStats({ db }),
      // Buyer-contact deletion job: live or count-only. Flags/counts only.
      cart_contact_sweep: getCartContactSweepStatus(),
      unanswered: { over_hours: hours, count: unanswered.length, orders: unanswered },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

// ─── GET /cap-stats ─────────────────────────────────────────────────────────
// B4 (dev-request 2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier):
// how many submits the F8 spam caps turned into contact handoffs, per
// producer per Europe/Oslo day (?days=1..365, default 30), and whether that
// day's producer digest was sent. Counts and producer names only — no buyer
// data. Same 401 convention as /pilot-status.
router.get("/cap-stats", (req: Request, res: Response) => {
  if (!requirePilotAdmin(req, res)) return;
  try {
    const db = _adminOrdersTestDb ?? getDb();
    const days = Number(req.query.days) || 30;
    // T11: with ORDER_CAP_V2_ENABLED on, the rows also carry the reason_detail
    // counts and the internal admin alerts; off, the answer is unchanged.
    const v2 = isOrderCapV2Enabled();
    // T17: the owner's own cap, only with its flag on too.
    const ownerCap = isOwnerDailyCapEnabled();
    const rows = listOrderCapStats({ days, db, detail: v2, ...(ownerCap ? { ownerCap: true } : {}) });
    res.json({
      success: true,
      notice_enabled: isOrderCapNoticeEnabled(),
      caps: v2
        ? {
          new_per_producer_per_day: orderCapNewPerDay(), open_pending_per_buyer: orderCapOpenPerBuyer(),
          v2_enabled: true, new_per_buyer_per_day: orderCapNewPerBuyerPerDay(),
          producer_ceiling_per_day: orderCapProducerCeilingPerDay(), ceiling_prewarn_at: ORDER_CAP_CEILING_PREWARN_AT,
          ...(ownerCap ? { owner_daily_cap_enabled: true } : {}),
        }
        : { new_per_producer_per_day: orderCapNewPerDay(), open_pending_per_buyer: orderCapOpenPerBuyer() },
      window_days: Math.min(Math.max(Math.floor(days), 1), 365),
      total_producer_daily_cap: rows.reduce((n, r) => n + r.producer_daily_cap, 0),
      total_buyer_open_cap: rows.reduce((n, r) => n + r.buyer_open_cap, 0),
      ...(v2
        ? {
          total_platform_ceiling: rows.reduce((n, r) => n + (r.platform_ceiling ?? 0), 0),
          total_buyer_daily_cap: rows.reduce((n, r) => n + (r.buyer_daily_cap ?? 0), 0),
          ...(ownerCap ? { total_owner_daily_cap: rows.reduce((n, r) => n + (r.owner_daily_cap ?? 0), 0) } : {}),
        }
        : {}),
      days: rows,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

// ─── GET /handoff-stats ─────────────────────────────────────────────────────
// dev-request 2026-09-16-handleliste slice 4: contact-producer handoffs per
// producer for the last 30 days (outreach signal: who do buyers want to
// order from but cannot yet?). Reads cart_handoffs only — that table holds
// agent_id + cart_id + item_count + created_at and NO buyer contact data;
// cart_id is deliberately not returned either. Aggregates + producer name only.
router.get("/handoff-stats", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const db = _adminOrdersTestDb ?? getDb();
    const rows = db.prepare(
      `SELECT h.agent_id AS agent_id,
              a.name AS name,
              COALESCE(a.order_notifications_opt_in, 0) AS opt_in,
              COUNT(*) AS handoffs,
              COALESCE(SUM(h.item_count), 0) AS items,
              MAX(h.created_at) AS last_handoff_at
         FROM cart_handoffs h
         LEFT JOIN agents a ON a.id = h.agent_id
        WHERE h.created_at >= datetime('now', ?)
        GROUP BY h.agent_id
        ORDER BY handoffs DESC, h.agent_id ASC`
    ).all("-30 days") as any[];
    const producers = rows.map((r) => ({
      agent_id: r.agent_id,
      name: r.name ?? null,
      order_notifications_opt_in: r.opt_in === 1,
      handoffs: r.handoffs,
      items: r.items,
      last_handoff_at: r.last_handoff_at,
    }));
    res.json({
      success: true,
      window_days: 30,
      total_handoffs: producers.reduce((n, p) => n + p.handoffs, 0),
      producers,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

// ─── POST /close-stale ──────────────────────────────────────────────────────
// Owner decision before the order pilot: give old RFB orders that never became
// a real trade (pending 0-NOK orders, confirmed test orders) a final status so
// the 30-day contact sweep (services/cart-contact-sweep.ts, terminal status +
// updated_at older than 30 days) removes the buyer's contact copy later.
//
//   body: { order_ids: string[] (1..100), reason: "legacy_cleanup",
//           older_than: ISO date/time (only orders created before it),
//           dry_run?: boolean (default true; applies only when === false) }
//
// Deliberately a direct SQL update, NOT cart-service.transitionOrder() or
// services/order-actions.ts: those paths fire the buyer receipt / producer
// mail and write trust_events. This one sends no e-mail, writes no
// trust_events row and never touches a payment — an order with a payment row
// that is not canceled/refunded/failed/expired is skipped (has_open_payment).
// Final state: status 'cancelled', cancel_reason 'legacy_cleanup',
// updated_at now, plus one order_events row (actor/role/channel 'admin',
// idempotency_key = the reason). Logs counts only (no buyer data).
const CLOSE_STALE_MAX_IDS = 100;
export const CLOSE_STALE_REASONS: ReadonlySet<string> = new Set(["legacy_cleanup"]);
const CLOSE_STALE_ALLOWED_STATUSES: ReadonlySet<string> = new Set(["pending", "confirmed"]);
const PAYMENT_FINAL_STATUSES: ReadonlySet<string> = new Set(["canceled", "refunded", "failed", "expired"]);

type CloseStaleResult = { order_id: string; result: "would_close" | "closed" | "skipped"; reason?: string; from_status?: string };

router.post("/close-stale", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  const body = req.body || {};
  const ids = body.order_ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > CLOSE_STALE_MAX_IDS
      || !ids.every((x: unknown) => typeof x === "string" && x.trim().length > 0)) {
    res.status(400).json({ success: false, error: `order_ids must be a non-empty array of up to ${CLOSE_STALE_MAX_IDS} order id strings` });
    return;
  }
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!CLOSE_STALE_REASONS.has(reason)) {
    res.status(400).json({ success: false, error: "reason must be \"legacy_cleanup\"" });
    return;
  }
  const olderThanMs = typeof body.older_than === "string" ? Date.parse(body.older_than) : NaN;
  if (!Number.isFinite(olderThanMs)) {
    res.status(400).json({ success: false, error: "older_than must be an ISO date/time string" });
    return;
  }
  if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") {
    res.status(400).json({ success: false, error: "dry_run must be a boolean" });
    return;
  }
  const dryRun = body.dry_run !== false;
  const olderThan = new Date(olderThanMs).toISOString();
  // created_at is SQLite datetime('now') text ("YYYY-MM-DD HH:MM:SS", UTC).
  const olderThanSql = olderThan.slice(0, 19).replace("T", " ");
  const uniqueIds: string[] = Array.from(new Set((ids as string[]).map((x) => x.trim())));

  try {
    const db = _adminOrdersTestDb ?? getDb();
    const getOrder = db.prepare("SELECT id, status, cancel_reason, created_at FROM orders WHERE id = ?");
    let getPayment: any = null;
    try { getPayment = db.prepare("SELECT status FROM payments WHERE order_id = ?"); } catch { getPayment = null; }
    const updOrder = db.prepare(
      "UPDATE orders SET status = 'cancelled', cancel_reason = ?, updated_at = datetime('now') WHERE id = ? AND status = ?"
    );
    const insEvent = db.prepare(`
      INSERT INTO order_events (id, order_id, from_status, to_status, actor, actor_role, channel, idempotency_key, created_at)
      VALUES (?, ?, ?, 'cancelled', 'admin', 'admin', 'admin', ?, datetime('now'))
    `);

    const evaluate = (): Array<CloseStaleResult & { _status?: string }> => uniqueIds.map((id) => {
      const o = getOrder.get(id) as { id: string; status: string; cancel_reason: string | null; created_at: string } | undefined;
      if (!o) return { order_id: id, result: "skipped", reason: "not_found" };
      if (o.status === "cancelled" && o.cancel_reason === reason) return { order_id: id, result: "skipped", reason: "already_closed" };
      if (!CLOSE_STALE_ALLOWED_STATUSES.has(o.status)) return { order_id: id, result: "skipped", reason: `status_not_allowed:${o.status}` };
      if (!(o.created_at < olderThanSql)) return { order_id: id, result: "skipped", reason: "too_new" };
      const p = getPayment ? (getPayment.get(id) as { status: string } | undefined) : undefined;
      if (p && !PAYMENT_FINAL_STATUSES.has(p.status)) return { order_id: id, result: "skipped", reason: "has_open_payment" };
      return { order_id: id, result: dryRun ? "would_close" : "closed", from_status: o.status };
    });

    let results: CloseStaleResult[];
    if (dryRun) {
      results = evaluate();
    } else {
      results = db.transaction(() => {
        const out = evaluate();
        for (const r of out) {
          if (r.result !== "closed") continue;
          const upd = updOrder.run(reason, r.order_id, r.from_status);
          if (upd.changes !== 1) throw new Error(`concurrent status change on ${r.order_id}`);
          insEvent.run(randomUUID(), r.order_id, r.from_status, reason);
        }
        return out;
      })();
    }

    const doneKey = dryRun ? "would_close" : "closed";
    const done = results.filter((r) => r.result === doneKey).length;
    const skipped = results.length - done;
    console.log(`[admin-orders] close-stale dry_run=${dryRun} reason=${reason} ${doneKey}=${done} skipped=${skipped}`);
    res.json({ success: true, dry_run: dryRun, reason, older_than: olderThan, counts: { [doneKey]: done, skipped }, results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

export default router;
