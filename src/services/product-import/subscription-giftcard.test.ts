/**
 * subscription-giftcard.test.ts — dev-request 2026-11-29-rfb-vareforslag-uten-
 * abonnement-og-gavekort-og-hel-liste-i-rapporten, points 1–4.
 *
 *   AK1  the eight Sognefjord Kaffibrenneri subscriptions (names, product_type
 *        and tags as in the shop; one with only the tag saying «Abonnement») and
 *        the Hommelstad Gård «Gavekort» 150 kr are never proposals: each is in
 *        `excluded` with excluded_subscription / excluded_gift_card.
 *   AK2  gift packs («Julekoffert», «Gavekoffert», «Saison 6 stk. i gaveeske»,
 *        «Gaveeske», «Gavepakke») stay.
 *   + the text rules one by one (mutation-sensitive), WooCommerce subscription
 *     types and categories, Shopify gift_card / requires_selling_plan, tags as
 *     a comma string, the name rule for every tier (applyCandidateRules), and
 *     the order gate (cart-item-ban) unchanged.
 *
 * PURE: no DB, no network. Exported runSubscriptionGiftCardTests({log}) -> TestSummary;
 * wired into tests/test.ts. Standalone: npx tsx src/services/product-import/subscription-giftcard.test.ts
 */

import type { ExcludedCandidate } from "./rules";
import type { ProductCandidate } from "./structured";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export const SOGNEFJORD_SUBSCRIPTIONS: Array<{ title: string; handle: string; price: string }> = [
  { title: "Kaffiabonnement – ferskbrent kaffi i postkassa", handle: "kaffiabonnement", price: "249.00" },
  { title: "Kaffiabonnement - 12 månader", handle: "kaffiabonnement-12", price: "2700.00" },
  { title: "Abonnement - 1kg Sognefjord Espresso", handle: "abonnement-1kg-espresso", price: "449.00" },
  { title: "Kaffiabonnement - 6 månader", handle: "kaffiabonnement-6", price: "1400.00" },
  { title: "Kaffiabonnement - 3 månader", handle: "kaffiabonnement-3", price: "720.00" },
  { title: "Abonnement - 500g Filterkaffi", handle: "abonnement-500g-filter", price: "249.00" },
  { title: "Espressoabonnement 1kg", handle: "espressoabonnement-1kg", price: "449.00" },
  // Only the tag says «Abonnement»: the name does not.
  { title: "Ferskbrent kaffi kvar månad", handle: "kaffi-kvar-maanad", price: "249.00" },
];

/** The Sognefjord + Hommelstad fixture as Shopify /products.json (product_type and tags as in the shops). */
export function shopifyFixtureProducts(): any[] {
  return [
    ...SOGNEFJORD_SUBSCRIPTIONS.map((s) => ({
      title: s.title, handle: s.handle, product_type: "Kaffi", tags: ["Abonnement"],
      variants: [{ title: "Default Title", price: s.price, available: true }],
    })),
    { title: "Gavekort", handle: "gavekort", product_type: "", tags: [], variants: [{ title: "Default Title", price: "150.00", available: true }] },
    { title: "Julekoffert", handle: "julekoffert", product_type: "Gaver", tags: ["Jul", "Gave"], variants: [{ title: "Default Title", price: "599.00", available: true }] },
    { title: "Gavekoffert", handle: "gavekoffert", product_type: "Gaver", tags: "Gave, Jul", variants: [{ title: "Default Title", price: "499.00", available: true }] },
    { title: "Saison 6 stk. i gaveeske", handle: "saison-gaveeske", product_type: "Gaver", tags: ["Gaveeske"], variants: [{ title: "Default Title", price: "390.00", available: true }] },
  ];
}

