// ─── Product import: candidate rules after extraction (PURE) ────────────────
//
// dev-request 2026-10-21-rfb-produktimport-fra-egen-nettside, Skive 1 —
// accuracy fixes after the prod measurement 2026-10-29 (70.6 % correct
// among priced candidates; A2A reports/2026-10-29-produktimport-maaling.md).
// Applied to every tier's candidates before dedupe/cap, deterministic,
// whatever a parser or the model returned:
//
//   excluded_service       the row is a service / experience / event by the
//                          SAME classifier the cart/order gate uses
//                          (cart-item-ban.ts classifyCartItemBan, F9). It is
//                          removed from products and listed in `excluded`.
//   excluded_check_failed  the classifier threw: fail-closed like the gate.
//   flag_alcohol           the gate's alcohol kind: kept (it is a real
//                          product with a real price), only marked so a
//                          re-measurement can see it.
//   flag_alcohol_category  one of the shop's OWN labels (a WooCommerce
//                          category, Shopify's product_type or a tag) is a
//                          drink category that makes the gate's verdict
//                          alcohol where the name alone does not
//                          («Fjellbekk 0,33 l» in «Bryggeriet» or «Øl og
//                          cider»). A label that only mentions a drink
//                          («Passer til vin», «Til øl», «Akevittmat») does
//                          not count, and no label marks a name that is food
//                          («Sjokolade» tagged «Gin»); see
//                          shopCategorySaysAlcohol. The candidate carries
//                          the mark to the publish check (owner-import
//                          publishBlockReason), which refuses it as alcohol:
//                          the category is not stored on the candidate or
//                          the product, so this mark is how it follows the
//                          candidate (dev-request
//                          2026-11-29-rfb-alkoholregel-kjenner-ikke-igjen-olnavn).
//   price_placeholder_dropped  «kommer høsten» / «coming soon» → no price.
//   price_zero_dropped     a price of 0 is never a real price → no price.
//
// Subscriptions and gift cards (dev-request 2026-11-29-rfb-vareforslag-uten-
// abonnement-og-gavekort-og-hel-liste-i-rapporten, points 1–3). Import only:
// the order gate (cart-item-ban.ts) is not changed.
//   excluded_subscription  «abonnement» / «subscription» in the name (also as
//                          part of a word: «Kaffiabonnement»), or the shop's
//                          own category / product_type / tag says so, or the
//                          shop marks it as one (WooCommerce type
//                          subscription / variable-subscription; Shopify
//                          requires_selling_plan). Sent by post, never picked up.
//   excluded_gift_card     «gavekort» / «gåvekort» / «gift card» in the name
//                          or the shop's category, or Shopify's own gift card
//                          flag. Gift PACKS («Gaveeske», «Julekoffert») stay.
//
// Round 2 (prod measurement 2026-10-30, A2A reports/2026-10-30-produktimport-
// maaling-2.md), set where the price is read (./association.ts, the parsers):
//   price_not_at_name      the LLM price is not at the name: not in its own
//                          element/line nor right after it in its product
//                          block (or it sits in another product's block, or
//                          is a shared «X eller Y … kr N» price for others).
//   price_reanchored       the model's price was not at the name, but the
//                          name's own product block shows exactly one price:
//                          that one is used, verbatim from the page.
//   price_blog_source_dropped  the price only stands on a blog post (date in
//                          the URL, article/blog markup) → no price.
//   price_excl_vat         the price is marked «ekskl. mva.»: kept, with
//                          `price_excl_vat: true` and the mark in price_text.
//
// Every rule that fires is recorded in the candidate's `rules`, and every
// excluded candidate in the result's `excluded`, so the dry run can be
// audited candidate by candidate.

import { classifyCartItemBan, isDrinkCategoryLabel, isFoodName } from "../cart-item-ban";
import { isComingSoonPlaceholder, statesExclVat } from "./normalize";
import type { ProductCandidate, ProductImportTier } from "./structured";

export type CandidateRule =
  | "price_zero_dropped"
  | "price_placeholder_dropped"
  | "price_not_purchasable"
  | "price_multiple_lowest"
  | "unit_pack_weight"
  | "unit_unstated_dropped"
  | "flag_alcohol"
  | "flag_alcohol_category"
  | "price_not_at_name"
  | "price_reanchored"
  | "price_blog_source_dropped"
  | "price_excl_vat";

