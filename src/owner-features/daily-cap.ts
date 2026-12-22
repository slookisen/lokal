/**
 * The owner's own daily cap (orders.daily_cap) — dev-request
 * 2026-10-30-rfb-eierportal-testrunde-1, T17 (punkt 5).
 *
 * The ONE reader of the cap in force: the order gate (cart-service
 * orderCapReachedV2) and the switch probe both ask here. Returns a whole
 * number 1–100, or null = «Ingen egen grense» (only the platform ceiling and
 * the per-buyer limits apply).
 *
 * null whenever
 *   - ORDER_OWNER_DAILY_CAP_ENABLED or ORDER_CAP_V2_ENABLED is off (nothing is
 *     read then);
 *   - the producer does not have «Mine valg» (feature-tiers `mine_valg`): a
 *     cap the owner can neither see nor change is never applied;
 *   - the stored value is from before the entry went live or not allowed for it
 *     (registry `storedFrom`, resolve.ts), so the old default 10 or an old
 *     out-of-range value is never a hidden cap.
 *
 * Throws on a read error; the order gate catches it and lets the buyer order.
 */
import { isOwnerDailyCapEnabled } from "../services/order-cap-notice";
import { ownerFeatureAccess } from "./feature-tiers";
import { featureValue } from "./resolve";

export function ownerDailyCapFor(agentId: string, opts: { db?: any; env?: NodeJS.ProcessEnv } = {}): number | null {
  const env = opts.env ?? process.env;
  if (!isOwnerDailyCapEnabled(env)) return null;
  if (!ownerFeatureAccess("mine_valg", "rfb", agentId, env).allowed) return null;
  const v = featureValue("rfb", agentId, "orders.daily_cap", { db: opts.db, env });
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100 ? v : null;
}
