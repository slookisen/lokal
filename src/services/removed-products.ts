// ─── T19b — a product the owner removed, while an order still names it ──────
// dev-request 2026-10-30-rfb-eierportal-testrunde-1. A catalog row that a
// cart, a wish or an order points at cannot be deleted (the order pages read
// its unit), so the owner's removal keeps it as source 'owner_removed': out of
// stock, and under a name_norm no product name can have, so the catalog sync
// never updates it and the owner can add the same product again.
// Every list of a producer's products leaves such rows out.

export const OWNER_REMOVED_SOURCE = "owner_removed";

/** The WHERE condition for «not removed by the owner» (`alias` = the products table's alias). */
export function notRemovedSql(alias = ""): string {
  return `${alias ? `${alias}.` : ""}source <> '${OWNER_REMOVED_SOURCE}'`;
}

/** Contains a newline, which normalizeName() turns into a space: never equal to a product's own key. */
export function removedNameNorm(nameNorm: string, productId: string): string {
  return `${nameNorm}\n[fjernet ${productId}]`;
}
