/**
 * The guard around automatic confirmation (orders.auto_confirm) — dev-request
 * 2026-10-30-rfb-eierportal-testrunde-1, T18b-3a («Vern» in «B5-tillegg» of
 * 2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier).
 *
 * The rule: of the producer's last 10 automatically confirmed orders within
 * the last 30 days, the producer cancelled at least 3 (cancel_reason
 * 'producer_cancelled' = «Varen er utsolgt» / «Jeg kan ikke levere likevel»).
 * Then «Mine ordrer» and the row in «Mine valg» ask whether the owner would
 * rather confirm each order, and the admin gets one alert. Nothing is ever
 * switched off automatically.
 *
 * Only while the owner has automatic confirmation on (the flag, a live
 * registry entry, «Mine valg» and the owner's own choice: the same check as
 * the decision, ownerHasAutoConfirmOn). With the flag off nothing is read.
 *
 * order_auto_confirm_guard, one row per producer:
 *   kept_at    : the owner answered «Behold automatisk». Only orders created
 *                after it count from then on, so the question comes back only
 *                for a new series.
 *   alerted_at : the admin was told. Told again only after a later kept_at.
 */

import { getDb } from "../database/init";
import { resolveOwnerFeature } from "../owner-features/resolve";
import { ownerHasAutoConfirmOn } from "./order-auto-confirm";
import { isOrderAutoConfirmEnabled } from "./order-lifecycle";

export const AUTO_CONFIRM_GUARD_ORDERS = 10;
export const AUTO_CONFIRM_GUARD_CANCELLED = 3;
export const AUTO_CONFIRM_GUARD_DAYS = 30;

/** The owner's texts (Norwegian, from the dev-request; `kept` is the answer after «Behold automatisk»). */
export const AUTO_CONFIRM_GUARD_TEXTS = {
  question: (g: AutoConfirmGuard): string =>
    `Du har kansellert ${g.cancelled} av de siste ${g.of} bestillingene som ble bekreftet automatisk. Vil du heller bekrefte hver bestilling selv?`,
  manual: "Bekreft selv i stedet",
  keep: "Behold automatisk",
  kept: "Bestillinger bekreftes fortsatt automatisk.",
} as const;

export interface AutoConfirmGuard { cancelled: number; of: number }

interface GuardOptions { db?: any; now?: Date; env?: NodeJS.ProcessEnv }

const stamp = (d: Date): string => d.toISOString().slice(0, 19).replace("T", " ");
const windowStart = (now: Date): string => stamp(new Date(now.getTime() - AUTO_CONFIRM_GUARD_DAYS * 86_400_000));

/** Throws on a read error. */
function readGuard(agentId: string, db: any, now: Date, env: NodeJS.ProcessEnv): AutoConfirmGuard | null {
  if (!ownerHasAutoConfirmOn(agentId, db, env)) return null;
  // Locked on by the admin: the owner cannot switch it off, so there is nothing to ask.
  if (!resolveOwnerFeature("rfb", agentId, "orders.auto_confirm", { db, env }).changeable) return null;
  const rows = db.prepare(`
    SELECT o.status, o.cancel_reason FROM orders o
    LEFT JOIN order_auto_confirm_guard g ON g.agent_id = o.agent_id
    WHERE o.agent_id = ? AND o.confirm_source = 'auto'
      AND datetime(o.created_at) >= ? AND (g.kept_at IS NULL OR datetime(o.created_at) > g.kept_at)
    ORDER BY datetime(o.created_at) DESC, o.rowid DESC
    LIMIT ${AUTO_CONFIRM_GUARD_ORDERS}
  `).all(agentId, windowStart(now)) as Array<{ status: string; cancel_reason: string | null }>;
  const cancelled = rows.filter((r) => r.status === "cancelled" && r.cancel_reason === "producer_cancelled").length;
  return cancelled >= AUTO_CONFIRM_GUARD_CANCELLED ? { cancelled, of: rows.length } : null;
}

