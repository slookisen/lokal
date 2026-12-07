/**
 * Cart contact-data sweep — dev-request
 * 2026-09-16-handleliste-med-produsentvalg-og-bestillingsflyt, Slice 1
 * (carts) + skive 2 (orders).
 *
 * Nulls the 5 buyer-contact columns
 * (buyer_name, buyer_email, buyer_phone, delivery_note, contact_consent_at)
 * on TWO independent clocks:
 *
 *   - `carts`: 30 days after the cart's orders ALL reach a TERMINAL status
 *     (declined/completed/cancelled — same terminal set as cart-service.ts's
 *     VALID_TRANSITIONS), or — for a cart that produced no real order at all
 *     (every chosen producer was contact-mode / ineligible) — 30 days after
 *     the cart itself was submitted, since there is no order lifecycle to
 *     wait on. Unchanged from Slice 1.
 *   - `orders` (skive 2 — orders carry their own copy of the same 5 columns,
 *     written by cart-service.ts's submitCart() only when the buyer
 *     consented; see database/init.ts): each order is swept INDEPENDENTLY,
 *     30 days after THAT order's own status reached TERMINAL — regardless of
 *     any sibling order in the same cart. A cart with two producers, one
 *     `completed` 40 days ago and one still `pending`, gets its finished
 *     order's contact copy nulled now even though the cart-level fields
 *     (gated on the "all orders terminal" rule above) do not clear yet.
 *
 * Privacy: this module NEVER logs a buyer_name/buyer_email/buyer_phone
 * value — sweepExpiredCartContactData() returns only cart/order ids (not
 * personal data) and counts, for a caller to log/report on safely.
 *
 * WIRED (dev-request 2026-09-24-mcp-rate-limit-og-personvern-sannhet, C3)
 * into the existing once-daily auto-prune tick in src/index.ts, behind the
 * CART_CONTACT_SWEEP_LIVE env flag (mirrors the CATALOG_SYNC_SCHEDULER_ENABLED
 * -style explicit-opt-in convention already used there). Because this is a
 * REAL deletion job against production buyer data, the scheduler defaults
 * to calling it with `dryRun: true` (count-only, mutates nothing) until that
 * flag is explicitly set to "true" — see the `dryRun` parameter below and
 * src/index.ts's own comment at the call site for the rollout plan. The
 * order-level pass (skive 2) rides the SAME call, same flag, same dryRun.
 */

import { getDb } from "../database/init";

// Module-local test-DB pin, same race-proof idiom as cart-service's
// __setCartTestDb / trust-event-service's __setTrustEventTestDb: production
// always has _sweepTestDb === null → getDb().
let _sweepTestDb: any = null;
export function __setCartContactSweepTestDb(db: any): void {
  _sweepTestDb = db;
}

export interface CartContactSweepResult {
  sweptCartIds: string[];
  sweptCount: number;
  /** skive 2: orders swept on their OWN terminal+30d clock (see module doc). */
  sweptOrderIds: string[];
  sweptOrderCount: number;
  /** True when this call only COUNTED eligible rows and modified nothing. */
  dryRun: boolean;
}

// Mirrors cart-service.ts's VALID_TRANSITIONS: these three statuses have no
// further allowed transition, i.e. terminal.
const TERMINAL_ORDER_STATUSES: ReadonlySet<string> = new Set(["declined", "completed", "cancelled"]);

/**
 * True only when CART_CONTACT_SWEEP_LIVE is exactly the string "true". Single
 * source of truth shared by the scheduler (src/index.ts) and the admin
 * readout (GET /admin/orders/pilot-status) so they cannot drift.
 */
export function isCartContactSweepLive(): boolean {
  return process.env.CART_CONTACT_SWEEP_LIVE === "true";
}

/** In-memory last-run record; null until the first run after a restart. */
interface CartContactSweepLastRun {
  last_run_at: string;
  dry_run: boolean;
  swept_count: number;
  swept_order_count: number;
}
let _lastRun: CartContactSweepLastRun | null = null;

/** Records the outcome of a sweep run (dry or live). Counts only, no PII. */
export function recordCartContactSweepRun(result: CartContactSweepResult, at: Date = new Date()): void {
  _lastRun = {
    last_run_at: at.toISOString(),
    dry_run: result.dryRun,
    swept_count: result.sweptCount,
    swept_order_count: result.sweptOrderCount,
  };
}

/** Test seam: forget the recorded run (as after a restart). */
export function __resetCartContactSweepLastRun(): void {
  _lastRun = null;
}

/** Admin status block: booleans, numbers, null and one timestamp only. */
export function getCartContactSweepStatus(): {
  live: boolean;
  last_run_at: string | null;
  last_dry_run: boolean | null;
  last_swept_count: number | null;
  last_swept_order_count: number | null;
} {
  return {
    live: isCartContactSweepLive(),
    last_run_at: _lastRun ? _lastRun.last_run_at : null,
    last_dry_run: _lastRun ? _lastRun.dry_run : null,
    last_swept_count: _lastRun ? _lastRun.swept_count : null,
    last_swept_order_count: _lastRun ? _lastRun.swept_order_count : null,
  };
}

