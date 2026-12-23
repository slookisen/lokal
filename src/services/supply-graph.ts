/**
 * supply-graph.ts — Supply-graph v1, Slice 1 (dev-request
 * 2026-07-13-supply-graph-v1).
 *
 * Backend/data-layer only in this slice: no HTTP route wiring, no
 * owner-portal / auth changes. Two pieces:
 *
 *   1. computeEffectiveAvailability() — a pure function that decides whether
 *      a product's stored `availability` value is still trustworthy enough
 *      to show, or has gone stale because a producer set it themselves and
 *      then went quiet. Enrichment-sourced rows (the overwhelming majority
 *      today — there is no producer input yet) always pass through
 *      unchanged; only `producer_dashboard`-sourced rows can go stale.
 *
 *   2. setProducerAvailability() — the write path a future owner-portal
 *      endpoint will call. Mirrors the id-linking pattern already used by
 *      getCatalogProductIdMap() in src/routes/mcp.ts: look up the ONE
 *      products row for (agent_id, name_norm), then update it, scoping the
 *      UPDATE's WHERE to both id AND agent_id so a producer can never touch
 *      another agent's product.
 *
 * Both functions are exported for direct unit testing
 * (src/services/supply-graph.test.ts) and are not yet called from any route.
 */

import { getDb } from "../database/init";
import { notRemovedSql } from "./removed-products";

// ─── Config ─────────────────────────────────────────────────────────────
// Default staleness window, in days, past which a producer_dashboard-sourced
// availability value is no longer trusted and is reported as 'unknown'.
// Overridable via env SUPPLY_GRAPH_STALE_DAYS. Read at call time (not module
// load) so it always reflects the running configuration — same pattern as
// getRetentionWindowDays() in src/services/traffic-stats.ts.
const DEFAULT_SUPPLY_GRAPH_STALE_DAYS = 14;