/** What to ask the owner about, or null (also on any error). Read-only; never throws. */
export function autoConfirmGuardFor(agentId: string, opts: GuardOptions = {}): AutoConfirmGuard | null {
  const env = opts.env ?? process.env;
  if (!isOrderAutoConfirmEnabled(env)) return null;
  try {
    return readGuard(agentId, opts.db ?? getDb(), opts.now ?? new Date(), env);
  } catch (err) {
    console.error(`[order-auto-confirm-guard] read failed agent=${agentId}:`, (err as any)?.message ?? "error");
    return null;
  }
}

/** «Behold automatisk». False = there was no question to answer (nothing is written). */
export function keepAutoConfirm(agentId: string, opts: GuardOptions = {}): boolean {
  const now = opts.now ?? new Date();
  const db = opts.db ?? getDb();
  if (!autoConfirmGuardFor(agentId, { ...opts, db, now })) return false;
  db.prepare(`
    INSERT INTO order_auto_confirm_guard (agent_id, kept_at) VALUES (?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET kept_at = excluded.kept_at
  `).run(agentId, stamp(now));
  return true;
}

/**
 * The producers the admin has not been told about yet (the hourly
 * order-followups job). Each is claimed before it is returned, so
 * overlapping runs tell the admin once.
 */
export function claimAutoConfirmGuardAlerts(opts: GuardOptions = {}): Array<AutoConfirmGuard & { agent_id: string; producer_name: string | null }> {
  const env = opts.env ?? process.env;
  if (!isOrderAutoConfirmEnabled(env)) return [];
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date();
  const candidates = db.prepare(`
    SELECT o.agent_id, a.name AS producer_name FROM orders o INNER JOIN agents a ON a.id = o.agent_id
    WHERE o.confirm_source = 'auto' AND o.status = 'cancelled' AND o.cancel_reason = 'producer_cancelled' AND datetime(o.created_at) >= ?
    GROUP BY o.agent_id HAVING COUNT(*) >= ${AUTO_CONFIRM_GUARD_CANCELLED}
    ORDER BY o.agent_id
  `).all(windowStart(now)) as Array<{ agent_id: string; producer_name: string | null }>;
  const out: Array<AutoConfirmGuard & { agent_id: string; producer_name: string | null }> = [];
  for (const c of candidates) {
    const guard = autoConfirmGuardFor(c.agent_id, { db, now, env });
    if (!guard) continue;
    const claimed = db.prepare(`
      INSERT INTO order_auto_confirm_guard (agent_id, alerted_at) VALUES (?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET alerted_at = excluded.alerted_at
        WHERE order_auto_confirm_guard.alerted_at IS NULL OR order_auto_confirm_guard.alerted_at <= order_auto_confirm_guard.kept_at
    `).run(c.agent_id, stamp(now));
    if (claimed.changes === 1) out.push({ ...c, ...guard });
  }
  return out;
}

export interface AutoConfirmStats {
  enabled: boolean;
  window_days: number;
  /** Orders created in the window with confirm_source 'auto', whatever happened to them later. */
  confirmed: number;
  /** Of those, the cancelled ones by who cancelled. `other` = any other reason. */
  cancelled: { producer: number; buyer: number; no_show: number; other: number };
}

/** Automatically confirmed orders in the last 30 days (GET /admin/orders/pilot-status). Counts only, also with the flag off. */
export function autoConfirmStats(opts: GuardOptions = {}): AutoConfirmStats {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT status, cancel_reason, COUNT(*) AS n FROM orders
    WHERE confirm_source = 'auto' AND datetime(created_at) >= ? GROUP BY status, cancel_reason
  `).all(windowStart(opts.now ?? new Date())) as Array<{ status: string; cancel_reason: string | null; n: number }>;
  const out: AutoConfirmStats = {
    enabled: isOrderAutoConfirmEnabled(opts.env ?? process.env), window_days: AUTO_CONFIRM_GUARD_DAYS,
    confirmed: 0, cancelled: { producer: 0, buyer: 0, no_show: 0, other: 0 },
  };
  for (const r of rows) {
    out.confirmed += r.n;
    if (r.status !== "cancelled") continue;
    const by = r.cancel_reason === "producer_cancelled" ? "producer" : r.cancel_reason === "buyer_cancelled" ? "buyer"
      : r.cancel_reason === "no_show" ? "no_show" : "other";
    out.cancelled[by] += r.n;
  }
  return out;
}