export type ExclusionReason =
  | "excluded_service"
  | "excluded_event_category"
  | "excluded_password_protected"
  | "excluded_check_failed"
  | "excluded_subscription"
  | "excluded_gift_card";

export interface ExcludedCandidate {
  name: string;
  source_url: string;
  tier: ProductImportTier;
  reason: ExclusionReason;
  /** The price as the source had it (before any rule), when there was one. */
  raw_price_text: string | null;
}

/** Drop the price of a candidate (the unit is the price's unit, so it goes too). */
export function dropPrice(c: ProductCandidate, rule: CandidateRule): void {
  c.price_nok = null;
  c.price_text = "";
  c.price_is_from = false;
  c.unit = null;
  // The VAT mark belongs to the price that is gone.
  if (c.price_excl_vat) {
    delete c.price_excl_vat;
    c.rules = c.rules.filter((r) => r !== "price_excl_vat");
  }
  if (!c.rules.includes(rule)) c.rules.push(rule);
}

/**
 * The candidate's price excludes VAT: flag it, record the rule and make sure
 * the price text carries the mark, so it is never shown as a consumer price
 * without it. No-op without a price.
 */
export function markExclVat(c: ProductCandidate): void {
  if (c.price_nok === null) return;
  c.price_excl_vat = true;
  if (!statesExclVat(c.price_text)) c.price_text = `${c.price_text} ekskl. mva.`.trim();
  if (!c.rules.includes("price_excl_vat")) c.rules.push("price_excl_vat");
}

export function excludedOf(c: ProductCandidate, reason: ExclusionReason): ExcludedCandidate {
  return { name: c.name, source_url: c.source_url, tier: c.tier, reason, raw_price_text: c.raw_price_text };
}

/**
 * The cart gate's verdict on one candidate: "service" (or "check_failed")
 * excludes it, "alcohol" flags it, null keeps it. `category` is the source's
 * own category labels (WooCommerce categories), when it has any.
 */
export function gateVerdict(name: string, category?: string | null): "service" | "alcohol" | "check_failed" | null {
  try {
    const ban = classifyCartItemBan({ name, category: category ?? null });
    return ban ? ban.kind : null;
  } catch {
    return "check_failed";
  }
}

/**
 * True when one of the shop's own labels puts a product in a drink category
 * that makes it alcohol, where the name alone does not say so. `labels` are
 * read ONE AT A TIME (each WooCommerce category, Shopify's product_type and
 * each tag), and a label counts only when
 *   - it is a drink category and nothing else (cart-item-ban
 *     isDrinkCategoryLabel: «Bryggeriet», «Fra bryggeriet», «Øl», «Øl og
 *     cider»; not «Passer til vin», «Til øl», «Vin og ost», «Akevittmat»), and
 *   - the gate's verdict for the name in that category is alcohol (so
 *     «alkoholfri», juice and must in the name still clear it).
 * A name that is food by the gate's own food rules (isFoodName: «Sjokolade»,
 * «Lammepølse 500 g») is never marked by a label. PURE.
 */
export function shopCategorySaysAlcohol(name: string, labels: readonly string[]): boolean {
  if (gateVerdict(name) === "alcohol" || isFoodName(name)) return false;
  return labels.some((label) => isDrinkCategoryLabel(label) && gateVerdict(name, label) === "alcohol");
}

/**
 * Mark a candidate that the shop's own labels put in a drink category
 * (shopCategorySaysAlcohol): `flag_alcohol` and `flag_alcohol_category`. The
 * second mark is what the publish check reads, see the header.
 */
export const ALCOHOL_SHOP_CATEGORY_RULE: CandidateRule = "flag_alcohol_category";
export function markShopCategoryAlcohol(c: ProductCandidate, labels: readonly string[]): void {
  if (!shopCategorySaysAlcohol(c.name, labels)) return;
  if (!c.rules.includes("flag_alcohol")) c.rules.push("flag_alcohol");
  if (!c.rules.includes(ALCOHOL_SHOP_CATEGORY_RULE)) c.rules.push(ALCOHOL_SHOP_CATEGORY_RULE);
}

