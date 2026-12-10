// ─── Product import: structured tiers 1–3 (PURE parsers) ────────────────────
//
// dev-request 2026-10-21-rfb-produktimport-fra-egen-nettside, Skive 1.
//   tier 1  Shopify          GET /products.json
//   tier 2  WooCommerce      GET /wp-json/wc/store/v1/products
//   tier 3  schema.org       Product / Offer in <script type="application/ld+json">
//
// Each parser takes an already-fetched body and returns candidates; none of
// them fetches. Invalid JSON is never repaired: a body JSON.parse rejects
// yields no candidates from that body.

import { decodeHtmlEntities } from "../description-quality";
import {
  detectPriceUnit,
  detectSizeUnit,
  formatPriceText,
  normalizeProductName,
  canonicalUnit,
  packSizeIn,
  parseMachinePrice,
  roundNok,
  statesExclVat,
  statesUnitPrice,
  type ProductUnit,
} from "./normalize";
import { dropPrice, gateVerdict, isEventShopCategory, markExclVat, markShopCategoryAlcohol, subscriptionOrGiftCardReason, type ExcludedCandidate } from "./rules";

export type ProductImportTier = "shopify" | "woocommerce" | "jsonld" | "llm";

/**
 * Stock status as the site states it in structured form (dev-request
 * 2026-11-21-rfb-produktimport-lagerstatus-og-fullstendighet, point 3).
 * "unknown" when the site says nothing usable; the LLM tier never sets it.
 */
export type StockStatus = "in_stock" | "out_of_stock" | "unknown";

export interface ProductCandidate {
  name: string;
  price_nok: number | null;
  price_text: string;
  unit: ProductUnit | null;
  price_is_from: boolean;
  source_url: string;
  tier: ProductImportTier;
  /**
   * The price exactly as the source had it, before any rule (Shopify variant
   * prices, the Store API's minor-unit price fields, JSON-LD offer prices,
   * the model's price string). null when the source had none. For audit.
   */
  raw_price_text: string | null;
  /** The pack weight/volume when the unit was a pack size («10 kg»), else null. */
  pack_size: string | null;
  /** The rules (./rules.ts) that changed this candidate, e.g. price_zero_dropped. */
  rules: string[];
  /**
   * Set (true) only when the source marks the price as EXCLUDING VAT
   * («ekskl. mva.»); absent otherwise. Such a price is never a consumer
   * price without the mark (price_text carries it too).
   */
  price_excl_vat?: true;
  /**
   * The site's stock status (Shopify variant `available`, Store API
   * `is_in_stock`, JSON-LD `offers.availability`). Absent = unknown. Only
   * applied with PRODUCT_IMPORT_STOCK_READ_ENABLED on (the extractor drops
   * it with the flag off).
   */
  stock_status?: StockStatus;
  /**
   * The shop's variant names, listed on the product as «Finnes i: …»
   * (dev-request 2026-11-21-rfb-produktimport-lagerstatus-og-fullstendighet,
   * point 2). Variants are never separate products. Set only with ≥ 2 names;
   * with the stock read on, sold-out variants are left out. Shopify only.
   */
  variant_names?: string[];
  /**
   * Parse-time only: each variant's name and stated availability, turned
   * into `variant_names` by the extractor once the stock-read flag is known
   * (`applyVariantNames`) and then dropped. Never stored.
   */
  variant_options?: VariantOption[];
}

/** One shop variant as parsed: its display name and `available` (null = not stated). */
export interface VariantOption {
  name: string;
  available: boolean | null;
}

/** A Store API product excluded before it became a candidate. */
export interface WooExcluded {
  name: string;
  source_url: string;
  tier: "woocommerce";
  reason:
    | "excluded_service"
    | "excluded_event_category"
    | "excluded_password_protected"
    | "excluded_check_failed"
    | "excluded_subscription"
    | "excluded_gift_card";
  raw_price_text: string | null;
}