export function getSupplyGraphStaleDays(): number {
  const raw = process.env.SUPPLY_GRAPH_STALE_DAYS;
  const n = raw != null ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SUPPLY_GRAPH_STALE_DAYS;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// ─── Timestamp parsing ──────────────────────────────────────────────────
// products.availability_updated_at is written via SQLite's datetime('now'),
// which yields "YYYY-MM-DD HH:MM:SS" (space-separated, UTC, no offset).
// `new Date(...)` parses that form inconsistently across JS engines (some
// treat it as local time), so normalize to a real ISO-8601 UTC string first.
// Also accepts already-ISO strings (e.g. from tests) unchanged.
function parseTimestamp(ts: string): Date {
  let s = ts.trim();
  if (s.includes(" ") && !s.includes("T")) s = s.replace(" ", "T");
  if (!/Z$|[+-]\d{2}:?\d{2}$/.test(s)) s = s + "Z";
  return new Date(s);
}

/**
 * Decide the availability value that should actually be shown for a
 * product, given its raw stored value plus provenance.
 *
 * - `source === 'producer_dashboard'` AND `availabilityUpdatedAt` is more
 *   than `getSupplyGraphStaleDays()` days older than `now` (or is `null` —
 *   treated as maximally stale, since it means "never producer-set") →
 *   `'unknown'`.
 * - Everything else (fresh producer_dashboard rows, and ALL
 *   enrichment-sourced rows regardless of age — there is no producer input
 *   to go stale yet) → `availability` unchanged.
 */
export function computeEffectiveAvailability(
  availability: string,
  availabilityUpdatedAt: string | null,
  source: string,
  now: Date
): string {
  if (source !== "producer_dashboard") return availability;

  if (!availabilityUpdatedAt) return "unknown";

  const updatedAt = parseTimestamp(availabilityUpdatedAt);
  if (Number.isNaN(updatedAt.getTime())) return "unknown";

  const ageDays = (now.getTime() - updatedAt.getTime()) / MS_PER_DAY;
  if (ageDays > getSupplyGraphStaleDays()) return "unknown";

  return availability;
}

/**
 * When a producer_dashboard-sourced availability stops being trusted by
 * computeEffectiveAvailability(): `availabilityUpdatedAt` + the staleness
 * window. null when there is no (parseable) timestamp. Pure; read-only helper
 * for the owner portal (dev-request rfb-bestillinger B1), never used by a gate.
 */
export function producerStockExpiresAt(availabilityUpdatedAt: string | null): Date | null {
  if (!availabilityUpdatedAt) return null;
  const updatedAt = parseTimestamp(availabilityUpdatedAt);
  if (Number.isNaN(updatedAt.getTime())) return null;
  return new Date(updatedAt.getTime() + getSupplyGraphStaleDays() * MS_PER_DAY);
}

// ─── B2b-1: soft expiry (dev-request 2026-10-28-rfb-bestillinger-fra-start-
// til-slutt-for-eier, «B2b — myk utløp») ─────────────────────────────────
// With the soft-expiry rule active for a profile (STOCK_SOFT_EXPIRY_ENABLED
// AND the profile on the owner-features allowlist, see
// services/stock-soft-expiry.ts), a producer_dashboard 'in_stock' row older
// than getSupplyGraphStaleDays() stays 'in_stock' until
// getSupplyGraphHardStaleDays() (default 60, env SUPPLY_GRAPH_HARD_STALE_DAYS),
// but carries the date it was last confirmed and needs the producer's
// confirmation of the order. Past the hard window it expires as today.
// Rule off → evaluateStockFreshness() is computeEffectiveAvailability().
const DEFAULT_SUPPLY_GRAPH_HARD_STALE_DAYS = 60;

/** The hard window in days (never shorter than the staleness window). */
export function getSupplyGraphHardStaleDays(): number {
  const raw = process.env.SUPPLY_GRAPH_HARD_STALE_DAYS;
  const n = raw != null ? parseInt(raw, 10) : NaN;
  const hard = Number.isFinite(n) && n > 0 ? n : DEFAULT_SUPPLY_GRAPH_HARD_STALE_DAYS;
  return Math.max(hard, getSupplyGraphStaleDays());
}

export interface StockFreshness {
  /** The effective availability (as computeEffectiveAvailability, or 'in_stock' in the soft window). */
  availability: string;
  /** Soft window only: when the producer last confirmed or changed the row (ISO); else null. */
  stock_confirmed_at: string | null;
  /** Soft window only: the order holds only once the producer confirms the item is in stock. */
  needs_producer_confirmation: boolean;
}

/**
 * computeEffectiveAvailability() plus the B2b-1 soft window. `softExpiry`
 * false → exactly computeEffectiveAvailability() with no flags.
 */
export function evaluateStockFreshness(
  availability: string,
  availabilityUpdatedAt: string | null,
  source: string,
  now: Date,
  softExpiry: boolean,
): StockFreshness {
  const effective = computeEffectiveAvailability(availability, availabilityUpdatedAt, source, now);
  if (softExpiry && effective !== availability && source === "producer_dashboard" && availability === "in_stock" && availabilityUpdatedAt) {
    const updatedAt = parseTimestamp(availabilityUpdatedAt);
    if (!Number.isNaN(updatedAt.getTime())) {
      const ageDays = (now.getTime() - updatedAt.getTime()) / MS_PER_DAY;
      if (ageDays > getSupplyGraphStaleDays() && ageDays <= getSupplyGraphHardStaleDays()) {
        return { availability: "in_stock", stock_confirmed_at: updatedAt.toISOString(), needs_producer_confirmation: true };
      }
    }
  }
  return { availability: effective, stock_confirmed_at: null, needs_producer_confirmation: false };
}

/** B2b-1: when a producer_dashboard status stops counting under the soft rule (`availabilityUpdatedAt` + the hard window). */
export function producerStockHardExpiresAt(availabilityUpdatedAt: string | null): Date | null {
  if (!availabilityUpdatedAt) return null;
  const updatedAt = parseTimestamp(availabilityUpdatedAt);
  if (Number.isNaN(updatedAt.getTime())) return null;
  return new Date(updatedAt.getTime() + getSupplyGraphHardStaleDays() * MS_PER_DAY);
}

// Skive 4b (S9): a row the admin confirmed with the producer
// ('admin_producer_confirmed') keeps that source when the producer changes the
// stock status in the portal. The write path only updates availability and its
// timestamp then; resetting the source to 'producer_dashboard' would drop the
// catalog sync's protection of the confirmed price and category.
export type SetProducerAvailabilityResult =
  | { success: true; productId: string }
  | { success: false; reason: "not_found" };

/**
 * Producer-facing write path (not yet wired to any route in this slice —
 * a future owner-portal endpoint will call this). Finds the ONE products
 * row belonging to `agentId` whose name_norm exactly matches
 * `productNameNorm` (mirrors getCatalogProductIdMap() in src/routes/mcp.ts),
 * then updates its availability, marking it producer_dashboard-sourced with
 * a fresh timestamp. Never throws — any lookup/update failure resolves to
 * `{success:false, reason:'not_found'}`.
 */
export function setProducerAvailability(
  agentId: string,
  productNameNorm: string,
  availability: string,
  db?: any
): SetProducerAvailabilityResult {
  try {
    const conn = db ?? getDb();

    const rows = conn
      .prepare("SELECT id, name_norm FROM products WHERE agent_id = ?")
      .all(agentId) as Array<{ id: string; name_norm: string }>;

    const match = rows.find((r) => r.name_norm === productNameNorm);
    if (!match) return { success: false, reason: "not_found" };

    conn
      .prepare(
        `UPDATE products
            SET availability = ?,
                availability_updated_at = datetime('now'),
                availability_source = CASE WHEN availability_source = 'admin_producer_confirmed'
                                          THEN availability_source ELSE 'producer_dashboard' END,
                updated_at = datetime('now')
          WHERE id = ? AND agent_id = ?`
      )
      .run(availability, match.id, agentId);

    return { success: true, productId: match.id };
  } catch {
    return { success: false, reason: "not_found" };
  }
}

/**
 * Producer-facing write path keyed by `productId` instead of
 * `(agentId, productNameNorm)` — used by
 * `PATCH /agents/:id/products/:productId/availability`
 * (dev-request 2026-07-13-supply-graph-v1, salvage slice). Mirrors
 * setProducerAvailability()'s shape/style/never-throws contract exactly:
 * verify the product exists AND belongs to `agentId` first, then run the
 * same scoped UPDATE (WHERE id AND agent_id) so a producer can never touch
 * another agent's product. Never throws — any lookup/update failure
 * resolves to `{success:false, reason:'not_found'}`.
 */
export function setProducerAvailabilityByProductId(
  agentId: string,
  productId: string,
  availability: string,
  db?: any
): SetProducerAvailabilityResult {
  try {
    const conn = db ?? getDb();

    const match = conn
      .prepare(`SELECT id FROM products WHERE id = ? AND agent_id = ? AND ${notRemovedSql()}`)
      .get(productId, agentId) as { id: string } | undefined;
    if (!match) return { success: false, reason: "not_found" };

    conn
      .prepare(
        `UPDATE products
            SET availability = ?,
                availability_updated_at = datetime('now'),
                availability_source = CASE WHEN availability_source = 'admin_producer_confirmed'
                                          THEN availability_source ELSE 'producer_dashboard' END,
                updated_at = datetime('now')
          WHERE id = ? AND agent_id = ?`
      )
      .run(availability, match.id, agentId);

    return { success: true, productId: match.id };
  } catch {
    return { success: false, reason: "not_found" };
  }
}