export function runSubscriptionGiftCardTests(opts: { log?: boolean } = {}): TestSummary {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.info(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.info(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }

  try {
    const rules = require("./rules") as typeof import("./rules");
    const st = require("./structured") as typeof import("./structured");
    const { classifyCartItemBan } = require("../cart-item-ban") as typeof import("../cart-item-ban");
    const hosts = new Set(["sognefjordkaffi.no", "www.sognefjordkaffi.no"]);
    const origin = "https://sognefjordkaffi.no";

    // ── The text rules, one by one ─────────────────────────────────────────
    {
      const sub = ["Kaffiabonnement", "Abonnement - 1kg", "ABONNEMENT", "Abonnementskaffe", "Coffee subscription", "Subscription box"];
      assertEq(sub.map(rules.isSubscriptionText), sub.map(() => true), "subscription text: «abonnement»/«subscription» as word or part of a word, any case");
      const notSub = ["Kaffi 1kg", "Abonnent-rabatt", "Espresso", "", null, undefined];
      assertEq(notSub.map(rules.isSubscriptionText), notSub.map(() => false), "subscription text: other words are not subscriptions");
      const gift = ["Gavekort", "Gåvekort 500 kr", "GAVEKORT", "Digitalt gavekort", "Gift card", "Giftcard 300", "gift-card", "Gift Cards"];
      assertEq(gift.map(rules.isGiftCardText), gift.map(() => true), "gift card text: gavekort / gåvekort / gift card / giftcard / gift-card");
      const packs = ["Julekoffert", "Gavekoffert", "Saison 6 stk. i gaveeske", "Gaveeske", "Gavepakke", "Gift box", "Kortreist gave", ""];
      assertEq(packs.map(rules.isGiftCardText), packs.map(() => false), "AK2: gift packs are not gift cards");
      assertEq([
        rules.subscriptionOrGiftCardReason({ name: "Kaffi", labels: ["Abonnement"] }),
        rules.subscriptionOrGiftCardReason({ name: "Kaffi", labels: ["Kaffi", "Gavekort"] }),
        rules.subscriptionOrGiftCardReason({ name: "Kaffi", shopSubscription: true }),
        rules.subscriptionOrGiftCardReason({ name: "Kaffi", shopGiftCard: true }),
        rules.subscriptionOrGiftCardReason({ name: "Gavekort abonnement" }),
        rules.subscriptionOrGiftCardReason({ name: "Kaffi", labels: ["Kaffi"], shopSubscription: false, shopGiftCard: false }),
      ], ["excluded_subscription", "excluded_gift_card", "excluded_subscription", "excluded_gift_card", "excluded_gift_card", null],
      "reason: label / shop mark / name; a gift card wins over subscription; nothing → null");
    }

    // ── AK1 + AK2: Shopify /products.json (Sognefjord + Hommelstad fixture) ──
    {
      const excluded: ExcludedCandidate[] = [];
      const kept = st.parseShopifyProductsJson(JSON.stringify({ products: shopifyFixtureProducts() }), origin, hosts, excluded);
      const keptNames = kept.map((c) => c.name);
      for (const s of SOGNEFJORD_SUBSCRIPTIONS) assertTrue(!keptNames.includes(s.title), `AK1: «${s.title}» is not a proposal`);
      assertTrue(!keptNames.includes("Gavekort"), "AK1: Hommelstad «Gavekort» is not a proposal");
      assertEq(excluded.map((e) => [e.name, e.reason, e.tier]), [
        ...SOGNEFJORD_SUBSCRIPTIONS.map((s) => [s.title, "excluded_subscription", "shopify"]),
        ["Gavekort", "excluded_gift_card", "shopify"],
      ], "AK1: all nine in excluded with the right reason (incl. the tag-only one)");
      assertEq(excluded.find((e) => e.name === "Gavekort")?.raw_price_text, "150.00", "AK1: the excluded gift card keeps its source price for audit");
      assertEq(excluded[0]?.source_url, `${origin}/products/kaffiabonnement`, "AK1: excluded rows carry the product URL");
      assertEq(keptNames, ["Julekoffert", "Gavekoffert", "Saison 6 stk. i gaveeske"], "AK2: gift packs stay as proposals (tags as array and as a comma string)");
      // The tag alone does it (mutation: drop the tag → kept).
      const untagged = shopifyFixtureProducts().slice(7, 8).map((p) => ({ ...p, tags: [] }));
      assertEq(st.parseShopifyProductsJson(JSON.stringify({ products: untagged }), origin, hosts).map((c) => c.name), ["Ferskbrent kaffi kvar månad"],
        "AK1 (mutation): the same product without the «Abonnement» tag is kept");
      // product_type alone, tags as a comma-separated string.
      const viaType = st.parseShopifyProductsJson(JSON.stringify({ products: [
        { title: "Kaffi kvar veke", handle: "a", product_type: "Kaffiabonnement", tags: "", variants: [{ title: "Default Title", price: "99.00" }] },
        { title: "Kaffi kvar fjerde veke", handle: "b", product_type: "Kaffi", tags: "Kaffi, Abonnement", variants: [{ title: "Default Title", price: "99.00" }] },
        { title: "Kaffi 250 g", handle: "c", product_type: "Kaffi", tags: "Kaffi, Lyst", variants: [{ title: "Default Title", price: "99.00" }] },
      ] }), origin, hosts);
      assertEq(viaType.map((c) => c.name), ["Kaffi 250 g"], "Shopify: product_type or a tag in a comma string says subscription → excluded");
      assertEq(st.shopifyCategoryLabels({ product_type: " Kaffi ", tags: "A, B ,, C" }), ["Kaffi", "A", "B", "C"], "shopifyCategoryLabels: product_type + split, trimmed tags");
      assertEq(st.shopifyCategoryLabels({ product_type: 3, tags: ["A", 4, " "] }), ["A"], "shopifyCategoryLabels: non-strings ignored");
      // Shopify's own marks.
      const marks = st.parseShopifyProductsJson(JSON.stringify({ products: [
        { title: "Presang 500", handle: "p1", gift_card: true, variants: [{ title: "Default Title", price: "500.00" }] },
        { title: "Kaffi månadleg", handle: "p2", requires_selling_plan: true, variants: [{ title: "Default Title", price: "199.00" }] },
        { title: "Kaffi v", handle: "p3", variants: [{ title: "A", price: "199.00", requires_selling_plan: true }, { title: "B", price: "219.00", requires_selling_plan: true }] },
        { title: "Kaffi tilbod", handle: "p4", selling_plan_groups: [{ name: "Kvar månad" }], requires_selling_plan: false,
          variants: [{ title: "A", price: "199.00", requires_selling_plan: true }, { title: "B", price: "219.00", requires_selling_plan: false }] },
        { title: "Kaffi vanleg", handle: "p5", gift_card: false, variants: [{ title: "Default Title", price: "199.00" }] },
      ] }), origin, hosts);
      assertEq(marks.map((c) => c.name), ["Kaffi tilbod", "Kaffi vanleg"],
        "Shopify: gift_card true / requires_selling_plan (product or every variant) → excluded; selling plan only offered → kept");
      // Without a sink the parser still drops them (and does not throw).
      assertEq(st.parseShopifyProductsJson(JSON.stringify({ products: shopifyFixtureProducts() }), origin, hosts).length, 3, "Shopify: no excluded sink → still dropped");
    }

    // ── WooCommerce Store API ──────────────────────────────────────────────
    {
      const price = { price: "24900", currency_code: "NOK", currency_minor_unit: 2 };
      const wex: import("./structured").WooExcluded[] = [];
      const woo = st.parseWooStoreProducts(JSON.stringify([
        { name: "Kaffi kvar månad", permalink: "https://sognefjordkaffi.no/p/1", type: "subscription", prices: price },
        { name: "Kaffi variert", permalink: "https://sognefjordkaffi.no/p/2", type: "variable-subscription", prices: price },
        { name: "Kaffi i posten", permalink: "https://sognefjordkaffi.no/p/3", type: "simple", categories: [{ name: "Abonnement" }], prices: price },
        { name: "Presang", permalink: "https://sognefjordkaffi.no/p/4", type: "simple", categories: [{ name: "Gåvekort" }], prices: price },
        { name: "Gavekort 300 kr", permalink: "https://sognefjordkaffi.no/p/5", type: "simple", prices: price },
        { name: "Gavekoffert", permalink: "https://sognefjordkaffi.no/p/6", type: "simple", categories: [{ name: "Gaver" }], prices: price },
        { name: "Kaffi 250 g", permalink: "https://sognefjordkaffi.no/p/7", type: "variable", prices: price },
      ]), origin, hosts, wex);
      assertEq(wex.map((e) => [e.name, e.reason]), [
        ["Kaffi kvar månad", "excluded_subscription"],
        ["Kaffi variert", "excluded_subscription"],
        ["Kaffi i posten", "excluded_subscription"],
        ["Presang", "excluded_gift_card"],
        ["Gavekort 300 kr", "excluded_gift_card"],
      ], "WooCommerce: subscription types, «Abonnement»/«Gåvekort» category and gift card name → excluded with reason");
      assertEq(woo.map((c) => c.name), ["Gavekoffert", "Kaffi 250 g"], "WooCommerce: gift pack and a variable product stay");
    }

    // ── The name rule for every tier (JSON-LD / LLM go through applyCandidateRules) ──
    {
      const cand = (name: string, tier: ProductCandidate["tier"]): ProductCandidate => ({
        name, price_nok: 150, price_text: "kr 150", unit: null, price_is_from: false, source_url: "https://x.no/p",
        tier, raw_price_text: "150", pack_size: null, rules: [],
      });
      const r = rules.applyCandidateRules([
        cand("Kaffiabonnement - 12 månader", "jsonld"),
        cand("Gavekort", "llm"),
        cand("Gaveeske med honning", "jsonld"),
        cand("Speltbrød", "llm"),
      ]);
      assertEq(r.excluded.map((e) => [e.name, e.reason, e.tier]), [
        ["Kaffiabonnement - 12 månader", "excluded_subscription", "jsonld"],
        ["Gavekort", "excluded_gift_card", "llm"],
      ], "applyCandidateRules: a subscription / gift card by name is excluded for any tier");
      assertEq(r.kept.map((c) => c.name), ["Gaveeske med honning", "Speltbrød"], "applyCandidateRules: gift pack and bread kept");
      // The order gate is unchanged: it does not know these rules (point 3).
      assertEq([classifyCartItemBan({ name: "Gavekort", category: null }), classifyCartItemBan({ name: "Kaffiabonnement - 12 månader", category: null })],
        [null, null], "point 3: the order gate (cart-item-ban) still lets gift cards / subscriptions through (import only)");
    }
  } catch (err: any) {
    failed++;
    failures.push(`unexpected error: ${String(err?.stack || err?.message || err)}`);
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  const r = runSubscriptionGiftCardTests({ log: true });
  console.info(`\nsubscription-giftcard: ${r.passed} passed, ${r.failed} failed`);
  for (const f of r.failures) console.info(f);
  process.exit(r.failed ? 1 : 0);
}