function safeJsonParse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** Resolve `href` against `base`; null unless it lands on an allowed host. */
function sameHostUrl(href: unknown, base: string, allowedHosts: ReadonlySet<string>): string | null {
  if (typeof href !== "string" || !href.trim()) return null;
  try {
    const u = new URL(href, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!allowedHosts.has(u.hostname.toLowerCase())) return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

function isNok(currency: unknown): boolean {
  return currency === undefined || currency === null || currency === "" || String(currency).toUpperCase() === "NOK";
}

// ── Stock status (PURE) ─────────────────────────────────────────────────────

/**
 * Flag: "1"/"true" makes the import and the weekly auto-sync apply the site's
 * stock status (a product the site says is sold out → out_of_stock). Anything
 * else = off: the status is not even kept on the candidates, so the
 * behaviour is as before.
 */
export const PRODUCT_IMPORT_STOCK_READ_FLAG = "PRODUCT_IMPORT_STOCK_READ_ENABLED";
export function productImportStockReadEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[PRODUCT_IMPORT_STOCK_READ_FLAG];
  return v === "1" || v === "true";
}

/** Shopify: sold out iff ≥ 1 variant and every variant has available === false; any true → in stock. */
export function shopifyStockStatus(variants: unknown[]): StockStatus {
  let anyFalse = false;
  let allFalse = variants.length > 0;
  for (const v of variants) {
    const a = v && typeof v === "object" ? (v as { available?: unknown }).available : undefined;
    if (a === true) return "in_stock";
    if (a === false) anyFalse = true;
    else allFalse = false;
  }
  return allFalse && anyFalse ? "out_of_stock" : "unknown";
}

// ── Variant names (PURE) ────────────────────────────────────────────────────

/** Shopify: each variant's title (trimmed, whitespace collapsed, HTML-decoded) and `available`; «Default Title» and empty left out. */
export function shopifyVariantOptions(variants: unknown[]): VariantOption[] {
  const out: VariantOption[] = [];
  for (const v of variants) {
    if (!v || typeof v !== "object") continue;
    const raw = (v as { title?: unknown }).title;
    if (typeof raw !== "string") continue;
    const name = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
    if (!name || name.toLowerCase() === "default title") continue;
    const a = (v as { available?: unknown }).available;
    out.push({ name, available: a === true ? true : a === false ? false : null });
  }
  return out;
}

/**
 * The variant names to list: deduped in source order; with the stock read on,
 * a variant the shop states is sold out (available === false) is left out.
 * undefined when fewer than 2 names remain (a single variant is not a list).
 */
export function variantNamesFrom(options: readonly VariantOption[] | undefined, stockRead: boolean): string[] | undefined {
  if (!options || options.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const o of options) {
    if (stockRead && o.available === false) continue;
    const k = o.name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(o.name);
  }
  return out.length >= 2 ? out : undefined;
}

/** Turn a candidate's parse-time `variant_options` into `variant_names` (or none) and drop the options. */
export function applyVariantNames(c: ProductCandidate, stockRead: boolean): void {
  const names = variantNamesFrom(c.variant_options, stockRead);
  delete c.variant_options;
  if (names) c.variant_names = names;
  else delete c.variant_names;
}

/** WooCommerce Store API: `is_in_stock` boolean; anything else → unknown. */
export function wooStockStatus(p: { is_in_stock?: unknown }): StockStatus {
  if (p.is_in_stock === true) return "in_stock";
  if (p.is_in_stock === false) return "out_of_stock";
  return "unknown";
}

const SCHEMA_SOLD_OUT = new Set(["outofstock", "soldout", "discontinued"]);
const SCHEMA_IN_STOCK = new Set(["instock", "limitedavailability", "onlineonly", "instoreonly"]);

/**
 * One schema.org ItemAvailability value: a full URL (http or https,
 * schema.org), «schema:InStock» or the bare name. PreOrder, BackOrder and
 * everything else → unknown.
 */
export function schemaAvailabilityStatus(v: unknown): StockStatus {
  const raw = typeof v === "string" ? v : v && typeof v === "object" && typeof (v as any)["@id"] === "string" ? (v as any)["@id"] : null;
  if (raw === null) return "unknown";
  let t = raw.trim();
  const m = /^https?:\/\/(?:www\.)?schema\.org\/(\w+)\/?$/i.exec(t);
  if (m) t = m[1]!;
  else if (/^schema:\w+$/i.test(t)) t = t.slice(7);
  else if (!/^\w+$/.test(t)) return "unknown";
  const k = t.toLowerCase();
  if (SCHEMA_SOLD_OUT.has(k)) return "out_of_stock";
  if (SCHEMA_IN_STOCK.has(k)) return "in_stock";
  return "unknown";
}

/**
 * Several offers, the same rule as shopifyStockStatus: in stock if any is;
 * sold out only if there is ≥ 1 offer and EVERY offer is explicitly sold out.
 * Sold out mixed with unknown (PreOrder, missing, unparseable) → unknown —
 * a false «utsolgt» is never undone by the weekly sync, so fail safe.
 */
export function combineStockStatus(statuses: StockStatus[]): StockStatus {
  if (statuses.includes("in_stock")) return "in_stock";
  if (statuses.length > 0 && statuses.every((s) => s === "out_of_stock")) return "out_of_stock";
  return "unknown";
}

// ── Size vs. price unit (PURE) ──────────────────────────────────────────────
//
// dev-request 2026-11-30-rfb-vareforslag-pakkestorrelse-lest-som-prisenhet:
// a size label («Ca. 400 g», «Ca. 6 kilo», a JSON-LD referenceQuantity of
// 100 g) is what the price BUYS, not the unit the price is per. kg / g / l is
// a unit price only for one unit («1 kg», «Ca. 1 kilo», «Kg», «1 l») or when
// the text says «per» («kr/kg»). Any other amount → the pack price shape the
// other layers use (llm.ts packWeightRule): unit «pakke», the size in
// `pack_size`, rule `unit_pack_weight`. Never converted to a per-kg price.

export interface UnitOrPack {
  unit: ProductUnit | null;
  pack_size: string | null;
  rule: "unit_pack_weight" | "unit_unstated_dropped" | null;
}

/** The amount written right before a kg / g / l word in `label` («Ca. 0.6 kilo» → 0.6), or null. PURE. */
export function measureAmount(label: string, unit: "kg" | "g" | "l"): number | null {
  const re = /(?<![\d.,])(\d+(?:[.,]\d+)?)\s*(kilo|kg|gram|gr|g|liter|litre|ltr|l)(?![a-zæøå])/gi;
  for (const m of label.matchAll(re)) {
    if (canonicalUnit(m[2]) !== unit) continue;
    const n = Number(m[1]!.replace(",", "."));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * The price unit for a unit read from a size/name `label`. kg / l that the
 * label (or `context`, the product name) states a price PER («pris pr kg»,
 * «kr/kg», «pr liter») is kept whatever weight is also written («Halvt lam
 * ca 10 kg, pris pr kg» → kg), as llm.ts packWeightRule does. Otherwise
 * kg / g / l with an amount other than one is the pack (`packSize`), or no
 * unit when it says «per» that amount («pr 100 g») or no pack size is known.
 * Every other unit (stk, pakke) and kg / g / l without an amount or with one
 * is kept. PURE.
 *
 * g is not kept on statesUnitPrice: for g it also matches «pr 100 g» / «kr/hg»,
 * a price per 100 g, which «kr X/g» would misstate (association.ts and
 * packWeightRule only ever see a per-one-unit text for g in practice).
 */
export function sizeUnitOrPack(label: string, unit: ProductUnit | null, packSize: string | null, context?: string | null): UnitOrPack {
  if (unit !== "kg" && unit !== "g" && unit !== "l") return { unit, pack_size: null, rule: null };
  if (unit !== "g" && (statesUnitPrice(label, unit) || statesUnitPrice(context, unit))) return { unit, pack_size: null, rule: null };
  const n = measureAmount(label, unit);
  if (n === null || n === 1) return { unit, pack_size: null, rule: null };
  if (statesUnitPrice(label, unit) || !packSize) return { unit: null, pack_size: null, rule: "unit_unstated_dropped" };
  return { unit: "pakke", pack_size: packSize, rule: "unit_pack_weight" };
}

/** The price unit stated in a product name («… kr/kg», «à 500 g» → pakke «500 g»). PURE. */
export function nameUnitOrPack(name: string): UnitOrPack {
  return sizeUnitOrPack(name, detectPriceUnit(name), packSizeIn(name));
}

// ── Tier 1: Shopify /products.json ──────────────────────────────────────────

export function parseShopifyProductsJson(
  body: string,
  origin: string,
  allowedHosts: ReadonlySet<string>,
  /** Receives the products dropped here (subscriptions, gift cards by the shop's own labels/marks). */
  excluded?: ExcludedCandidate[],
): ProductCandidate[] {
  const parsed = safeJsonParse(body) as { products?: unknown } | undefined;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.products)) return [];
  const out: ProductCandidate[] = [];
  for (const p of parsed.products as any[]) {
    if (!p || typeof p !== "object") continue;
    const name = normalizeProductName(decodeHtmlEntities(String(p.title ?? "")));
    if (!name) continue;
    const variants: any[] = Array.isArray(p.variants) ? p.variants : [];
    const priced = variants
      .map((v) => ({ price: parseMachinePrice(v?.price), title: typeof v?.title === "string" ? v.title : "" }))
      .filter((v) => v.price !== null) as Array<{ price: number; title: string }>;
    let price: number | null = null;
    let isFrom = false;
    let unit: UnitOrPack | null = null;
    if (priced.length > 0) {
      const min = priced.reduce((a, b) => (b.price < a.price ? b : a));
      price = roundNok(min.price);
      isFrom = priced.some((v) => v.price !== min.price);
      const t = min.title && min.title !== "Default Title" ? min.title.replace(/\s+/g, " ").trim() : "";
      // The cheapest variant's size is what its price buys: «Ca. 400 g» → pakke «Ca. 400 g», «1 kg» → kg.
      const sizeUnit = detectSizeUnit(t);
      if (sizeUnit) unit = sizeUnitOrPack(t, sizeUnit, t, name);
    }
    unit = unit ?? nameUnitOrPack(name);
    const rawPrices = variants.map((v) => v?.price).filter((v) => v !== undefined && v !== null).map(String);
    const handle = typeof p.handle === "string" && /^[\w-]+$/.test(p.handle) ? p.handle : null;
    const source_url = handle ? `${origin}/products/${handle}` : `${origin}/products.json`;
    const c: ProductCandidate = {
      name,
      price_nok: price,
      price_text: formatPriceText(price, "NOK", isFrom),
      unit: unit.unit,
      price_is_from: isFrom,
      source_url: sameHostUrl(source_url, origin, allowedHosts) ?? `${origin}/products.json`,
      tier: "shopify",
      raw_price_text: rawPrices.length ? rawPrices.join(" | ") : null,
      pack_size: unit.pack_size,
      rules: unit.rule ? [unit.rule] : [],
      stock_status: shopifyStockStatus(variants),
    };
    const variantOptions = shopifyVariantOptions(variants);
    if (variantOptions.length > 0) c.variant_options = variantOptions;
    // Subscriptions and gift cards by the shop's own product_type / tags and
    // marks (gift_card, sold only with a selling plan); the name alone is
    // checked for every tier in applyCandidateRules.
    const kind = subscriptionOrGiftCardReason({
      name,
      labels: shopifyCategoryLabels(p),
      shopSubscription: shopifySellingPlanOnly(p, variants),
      shopGiftCard: p.gift_card === true,
    });
    if (kind) {
      excluded?.push({ name, source_url: c.source_url, tier: "shopify", reason: kind, raw_price_text: c.raw_price_text });
      continue;
    }
    // The shop's own product_type and tags as category (alcohol only: services
    // stay with the name rule in applyCandidateRules, as before). Each label
    // is read on its own, so a service word in one tag cannot hide «Øl» in
    // another, and only a drink category counts («Øl», «Bryggeriet»), not a
    // pairing tag on food («Passer til vin», «Til øl»).
    markShopCategoryAlcohol(c, shopifyCategoryLabels(p));
    out.push(c);
  }
  return out;
}

/** Shopify's own category labels: product_type and the tags (an array, or a comma-separated string). */
export function shopifyCategoryLabels(p: any): string[] {
  const out: string[] = [];
  if (typeof p?.product_type === "string" && p.product_type.trim()) out.push(decodeHtmlEntities(p.product_type.trim()));
  const tags: unknown[] = Array.isArray(p?.tags) ? p.tags : typeof p?.tags === "string" ? p.tags.split(",") : [];
  for (const t of tags) if (typeof t === "string" && t.trim()) out.push(decodeHtmlEntities(t.trim()));
  return out;
}

/**
 * Shopify: the product can only be bought with a selling plan (a subscription):
 * `requires_selling_plan: true` on the product, or on every variant (≥ 1).
 * Selling plan groups alone only mean a plan is OFFERED, so they do not count.
 */
export function shopifySellingPlanOnly(p: any, variants: unknown[]): boolean {
  if (p?.requires_selling_plan === true) return true;
  return variants.length > 0 && variants.every((v) => !!v && typeof v === "object" && (v as any).requires_selling_plan === true);
}

// ── Tier 2: WooCommerce Store API ───────────────────────────────────────────

export function parseWooStoreProducts(
  body: string,
  origin: string,
  allowedHosts: ReadonlySet<string>,
  /** Receives the products dropped here (password-protected, service/event). */
  excluded?: WooExcluded[],
): ProductCandidate[] {
  const parsed = safeJsonParse(body);
  if (!Array.isArray(parsed)) return [];
  const apiUrl = `${origin}/wp-json/wc/store/v1/products`;
  const out: ProductCandidate[] = [];
  for (const p of parsed as any[]) {
    if (!p || typeof p !== "object") continue;
    const name = normalizeProductName(decodeHtmlEntities(String(p.name ?? "")));
    if (!name) continue;
    const source_url = sameHostUrl(p.permalink, origin, allowedHosts) ?? apiUrl;
    const prices = p.prices && typeof p.prices === "object" ? p.prices : null;
    const range = prices?.price_range && typeof prices.price_range === "object" ? prices.price_range : null;
    const raw_price_text = prices
      ? `price=${String(prices.price ?? "")}` +
        (range ? ` range=${String(range.min_amount ?? "")}-${String(range.max_amount ?? "")}` : "") +
        ` minor=${String(prices.currency_minor_unit ?? "")} ${String(prices.currency_code ?? "")}`.trimEnd()
      : null;
    // A password-protected product is not on public sale (prod 2026-10-29:
    // a professional meeting behind a password).
    if (p.is_password_protected === true) {
      excluded?.push({ name, source_url, tier: "woocommerce", reason: "excluded_password_protected", raw_price_text });
      continue;
    }
    // Services / events by the cart gate's own classifier, with the shop's
    // own category names (e.g. «Arrangement») as the category.
    const categoryNames: string[] = Array.isArray(p.categories)
      ? p.categories.map((c: any) => (typeof c?.name === "string" ? decodeHtmlEntities(c.name) : "")).filter(Boolean)
      : [];
    const categories = categoryNames.join(" ");
    if (isEventShopCategory(categories)) {
      excluded?.push({ name, source_url, tier: "woocommerce", reason: "excluded_event_category", raw_price_text });
      continue;
    }
    const verdict = gateVerdict(name, categories);
    if (verdict === "service" || verdict === "check_failed") {
      excluded?.push({
        name,
        source_url,
        tier: "woocommerce",
        reason: verdict === "service" ? "excluded_service" : "excluded_check_failed",
        raw_price_text,
      });
      continue;
    }
    // Subscriptions (the shop's own subscription types) and gift cards, by the name and the shop's categories.
    const kind = subscriptionOrGiftCardReason({
      name,
      labels: categoryNames,
      shopSubscription: p.type === "subscription" || p.type === "variable-subscription",
    });
    if (kind) {
      excluded?.push({ name, source_url, tier: "woocommerce", reason: kind, raw_price_text });
      continue;
    }
    let price: number | null = null;
    let isFrom = false;
    if (prices && isNok(prices.currency_code)) {
      const minor = Number.isInteger(prices.currency_minor_unit) ? prices.currency_minor_unit : 2;
      const scale = Math.pow(10, Math.max(0, Math.min(4, minor)));
      const rawMin = range ? parseMachinePrice(range.min_amount) : null;
      const rawMax = range ? parseMachinePrice(range.max_amount) : null;
      const rawPrice = rawMin ?? parseMachinePrice(prices.price);
      if (rawPrice !== null) price = roundNok(rawPrice / scale);
      // Several variations at different prices → lowest, «fra».
      isFrom = rawMin !== null && rawMax !== null && rawMin !== rawMax;
    }
    const unit = nameUnitOrPack(name);
    const c: ProductCandidate = {
      name,
      price_nok: price,
      price_text: formatPriceText(price, "NOK", isFrom),
      unit: unit.unit,
      price_is_from: isFrom,
      source_url,
      tier: "woocommerce",
      raw_price_text,
      pack_size: unit.pack_size,
      rules: unit.rule ? [unit.rule] : [],
      stock_status: wooStockStatus(p),
    };
    // Alcohol by the name is marked here. The shop's categories are read one
    // at a time: a drink category («Bryggeriet», «Øl») follows the candidate
    // to the publish check, a pairing category on food («Passer til vin») does not.
    if (gateVerdict(name) === "alcohol") c.rules.push("flag_alcohol");
    markShopCategoryAlcohol(c, categoryNames);
    // Not purchasable («Les mer», «kontakt oss», no buy button): the Store
    // API reports price "0" or a stale price that is not on sale. An
    // external/affiliate product is never purchasable here but shows a real
    // price, so it keeps it.
    if (p.is_purchasable === false && p.type !== "external" && c.price_nok !== null) dropPrice(c, "price_not_purchasable");
    // The shop's own price display carries the VAT suffix
    // («<small class="woocommerce-price-suffix">ekskl. mva.</small>»).
    if (c.price_nok !== null && typeof p.price_html === "string" && statesExclVat(htmlToText(p.price_html))) markExclVat(c);
    out.push(c);
  }
  return out;
}

// ── Tier 3: schema.org JSON-LD ──────────────────────────────────────────────

const UNIT_CODES: Record<string, ProductUnit> = {
  KGM: "kg",
  GRM: "g",
  LTR: "l",
  H87: "stk",
  C62: "stk",
  EA: "stk",
  PK: "pakke",
};

function htmlToText(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

export function hasType(node: any, type: string): boolean {
  const t = node?.["@type"];
  if (typeof t === "string") return t === type || t === `schema:${type}` || t.endsWith(`/${type}`);
  if (Array.isArray(t)) return t.some((x) => typeof x === "string" && (x === type || x.endsWith(`/${type}`)));
  return false;
}

export function collectNodes(v: unknown, out: any[], depth = 0): void {
  if (depth > 8 || v === null || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v) collectNodes(x, out, depth + 1);
    return;
  }
  out.push(v);
  const o = v as Record<string, unknown>;
  if (o["@graph"]) collectNodes(o["@graph"], out, depth + 1);
  // ItemList → itemListElement → item
  if (o.itemListElement) collectNodes(o.itemListElement, out, depth + 1);
  if (o.item && typeof o.item === "object") collectNodes(o.item, out, depth + 1);
}

/**
 * The unit of an offer's reference quantity. Its `value` is how much the
 * price buys: none or 1 → the unit («1 KGM» → kg); any other amount of
 * kg / g / l → the pack («100 GRM» → pakke «100 g»), see sizeUnitOrPack.
 */
function offerUnit(offer: any): UnitOrPack | null {
  const spec = Array.isArray(offer?.priceSpecification) ? offer.priceSpecification[0] : offer?.priceSpecification;
  const ref = spec?.referenceQuantity ?? offer?.eligibleQuantity;
  const code = typeof ref?.unitCode === "string" ? ref.unitCode.toUpperCase() : null;
  const text = typeof ref?.unitText === "string" ? ref.unitText : typeof spec?.unitText === "string" ? spec.unitText : null;
  const unit = code && UNIT_CODES[code] ? UNIT_CODES[code]! : text ? detectSizeUnit(text) : null;
  if (!unit) return null;
  const value = ref && typeof ref === "object" ? parseMachinePrice(ref.value) : null;
  if (value !== null && value > 0) {
    const size = `${value} ${unit}`;
    return sizeUnitOrPack(size, unit, size);
  }
  return text ? sizeUnitOrPack(text, unit, text.replace(/\s+/g, " ").trim()) : { unit, pack_size: null, rule: null };
}

export function parseJsonLdProducts(
  html: string,
  pageUrl: string,
  allowedHosts: ReadonlySet<string>,
): ProductCandidate[] {
  const out: ProductCandidate[] = [];
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    const parsed = safeJsonParse(m[1]!.trim());
    if (parsed === undefined) continue; // never repaired
    const nodes: any[] = [];
    collectNodes(parsed, nodes);
    for (const node of nodes) {
      if (!hasType(node, "Product")) continue;
      const name = normalizeProductName(decodeHtmlEntities(String(node.name ?? "")));
      if (!name) continue;
      const offers: any[] = Array.isArray(node.offers) ? node.offers : node.offers ? [node.offers] : [];
      let price: number | null = null;
      let isFrom = false;
      let unit: UnitOrPack | null = null;
      const values: number[] = [];
      const rawPrices: string[] = [];
      let exclVat = false;
      const stock: StockStatus[] = [];
      for (const offer of offers) {
        if (!offer || typeof offer !== "object") continue;
        const spec = Array.isArray(offer.priceSpecification) ? offer.priceSpecification[0] : offer.priceSpecification;
        const currency = offer.priceCurrency ?? spec?.priceCurrency;
        if (!isNok(currency)) continue;
        // Availability only from the offers the price logic accepts (NOK). No
        // accepted offer → stock stays empty → combineStockStatus gives unknown
        // (fail safe: never a sold-out mark from a non-NOK offer).
        stock.push(schemaAvailabilityStatus(offer.availability));
        const vatIncl = spec?.valueAddedTaxIncluded ?? offer.valueAddedTaxIncluded;
        if (vatIncl === false || vatIncl === "false" || vatIncl === "False") exclVat = true;
        if (hasType(offer, "AggregateOffer")) {
          if (offer.lowPrice !== undefined) rawPrices.push(`low=${String(offer.lowPrice)}`);
          if (offer.highPrice !== undefined) rawPrices.push(`high=${String(offer.highPrice)}`);
          const low = parseMachinePrice(offer.lowPrice);
          const high = parseMachinePrice(offer.highPrice);
          if (low !== null) {
            values.push(low);
            if (high === null || high !== low) isFrom = true;
          }
        } else {
          const rawP = offer.price ?? spec?.price;
          if (rawP !== undefined && rawP !== null) rawPrices.push(String(rawP));
          const p = parseMachinePrice(rawP);
          if (p !== null) values.push(p);
        }
        unit = unit ?? offerUnit(offer);
      }
      if (values.length > 0) {
        const min = Math.min(...values);
        price = roundNok(min);
        if (values.some((v) => v !== min)) isFrom = true;
      }
      unit = unit ?? nameUnitOrPack(name);
      const c: ProductCandidate = {
        name,
        price_nok: price,
        price_text: formatPriceText(price, "NOK", isFrom),
        unit: unit.unit,
        price_is_from: isFrom,
        source_url: sameHostUrl(node.url, pageUrl, allowedHosts) ?? pageUrl,
        tier: "jsonld",
        raw_price_text: rawPrices.length ? rawPrices.join(" | ") : null,
        pack_size: unit.pack_size,
        rules: unit.rule ? [unit.rule] : [],
        stock_status: combineStockStatus(stock),
      };
      if (exclVat) markExclVat(c);
      out.push(c);
    }
  }
  return out;
}
