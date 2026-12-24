// ─── T19a — the owner changes one product's price and unit ─────────────────
// dev-request 2026-10-30-rfb-eierportal-testrunde-1, slice T19a. Behind
// OWNER_ITEMS_EDIT_ENABLED ("1"/"true", read at call time, default off) on
// top of ownerOrderabilityPortalEnabledFor().
//
// One transaction: the catalog row (`products`) and, when the profile list
// (agent_knowledge.products) has the product, that one entry. The row gets
// source 'owner', so scraped input never takes the price back (product-
// catalog-sync keepOwnerPrice); the entry gets `ownerPriceAt`, so the weekly
// website update leaves its price and unit alone (auto-sync planAutoSync). A
// product the owner had not confirmed before also gets `ownerPriceOnly`: that
// update does not set it out of stock or count it as missing (T19b).
// Never a stock statement: the availability columns are not written.

import { getDb } from "../database/init";
import { orderabilityReasons } from "./cart-service";
import { OWNER_PRODUCT_SOURCES, knowledgeService, stampProductSources, type ProductInfo } from "./knowledge-service";
import {
  NOT_CONFIRMABLE, auditOwnerProductChange, invalidFields, ownerOrderabilityPortalEnabledFor, parseOwnerPrice, readOwnerProductRows,
  type OwnerProductField,
} from "./owner-orderability";
import { parsePriceNok } from "./product-catalog-sync";
import { currentProductsOf, formatPrice, readCurrentList } from "./product-import/owner-import";
import { validateProducerList } from "../routes/marketplace-catalog";

export const OWNER_ITEMS_EDIT_FLAG = "OWNER_ITEMS_EDIT_ENABLED";

export function ownerItemsEditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[OWNER_ITEMS_EDIT_FLAG];
  return v === "1" || v === "true";
}

export function ownerItemsEditEnabledFor(agentId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return ownerItemsEditEnabled(env) && ownerOrderabilityPortalEnabledFor(agentId, env);
}

/** The profile list's price text; without the unit if the unit would make it read as another number («2-3»). */
export function ownerPriceText(price: number, unit: string | null): string {
  const text = formatPrice(price, unit, false, false)!;
  return parsePriceNok(text) === price ? text : formatPrice(price, null, false, false)!;
}

export type SetPriceResult =
  | { ok: true; in_profile_list: boolean }
  | { ok: false; error: "not_found" | "not_editable" }
  | { ok: false; error: "invalid"; fields: OwnerProductField[] };

export function setOwnerProductPrice(
  agentId: string,
  productId: string,
  input: { price?: unknown; unit?: unknown },
  opts: { actorEmail?: string | null; now?: Date } = {},
): SetPriceResult {
  const db = getDb();
  const row = readOwnerProductRows(db, agentId).find((r) => r.id === productId);
  if (!row) return { ok: false, error: "not_found" };
  const now = opts.now ?? new Date();
  const reasons = orderabilityReasons(db, row, now, { eligible: true, reasons: [] }).reasons;
  if (reasons.some((x) => NOT_CONFIRMABLE.has(x.code))) return { ok: false, error: "not_editable" };
  // The «Legg til vare» rules; the stored name is not under validation here.
  const unitText = typeof input.unit === "string" ? input.unit.trim() : "";
  const v = validateProducerList([{ name: "vare", price_nok: parseOwnerPrice(input.price), unit: unitText || undefined }]);
  if (!v.ok) return { ok: false, error: "invalid", fields: invalidFields(v.errors) };
  const { price_nok: price, unit } = v.products[0];

  const nowIso = now.toISOString();
  let inList = false;
  db.transaction(() => {
    const { name_norm } = db.prepare("SELECT name_norm FROM products WHERE id = ? AND agent_id = ?").get(productId, agentId) as { name_norm: string };
    db.prepare(
      `UPDATE products SET price_nok = ?, unit = ?, source = 'owner', source_url = NULL, fetched_at = NULL,
              owner_confirmed_at = ?, updated_at = datetime('now')
        WHERE id = ? AND agent_id = ?`,
    ).run(price, unit, nowIso, productId, agentId);
    const list = readCurrentList(agentId).slice();
    const cur = currentProductsOf(list).find((c) => c.key === name_norm);
    if (cur) {
      inList = true;
      // `unit` (a customer-service entry) would be stale; the unit is in the price text.
      const { unit: _unit, ...base } = list[cur.index];
      const entry: ProductInfo = {
        ...base, name: cur.name, price: ownerPriceText(price, unit), priceUnit: "kr", source: "owner_manual", ownerPriceAt: nowIso,
      };
      if (!(OWNER_PRODUCT_SOURCES as readonly unknown[]).includes(base.source)) entry.ownerPriceOnly = true;
      list[cur.index] = stampProductSources([entry], true, nowIso)[0];
      knowledgeService.upsertKnowledge(agentId, { products: list, dataSource: "owner" }, { ownerPath: true, preStampedProducts: true, verbatimProducts: true });
      knowledgeService.setCuratedFieldLock(agentId, "products", { locked_at: nowIso, by: "owner", request_summary: "eier endret pris i «Varer»" });
    }
    const text = (p: number | null, u: string | null) => formatPrice(p, u, false, false) ?? null;
    auditOwnerProductChange(db, agentId, "products.price", text(row.price_nok, row.unit), text(price, unit), opts.actorEmail ?? null, `owner set price: ${row.name} (T19a)`);
  })();
  return { ok: true, in_profile_list: inList };
}
