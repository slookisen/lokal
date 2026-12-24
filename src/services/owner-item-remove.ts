// ─── T19b — the owner removes one product ───────────────────────────────────
// dev-request 2026-10-30-rfb-eierportal-testrunde-1, slice T19b. Behind the
// same flag as the price change (owner-item-price OWNER_ITEMS_EDIT_ENABLED).
//
// One transaction: the product leaves the profile list (agent_knowledge.
// products, every entry with its key) and the catalog. A catalog row that a
// cart, a wish or an order names is kept as removed (removed-products.ts), so
// sent orders are unchanged; otherwise it is deleted. A product still on the
// owner's website comes back only as a proposal the owner must approve
// (auto-sync stages new products, it never publishes them).

import { getDb } from "../database/init";
import { knowledgeService } from "./knowledge-service";
import { auditOwnerProductChange, readOwnerProductRows } from "./owner-orderability";
import { currentProductsOf, formatPrice, readCurrentList } from "./product-import/owner-import";
import { OWNER_REMOVED_SOURCE, removedNameNorm } from "./removed-products";

export type RemoveProductResult =
  | { ok: true; in_profile_list: boolean; kept_for_orders: boolean }
  | { ok: false; error: "not_found" };

export function removeOwnerProduct(
  agentId: string,
  productId: string,
  opts: { actorEmail?: string | null; now?: Date } = {},
): RemoveProductResult {
  const db = getDb();
  const row = readOwnerProductRows(db, agentId).find((r) => r.id === productId);
  if (!row) return { ok: false, error: "not_found" };
  const nowIso = (opts.now ?? new Date()).toISOString();
  let inList = false;
  let kept = false;
  db.transaction(() => {
    const { name_norm } = db.prepare("SELECT name_norm FROM products WHERE id = ? AND agent_id = ?").get(productId, agentId) as { name_norm: string };
    const list = readCurrentList(agentId);
    const drop = new Set(currentProductsOf(list).filter((c) => c.key === name_norm).map((c) => c.index));
    if (drop.size > 0) {
      inList = true;
      knowledgeService.upsertKnowledge(agentId, { products: list.filter((_, i) => !drop.has(i)), dataSource: "owner" },
        { ownerPath: true, preStampedProducts: true, verbatimProducts: true });
      knowledgeService.setCuratedFieldLock(agentId, "products", { locked_at: nowIso, by: "owner", request_summary: "eier fjernet en vare i «Varer»" });
    }
    kept = !!db.prepare(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM cart_items WHERE product_id = @id)
                   OR EXISTS (SELECT 1 FROM cart_wishes WHERE chosen_product_id = @id)
                   OR EXISTS (SELECT 1 FROM order_items WHERE product_id = @id)`,
    ).get({ id: productId });
    if (kept) {
      db.prepare(
        `UPDATE products SET availability = 'out_of_stock', source = ?, name_norm = ?, source_url = NULL, updated_at = datetime('now')
          WHERE id = ? AND agent_id = ?`,
      ).run(OWNER_REMOVED_SOURCE, removedNameNorm(name_norm, productId), productId, agentId);
    } else {
      db.prepare("DELETE FROM products WHERE id = ? AND agent_id = ?").run(productId, agentId);
    }
    const price = formatPrice(row.price_nok, row.unit, false, false);
    auditOwnerProductChange(db, agentId, "products.removed", price ? `${row.name}: ${price}` : row.name, null, opts.actorEmail ?? null,
      `owner removed a product (T19b)${kept ? ", catalog row kept for a cart or an order" : ""}`);
  })();
  return { ok: true, in_profile_list: inList, kept_for_orders: kept };
}