/**
 * Import-only: the shop's own category says event («Arrangement»,
 * «Arrangementer»), as a whole token. Kept here, not in cart-item-ban.ts, so
 * this import slice never changes the real order gate. PURE.
 */
export function isEventShopCategory(category: string | null | undefined): boolean {
  return String(category ?? "")
    .toLowerCase()
    .replace(/å/g, "a").replace(/ø/g, "o").replace(/æ/g, "ae")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9%]+/)
    .some((t) => t === "arrangement" || t === "arrangementer");
}

/** Lower case, å/ø/æ folded, accents stripped: «Gåvekort» → «gavekort». PURE. */
function foldText(s: string | null | undefined): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/å/g, "a").replace(/ø/g, "o").replace(/æ/g, "ae")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * A subscription by its text: «abonnement» or «subscription» as a word or part
 * of a word («Kaffiabonnement», «Abonnementskaffe», «Coffee subscription»). PURE.
 */
export function isSubscriptionText(text: string | null | undefined): boolean {
  return /abonnement|subscription/.test(foldText(text));
}

/**
 * A gift card by its text: «gavekort», «gåvekort», «gift card» («giftcard»,
 * «gift-card»). A gift pack («Gaveeske», «Gavekoffert», «Julekoffert») is a
 * product and is NOT a gift card. PURE.
 */
export function isGiftCardText(text: string | null | undefined): boolean {
  return /gavekort|gift[\s_-]?cards?\b/.test(foldText(text));
}

/** What the shop says about one product, for subscriptionOrGiftCardReason. */
export interface ShopProductKind {
  name: string;
  /** The shop's own category labels: WooCommerce categories, Shopify product_type and tags. */
  labels?: readonly string[];
  /** The shop marks it as a subscription (WooCommerce subscription types, Shopify selling plan only). */
  shopSubscription?: boolean;
  /** The shop marks it as a gift card (Shopify gift_card). */
  shopGiftCard?: boolean;
}

/**
 * Import-only (not the order gate): excluded_gift_card / excluded_subscription
 * when the name, a category label or the shop's own mark says so, else null.
 * A gift card wins when both match. PURE.
 */
export function subscriptionOrGiftCardReason(p: ShopProductKind): "excluded_subscription" | "excluded_gift_card" | null {
  const labels = p.labels ?? [];
  if (p.shopGiftCard === true || isGiftCardText(p.name) || labels.some(isGiftCardText)) return "excluded_gift_card";
  if (p.shopSubscription === true || isSubscriptionText(p.name) || labels.some(isSubscriptionText)) return "excluded_subscription";
  return null;
}

/** Apply the rules to one tier's candidates. Mutates the kept candidates' price fields. PURE otherwise. */
export function applyCandidateRules(items: ProductCandidate[]): { kept: ProductCandidate[]; excluded: ExcludedCandidate[] } {
  const kept: ProductCandidate[] = [];
  const excluded: ExcludedCandidate[] = [];
  for (const c of items) {
    const verdict = gateVerdict(c.name);
    if (verdict === "service") {
      excluded.push(excludedOf(c, "excluded_service"));
      continue;
    }
    if (verdict === "check_failed") {
      excluded.push(excludedOf(c, "excluded_check_failed"));
      continue;
    }
    // By the name, for every tier (the Shopify / WooCommerce parsers also read the shop's own category and marks).
    const kind = subscriptionOrGiftCardReason({ name: c.name });
    if (kind) {
      excluded.push(excludedOf(c, kind));
      continue;
    }
    if (verdict === "alcohol" && !c.rules.includes("flag_alcohol")) c.rules.push("flag_alcohol");
    // The PRICE text only: «Juleribbe – kommer i desember» with a real price keeps it.
    if (c.price_nok !== null && isComingSoonPlaceholder(c.raw_price_text)) {
      dropPrice(c, "price_placeholder_dropped");
    }
    if (c.price_nok === 0) dropPrice(c, "price_zero_dropped");
    kept.push(c);
  }
  return { kept, excluded };
}