/**
 * Nulls buyer contact fields on every `carts` row AND every `orders` row
 * eligible per the rules in this file's module doc comment. Pure/idempotent:
 * a row with nothing left to null (already swept, or never had contact
 * fields — e.g. an MCP-only cart/order from before this feature) is never
 * selected, so re-running costs nothing. `now` is injectable for tests;
 * real callers should omit it.
 *
 * `dryRun` (default false): when true, candidates are found and returned
 * exactly as normal (same ids/counts a real run would report) but NO row is
 * written — a safe way to see what a real run WOULD delete before enabling
 * it for real. See src/index.ts's scheduler wiring, which defaults to dryRun
 * until CART_CONTACT_SWEEP_LIVE=true is set.
 */
export function sweepExpiredCartContactData(
  cutoffDays: number = 30,
  now: Date = new Date(),
  dryRun: boolean = false
): CartContactSweepResult {
  const db = _sweepTestDb ?? getDb();
  const cutoff = new Date(now.getTime() - cutoffDays * 24 * 60 * 60 * 1000);
  // SQLite datetime('now')-style "YYYY-MM-DD HH:MM:SS" (UTC, no offset) —
  // matches every updated_at/created_at column written via datetime('now')
  // in this schema, so plain string comparison is a valid chronological
  // comparison (same convention cart-service-supply-graph.test.ts's sqlTs()
  // fixture helper documents).
  const cutoffStr = cutoff.toISOString().slice(0, 19).replace("T", " ");

  const cartCandidates = db.prepare(`
    SELECT id, updated_at
    FROM carts
    WHERE status = 'submitted'
      AND (buyer_name IS NOT NULL OR buyer_email IS NOT NULL OR buyer_phone IS NOT NULL
           OR delivery_note IS NOT NULL OR contact_consent_at IS NOT NULL)
  `).all() as Array<{ id: string; updated_at: string }>;

  // skive 2: orders carry their own copy of the same 5 columns — swept
  // independently, per order, on ITS OWN terminal+30d clock (never gated on
  // sibling orders in the same cart, unlike the cart-level rule above).
  const orderCandidates = db.prepare(`
    SELECT id, status, updated_at
    FROM orders
    WHERE (buyer_name IS NOT NULL OR buyer_email IS NOT NULL OR buyer_phone IS NOT NULL
           OR delivery_note IS NOT NULL OR contact_consent_at IS NOT NULL)
  `).all() as Array<{ id: string; status: string; updated_at: string }>;

  const sweptCartIds: string[] = [];
  const sweptOrderIds: string[] = [];
  if (!cartCandidates.length && !orderCandidates.length) {
    return { sweptCartIds, sweptCount: 0, sweptOrderIds, sweptOrderCount: 0, dryRun };
  }

  const ordersByCartStmt = db.prepare(`SELECT status, updated_at FROM orders WHERE cart_id = ?`);
  const nullOutCartStmt = db.prepare(`
    UPDATE carts
    SET buyer_name = NULL, buyer_email = NULL, buyer_phone = NULL,
        delivery_note = NULL, contact_consent_at = NULL
    WHERE id = ?
  `);
  const nullOutOrderStmt = db.prepare(`
    UPDATE orders
    SET buyer_name = NULL, buyer_email = NULL, buyer_phone = NULL,
        delivery_note = NULL, contact_consent_at = NULL
    WHERE id = ?
  `);

  // Candidate detection is IDENTICAL whether or not this is a dry run — only
  // whether the UPDATEs actually run differs, so a dry-run's ids report
  // exactly what a real run would sweep, before anything is written.
  const applyToEligibleRows = () => {
    for (const cart of cartCandidates) {
      const orders = ordersByCartStmt.all(cart.id) as Array<{ status: string; updated_at: string }>;
      let eligible: boolean;
      if (orders.length > 0) {
        const allTerminal = orders.every((o) => TERMINAL_ORDER_STATUSES.has(o.status));
        if (!allTerminal) {
          eligible = false;
        } else {
          const latestUpdate = orders.reduce((m, o) => (o.updated_at > m ? o.updated_at : m), orders[0]!.updated_at);
          eligible = latestUpdate <= cutoffStr;
        }
      } else {
        // No orders at all: every chosen producer in this cart was
        // contact-mode or ineligible — no order lifecycle exists to wait
        // on, so the cart's own submit time is the clock.
        eligible = cart.updated_at <= cutoffStr;
      }
      if (eligible) {
        if (!dryRun) nullOutCartStmt.run(cart.id);
        sweptCartIds.push(cart.id);
      }
    }

    for (const order of orderCandidates) {
      if (TERMINAL_ORDER_STATUSES.has(order.status) && order.updated_at <= cutoffStr) {
        if (!dryRun) nullOutOrderStmt.run(order.id);
        sweptOrderIds.push(order.id);
      }
    }
  };

  if (dryRun) {
    // No mutation at all in a dry run — deliberately NOT wrapped in
    // db.transaction() (that API implies a write scope) even though
    // applyToEligibleRows() itself never calls an UPDATE here.
    applyToEligibleRows();
  } else {
    const tx = db.transaction(applyToEligibleRows);
    tx();
  }

  return {
    sweptCartIds,
    sweptCount: sweptCartIds.length,
    sweptOrderIds,
    sweptOrderCount: sweptOrderIds.length,
    dryRun,
  };
}
