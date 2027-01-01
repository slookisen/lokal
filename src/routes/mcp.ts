/**
 * MCP Streamable HTTP Transport — Remote MCP endpoint for ChatGPT & other AI platforms
 *
 * This adds a /mcp endpoint to the Express server that speaks the MCP protocol
 * over Streamable HTTP (the transport ChatGPT, OpenAI Agents SDK, and other
 * remote clients use). Unlike the stdio MCP server (npm package), this runs
 * server-side and calls internal services directly — no HTTP round-trip.
 *
 * Endpoint: POST https://rettfrabonden.com/mcp
 *           GET  https://rettfrabonden.com/mcp  (SSE stream for notifications)
 *           DELETE https://rettfrabonden.com/mcp (session cleanup)
 *
 * ChatGPT Developer Mode: paste https://rettfrabonden.com/mcp as the MCP URL.
 */

import { publicAgentProductName, withPublicNameKeys } from "../services/organic-public";
import { mcpPackageVersion } from "../config/mcp-versions";
import { withProducerInstructions } from "../services/produsent-ai-flater";
import { isRfbAiSjekkEnabled } from "../services/veier-inn-flags";
import { Router, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { marketplaceRegistry, type DiscoverMeta } from "../services/marketplace-registry";
import { knowledgeService, parseProductPrice, productPriceText, isProductHeader, isProductNoise } from "../services/knowledge-service";
import { isDebioVerifiedValue, isOrganicClaimUmbrella } from "../services/organic-claims";
import { slugify } from "../utils/slug";
import { textEntries } from "../utils/text-entries";
import { areGenericCategoryNames, isGenericCategoryName, isCategoryLabel } from "../utils/category-label";
import { openingHoursText } from "../utils/opening-hours";
import { addAiUtmParams, aiClientFromHeaders, detectAiClient, sourceClientLabel } from "../utils/url-utm";
import { tagMcpToolResults } from "../middleware/ai-profile-links";
import { googleRangesAwareMax, isSideEffectToolCall, mcpPrimaryKey, sendMcpRateLimited } from "../middleware/mcp-rate-limit";
import { getDb } from "../database/init";
import { isDisplayablePhone } from "../services/contact-normalizer";
import { isJunkDescription, normalizeProse, stripHtmlTags } from "../services/description-quality";
import { geocodingService } from "../services/geocoding-service";
import { marketsAskedFor, marketsText, producersBesideMarkets } from "../services/rfb-market-search";
import { placeGivenUp, placeInSearch } from "../services/rfb-search-reading";
import { isNameMatch, WIDEST_KM, widenedNote, widenSearch } from "../services/rfb-search-widening";
import { buildSearchNote, formatPlaceLabel, isValidLatLng, resolveSearchRadiusKm } from "../utils/geo-query";
import { capFreeText, capName, capNameList } from "../utils/free-text";
import { mcpInternalErrorText, mcpToolInternalErrorResult } from "../utils/internal-error";
import { evaluateStockFreshness } from "../services/supply-graph";
import { stockSoftExpiryActiveFor, stockSoftExpiryBuyerTextNb } from "../services/stock-soft-expiry";
import { withAutoConfirmNotices } from "../services/order-auto-confirm";
import { isOrderAutoConfirmEnabled } from "../services/order-lifecycle";
import { findOffers, resolveOffersRadiusKm, resolveOffersLimit, offerProducerIdsWithEmail, withOfferEmailsWithheld, webshopShownProducerIds, type FindOffersResult } from "../services/catalog-offers";
import { planShopping, shoppingListUrl, shoppingPlannerEnabled } from "../services/shopping-planner";
import { isHandelisteEnabled } from "./handleliste-page";
import { WEBSHOP_T7_NB, webshopLinkActiveFor, webshopLinkedProducts, webshopFetchedDate, webshopProductRedirectUrl, webshopShopDomain, webshopInfoHeader, webshopSearchLine, recordWebshopLinkShows } from "../services/webshop-link";
import { splitQueryQuantity } from "../utils/query-quantity";
import { formatAddressLine } from "../utils/address-format";
import { preferNamedAssistant } from "../utils/url-utm";
import { setMcpSessionAssistant } from "../services/mcp-usage-logger";
import { DRINK_SUBCATEGORIES } from "../services/drink-taxonomy";
import {
  createCart as svcCreateCart,
  checkCartToken as svcCheckCartToken,
  addCartItem as svcAddCartItem,
  viewCart as svcViewCart,
  submitCart as svcSubmitCart,
  getOrder as svcGetOrder,
} from "../services/cart-service";


// dev-request 2026-07-25 fix 0g(ii): conversationService is deliberately NOT
// imported here any more — no tool served over /mcp starts a seller
// conversation. buildRequestMeta stays for session/traffic classification.
import { buildRequestMeta } from "../services/conversation-service";
import { isMcpInitializeRequestBody, sendMcpSessionNotFound } from "../services/mcp-session-protocol";
import { serveMcpRequestWithoutSession, shouldServeUnknownMcpIdStateless, TerminatedMcpIds } from "../services/mcp-stale-id-recovery";
import { serveModernMcpRequest } from "../services/mcp-modern-era";
import { foreignPlaceIn } from "../services/outside-norway";
import { searchRadiusKm } from "../services/rfb-search-area";
import { recordMcpDelivery } from "../services/profile-ai-deliveries";
import { searchCountable } from "../services/search-tracking";
import { isPlausibleNorwayCoord } from "../services/geo-distance";
import { BRAND_ENTITIES, brandMcpIcons, RFB_MCP_SERVER_TITLE } from "../config/brand-entities";
import { publicListableSql, failsProducerRoleGate, isAgentIdPubliclyVisible, notOwnerHiddenSql, ownerHidesAgent, withoutOwnerHidden, isContactHiddenAgentId, withoutContactFields, redactContactText, redactKnowledgeFreeText, HIDDEN_CONTACT_NOTE_NB } from "../services/agent-visibility";
import { shownUmbrellaType } from "../services/umbrella-indexability";
import { companyFooterLineHtml } from "../services/company-legal";
import { safeHonestCatalogCount } from "../services/honest-count";
import { isPaymentsEnabled, isPaymentsLifecycleActive, submitCartWithPayments, resolvePaymentsStripeClient } from "../services/payment-service";
import { isOrderAgentActionsEnabled, applyBuyerOrderCommand, buyerOrderStatusExtras, postBuyerOrderMessage } from "../services/buyer-order-actions";
import { isOrderMessagesEnabled, ORDER_MESSAGES_UNTRUSTED_NOTE, ORDER_MESSAGE_MAX_CHARS, ORDER_MESSAGE_RATE_LIMIT } from "../services/order-messages";
import { norwegianTermsForEnglishQuery } from "../i18n/product-glossary";
import { MCP_MAX_TOOL_INPUT_ELEMENTS, MCP_MAX_FILTER_LIST, MCP_MAX_SHOPPING_ITEMS, mcpListTooLongResult, parseMcpAddedSince, mcpInvalidAddedSinceResult } from "../services/mcp-input-limits";
import { publicFieldChoices, publicFieldChoicesForMany, withoutHiddenContact, hidesPrices, publicAgentInfo, type PublicFieldChoices } from "../owner-features/enforce";
import { emailRevealGuardEnabled, revealEmailFor, withKnowledgeEmailNull } from "../services/email-reveal-guard";
import { redactEmailsInText, withEmailsRedactedIn } from "../services/email-text-redact";
import { contactFormOnlyIds } from "../services/contact-form-only";

const router = Router();

// ─── Product formatting for MCP ────────────────────────────
// Uses shared parseProductPrice() from knowledge-service.

// orch-pr-14: normalize a product's clean name exactly like the catalog
// backfill writer (src/routes/marketplace-catalog.ts → normalizeName) does
// when it computes products.name_norm. Keeping this byte-identical is what
// lets us join the knowledge-products (name only) back to the catalog rows
// that actually carry the product_id consumed by lokal_cart_add_item.
export function normalizeProductName(name: string): string {
  return name.toLowerCase().trim().replace(/\s+/g, " ");
}

// orch-pr-14: build a name_norm → catalog product_id map for one agent.
// The id surfaced here is `products.id` — the SAME column lokal_cart_add_item
// validates via cart-service.addCartItem (`SELECT p.id FROM products p WHERE
// p.id = ?`). Only in_stock rows are included so we never advertise an id the
// cart would reject. Returns an empty map if the catalog has no rows for this
// agent (e.g. backfill not yet run) — callers then format products as before.
export function getCatalogProductIdMap(agentId: string, db?: any): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const conn = db ?? getDb();
    const rows = conn.prepare(
      "SELECT id, name_norm FROM products WHERE agent_id = ? AND availability = 'in_stock'"
    ).all(agentId) as Array<{ id: string; name_norm: string }>;
    for (const r of rows) {
      // First write wins; UNIQUE(agent_id, name_norm) means at most one row anyway.
      if (!map.has(r.name_norm)) map.set(r.name_norm, r.id);
    }
    withPublicNameKeys(agentId, map, normalizeProductName, conn);
  } catch {
    // Never let a catalog lookup break discovery output — degrade to name-only.
  }
  return map;
}

/**
 * The products a producer's card lists: the profile's own list, and, while
 * RFB_AI_SJEKK_ENABLED is on, in front of it the goods the producer has
 * stated in the catalog that the profile's list does not have.
 *
 * «Ny vare» in the owner portal (source 'owner') and a list the producer
 * confirmed and an admin entered (source 'admin') are written to the catalog
 * only, so the card did not have them: an assistant was not told about goods
 * the owner had entered, and the check on «For produsenter» (rfb-ai-sjekk.ts),
 * which shows this card, said «Dette mangler: varer» to that owner. The
 * check says «Dette får en AI-assistent vite om deg», so the card and the
 * check go together: with the flag off (the default) the card is as before,
 * byte for byte.
 *
 * The stated goods come first: an entry that follows a heading in the
 * profile's list would be read as part of that heading's group. A row whose
 * name the profile's list already has is not repeated (the catalog's id and
 * availability are attached to that line as before).
 *
 * The profile's list uses a name in capitals as a heading («🐑 LAM») and
 * some names as notes (isProductHeader, isProductNoise), and the card
 * prints a heading without looking at the owner's choice to hide prices. A
 * catalog row is always one of the producer's goods, so a name in capitals
 * («HONNING») is handed on with only its first letter in capitals
 * («Honning»): the same good, the same catalog id (ids go by the name in
 * lower case), and a line like every other. A name the card would drop as a
 * note is left out here, so it is not counted as a good the card shows.
 */
export function productsForCard(agentId: string, knowledgeProducts: unknown, db?: any): unknown {
  if (!isRfbAiSjekkEnabled()) return knowledgeProducts;
  try {
    const own = Array.isArray(knowledgeProducts) ? knowledgeProducts : [];
    const known = new Set<string>();
    for (const p of own) {
      const ownName = productNameOf(p);
      // A heading or a note in the profile's list is no good: «HONNING» as a heading does not stand in for the good «Honning».
      if (!ownName || isProductHeader(ownName) || isProductNoise(ownName)) continue;
      known.add(normalizeProductName(parseProductPrice(p as any).cleanName));
    }
    const rows = (db ?? getDb()).prepare(
      "SELECT name, name_norm, unit, price_nok, category FROM products WHERE agent_id = ? AND source IN ('owner', 'admin') ORDER BY name COLLATE NOCASE, id"
    ).all(agentId) as Array<{ name: string; name_norm: string; unit: string | null; price_nok: number | null; category: string | null }>;
    const stated: Array<{ name: string; price?: string; category?: string }> = [];
    for (const r of rows) {
      const written = typeof r.name === "string" ? r.name.trim() : "";
      if (!written || isProductNoise(written)) continue;
      const name = isProductHeader(written)
        ? written.toLocaleLowerCase("nb").replace(/\p{L}/u, (c) => c.toLocaleUpperCase("nb"))
        : written;
      // An organic row whose public name is another row's name is that good: the other row stands for it.
      const shown = publicAgentProductName(agentId, name);
      if (shown !== name && rows.some((o) => o !== r && o.name_norm === normalizeProductName(shown))) continue;
      if (isProductHeader(name) || known.has(r.name_norm) || known.has(normalizeProductName(name)) || known.has(normalizeProductName(shown))) continue;
      known.add(normalizeProductName(name));
      known.add(normalizeProductName(shown));
      const amount = typeof r.price_nok === "number" && Number.isFinite(r.price_nok) && r.price_nok > 0 ? r.price_nok : null;
      const price = amount === null ? undefined
        : `kr ${Number.isInteger(amount) ? String(amount) : amount.toFixed(2).replace(".", ",")}${r.unit ? `/${r.unit}` : ""}`;
      stated.push({ name: shown, ...(price ? { price } : {}), ...(r.category ? { category: r.category } : {}) });
    }
    return stated.length ? [...stated, ...own] : knowledgeProducts;
  } catch {
    // Never let a catalog lookup break the card: the profile's own list, as before.
    return knowledgeProducts;
  }
}

/** One catalog row's availability, as lokal_info annotates a product with it. */
export interface CatalogAvailability {
  availability: string;
  availabilityUpdatedAt: string | null;
  /** products.availability_source ('producer_dashboard' when the producer set it). */
  availabilitySource?: string | null;
  /** B2b-2: soft window only (rule active for the producer) — when the producer last confirmed the row (ISO). */
  stockConfirmedAt?: string;
  /** B2b-2: present (true) with stockConfirmedAt — the producer confirms the order before it holds. */
  needsProducerConfirmation?: true;
}

// dev-request 2026-07-13-supply-graph-v1 (Slice 1): per-agent name_norm →
// effective-availability lookup, built the same way getCatalogProductIdMap()
// builds its id map. Deliberately NOT filtered to availability='in_stock' —
// unlike the id map (which only advertises cart-eligible ids), this exists to
// SURFACE the current effective availability (including 'unknown' for a
// stale producer_dashboard row, or 'out_of_stock' etc.) for every catalog
// row, so callers can annotate products regardless of stock state.
// Slice I-S (F2): the row's availability_source is carried along, so
// formatProductsForMcp keeps a row the producer set as a product.
export function getCatalogAvailabilityMap(
  agentId: string,
  db?: any
): Map<string, CatalogAvailability> {
  const map = new Map<string, CatalogAvailability>();
  try {
    const conn = db ?? getDb();
    const rows = conn
      .prepare(
        "SELECT name_norm, availability, availability_updated_at, availability_source FROM products WHERE agent_id = ?"
      )
      .all(agentId) as Array<{
      name_norm: string;
      availability: string;
      availability_updated_at: string | null;
      availability_source: string;
    }>;
    const now = new Date();
    // B2b-2: the order path's stock rule (stock-soft-expiry.ts). Rule off →
    // evaluateStockFreshness() is exactly computeEffectiveAvailability().
    const softExpiry = stockSoftExpiryActiveFor(agentId);
    for (const r of rows) {
      // First write wins; UNIQUE(agent_id, name_norm) means at most one row anyway.
      if (!map.has(r.name_norm)) {
        const fresh = evaluateStockFreshness(r.availability, r.availability_updated_at, r.availability_source, now, softExpiry);
        map.set(r.name_norm, {
          availability: fresh.availability,
          availabilityUpdatedAt: r.availability_updated_at ?? null,
          availabilitySource: r.availability_source,
          ...(fresh.needs_producer_confirmation && fresh.stock_confirmed_at
            ? { stockConfirmedAt: fresh.stock_confirmed_at, needsProducerConfirmation: true as const }
            : {}),
        });
      }
    }
    withPublicNameKeys(agentId, map, normalizeProductName, conn);
  } catch {
    // Never let a catalog lookup break discovery output — degrade to no availability annotation.
  }
  return map;
}

// Integration test 2026-10-17 (AI-1): the knowledge fields are JSON columns
// (knowledge-service rowToKnowledge) whose shape the type does not guarantee,
// so `products` may hold a string, an object or null entries. A product only
// counts when it is an object with a string name.
function productNameOf(p: unknown): string {
  const name = p && typeof p === "object" ? (p as { name?: unknown }).name : undefined;
  return typeof name === "string" ? name.trim() : "";
}

/** The note under lokal_info's «Kategorier:» line (I-N). */
export const MCP_CATEGORY_LABELS_NOTE =
  "_Dette er kategorinavn, ikke oppførte produkter — spør produsenten hva som selges. / " +
  "These are category names, not listed products; ask the producer what they sell._";

/**
 * The product list of lokal_info (and of lokal_search's detailed view).
 * Integration test 2026-10-17, slice I-N (AI2-02): an entry that is only a
 * generic category label (isCategoryLabelProduct, e.g. «Honning» or «Kjøtt»
 * written by the enrichment's category inference) is listed under
 * «Kategorier:» instead, without a catalog id or availability: it is no
 * product a cart could take or a stock status could be claimed for. Every
 * other entry is rendered exactly as before. Slice I-S (F2): an entry whose
 * catalog row the producer set (availabilitySource 'producer_dashboard') is
 * a product, with its id and availability.
 */
export function formatProductsForMcp(
  products: unknown,
  productIdByNorm?: Map<string, string>,
  availabilityByNorm?: Map<string, CatalogAvailability>,
  opts: {
    hidePrices?: boolean;
    /**
     * «Kjøp i nettbutikken» skive 3 (spec §3.1): name_norm → the product's
     * counting link and fetch date, only for a producer with the choice in
     * effect (lokal_info). Such a line gets «· kjøp: <url>  · pris hentet:
     * <dato>» instead of «· id: <uuid>». Absent: every line as before.
     */
    webshopLinks?: ReadonlyMap<string, { url: string; fetchedDate: string }>;
  } = {}
): string {
  if (!Array.isArray(products) || !products.length) return "";

  const lines: string[] = [];
  let productCount = 0;
  // I-N: the category labels, once each (case-insensitive), as first written.
  const categoryLabels = new Map<string, string>();

  for (const p of products) {
    const name = productNameOf(p);
    if (!name) continue;

    const { cleanName, price, section } = parseProductPrice(p);

    // Section header. I-F: the price and category are DB JSON too — an object
    // used to render as "[object Object]", so only text is shown.
    const priceText = productPriceText(p.price);
    if (section && isProductHeader(name)) {
      lines.push(`\n**${section}**`);
      if (priceText && !/^\d/.test(priceText)) lines.push(`_${priceText}_`);
      continue;
    }

    // Skip noise
    if (isProductNoise(name)) continue;

    if (isCategoryLabelProduct(p, availabilityByNorm?.get(normalizeProductName(cleanName))?.availabilitySource)) {
      const key = cleanName.toLowerCase();
      if (!categoryLabels.has(key)) categoryLabels.set(key, cleanName);
      continue;
    }

    // Product line
    const cat = typeof p.category === "string" && p.category && p.category !== "other" ? ` [${p.category}]` : "";
    const priceStr = price && !opts.hidePrices ? ` — ${price}` : "";
    const seasonal = p.seasonal ? " 🌿sesong" : "";
    // orch-pr-14: append the catalog product_id when this product exists in the
    // products table (in_stock). This is the id an MCP-only agent passes to
    // lokal_cart_add_item — without it, a pure-MCP buyer could see prices but
    // had no way to reference a product for the cart. `· id: <uuid>` is both
    // human-readable and trivially machine-parseable.
    const pid = productIdByNorm?.get(normalizeProductName(cleanName));
    const webshopLink = opts.webshopLinks?.get(normalizeProductName(cleanName));
    const idStr = webshopLink
      ? `  · ${WEBSHOP_T7_NB}: ${webshopLink.url}  · pris hentet: ${webshopLink.fetchedDate}`
      : pid ? `  · id: ${pid}` : "";
    // dev-request 2026-07-13-supply-graph-v1 (Slice 1): additive availability
    // annotation — effective value (post supply-graph staleness check) plus
    // the raw producer-set timestamp when one exists. Absent entirely when
    // the product has no matching catalog row, same conditional pattern as
    // `idStr` above — purely additive, existing text is untouched.
    const avail = availabilityByNorm?.get(normalizeProductName(cleanName));
    const availStr = avail ? `  · availability: ${avail.availability}` : "";
    const availUpdatedStr = avail?.availabilityUpdatedAt ? `  · availability_updated_at: ${avail.availabilityUpdatedAt}` : "";
    // B2b-2: a row in the soft window (rule active) carries its confirmation
    // date, the flag and the buyer text: the assistant states the date and
    // that the producer confirms the order — never a plain «in stock».
    const softStr = avail?.needsProducerConfirmation && avail.stockConfirmedAt
      ? `  · stock_confirmed_at: ${avail.stockConfirmedAt}  · needs_producer_confirmation: true  · ${stockSoftExpiryBuyerTextNb(avail.stockConfirmedAt)}`
      : "";
    lines.push(`- ${cleanName}${cat}${priceStr}${seasonal}${idStr}${availStr}${availUpdatedStr}${softStr}`);
    productCount++;
  }

  const productSection = productCount > 0 ? `\n## Produkter (${productCount} stk)\n${lines.join("\n")}` : "";
  const categorySection = categoryLabels.size
    ? `\n**Kategorier:** ${[...categoryLabels.values()].join(", ")}\n${MCP_CATEGORY_LABELS_NOTE}`
    : "";
  // A blank line between the two, so the line is not read as part of the last list item.
  return [productSection, categorySection].filter(Boolean).join("\n");
}

/**
 * Integration test 2026-10-17 (I-F): the knowledge part of one row of a
 * result list (lokal_search, lokal_discover). An error there leaves that
 * row's knowledge out — the producer is still listed — instead of failing the
 * whole list. It is logged as `[knowledge-guard]` with the tool, the agent id,
 * the error class and where it was thrown, never the message: it can quote
 * the stored value (JSON.parse's does), and the row holds contact details.
 */
export function knowledgeRowOrSkip<T>(tool: string, agentId: string, skipped: T, read: () => T): T {
  try {
    return read();
  } catch (err) {
    console.error(`[knowledge-guard] ${tool}: knowledge of agent ${agentId} skipped (${errorKindAndSite(err)})`);
    return skipped;
  }
}

/** "TypeError at fn (file:line:col)": the error class and its first stack frame, no message. */
function errorKindAndSite(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  // A V8 stack starts with String(err), the name and the message (which can
  // span lines); the frames come after it.
  const stack = err.stack ?? "";
  const header = String(err);
  const site = stack.startsWith(header)
    ? stack.slice(header.length).split("\n").map((l) => l.trim()).find((l) => l.startsWith("at "))
    : undefined;
  return site ? `${err.name} ${site}` : err.name;
}

/**
 * Contact + product summary of one search result. `products` is the
 * producer's product list without section headers and noise (I-N reads it
 * to tell a listed product from a category label); it is absent when the
 * summary could not be built (no such agent, or a knowledge row that fails).
 */
export interface AgentKnowledgeSummary {
  contact?: any;
  productSummary?: string;
  productsCount: number;
  products?: readonly unknown[];
  /** S2c-1: the owner hid prices (products.show_prices). */
  hidePrices?: boolean;
}

// Build contact + product summary for a given agent ID, used by search results.
// I-F: one row's error leaves its summary out (knowledgeRowOrSkip).
export function getAgentKnowledgeSummary(tool: string, agentId: string, choices?: PublicFieldChoices | null): AgentKnowledgeSummary {
  return knowledgeRowOrSkip(tool, agentId, { productsCount: 0 }, () => buildAgentKnowledgeSummary(agentId, choices));
}

/**
 * The «🛒 …» line of a search result: the first five products with prices,
 * and how many more there are. Slice I-S (F5): category labels are no
 * products here either (isCategoryLabelProduct), so a producer with only
 * labels has no line.
 */
function productSummaryText(realProducts: readonly unknown[], hidePrices = false): string | undefined {
  const listed = realProducts.filter((p) => !isCategoryLabelProduct(p));
  const topItems = listed.slice(0, 5).map((p: any) => {
    const { cleanName, price } = parseProductPrice(p);
    return price && !hidePrices ? `${cleanName} (${price})` : cleanName;
  });
  return topItems.length
    ? `🛒 ${topItems.join(", ")}${listed.length > 5 ? ` +${listed.length - 5} flere` : ""}`
    : undefined;
}

/**
 * «Kjøp i nettbutikken» skive 3: the shop domain of a producer with the
 * choice in effect (T9 / T10), or null — always null with the flag off, with
 * no database read. A failed lookup is null too (the answer as before).
 */
export function webshopDomainForMcp(agentId: string, website?: string | null): string | null {
  try {
    if (!webshopLinkActiveFor(agentId)) return null;
    const site = website !== undefined ? website : knowledgeService.getAgentInfo(agentId)?.knowledge?.website;
    return webshopShopDomain(typeof site === "string" ? site : null);
  } catch (e) {
    console.error(`[webshop-link] lokal tool lookup failed for ${agentId}:`, e);
    return null;
  }
}

/**
 * Skive 3: name_norm → counting link and fetch date of each product of the
 * producer that passes the link rule and has a fetch date (lokal_info). Call
 * only when webshopDomainForMcp() gave a domain. Empty on a failed lookup.
 */
export function webshopLinksForMcp(agentId: string): Map<string, { url: string; fetchedDate: string }> {
  const map = new Map<string, { url: string; fetchedDate: string }>();
  try {
    for (const p of webshopLinkedProducts(getDb(), agentId)) {
      const fetchedDate = webshopFetchedDate(p.fetchedAt);
      if (!p.nameNorm || !fetchedDate || map.has(p.nameNorm)) continue;
      map.set(p.nameNorm, { url: webshopProductRedirectUrl(agentId, p.productId), fetchedDate });
    }
    withPublicNameKeys(agentId, map, normalizeProductName);
  } catch (e) {
    console.error(`[webshop-link] lokal_info link lookup failed for ${agentId}:`, e);
    map.clear();
  }
  return map;
}

/** Skive 3: T10 as one more line of a lokal_search / lokal_discover row (empty for every other producer). */
function webshopSearchLineFor(agentId: string, website?: string | null): string {
  const domain = webshopDomainForMcp(agentId, website);
  return domain ? `\n   ${webshopSearchLine(domain)}` : "";
}

function buildAgentKnowledgeSummary(agentId: string, choices?: PublicFieldChoices | null): AgentKnowledgeSummary {
  const info = knowledgeService.getAgentInfo(agentId);
  if (!info) return { productsCount: 0 };

  const k = withoutHiddenContact(info.knowledge || {} as any, choices);
  const hidePrices = hidesPrices(choices);
  const contact: any = {};
  if (k.address) contact.address = k.address;
  if (isDisplayablePhone(k.phone)) contact.phone = k.phone;
  if (k.email) contact.email = k.email;
  if (k.website) contact.website = k.website;

  const products: unknown[] = Array.isArray(k.products) ? k.products : [];
  const realProducts = products.filter((p) => {
    const n = productNameOf(p);
    return n && !isProductHeader(n) && !isProductNoise(n);
  });

  return {
    contact: Object.keys(contact).length ? contact : undefined,
    // Compact view: top 5 product names with prices
    productSummary: productSummaryText(realProducts, hidePrices),
    productsCount: realProducts.length,
    products: realProducts,
    ...(hidePrices ? { hidePrices } : {}),
  };
}

// ─── E-mail reveal guard (dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, S-A5 RFB-MCP) ──
// The producer e-mail in the MCP answers (lokal_info's ✉️ line, the ✉️ line
// of lokal_search / lokal_discover, contact_handoffs[].email of
// lokal_cart_submit and the lokal://producers/{agentId} resource) follows the
// per-IP limit of services/email-reveal-guard.ts on the rfb counter that the
// profile page /produsent/:slug, REST and A2A already share (switch
// EMAIL_REVEAL_GUARD_RFB, default off): CCBot never, a verified AI reader the
// higher limit, a trap-blocked IP none, and in a list each profile with an
// e-mail on its own, in the order shown. Withheld, the e-mail is left out as
// for a producer without one (no ✉️ line; email null in JSON) — no new field,
// no new text. S-D2: a contact-form-only producer (CONTACT_FORM_RFB on) is
// withheld too and spends no budget (as rfbEmailHiddenIds on the REST side).
// Both switches off → nothing is read and every answer is as before.
//
// The tool handlers run inside the POST handler's transport.handleRequest, so
// the Express request (req.ip — the app's one trusted client IP — and the
// User-Agent) reaches them through this store, as in dental-mcp.ts. MCP calls
// from ChatGPT / Claude come from the platform's shared egress IPs: they get
// the higher AI-reader limit only when the User-Agent and IP match the
// operator's published list (email-reveal-ai-readers.ts), else the base
// limit; there is no other exemption. Switch on with no request in reach
// (not over HTTP) → fail closed: no e-mail, as for no IP.
const rfbMcpRequestStore = new AsyncLocalStorage<Request>();

/** Runs `fn` with `req` in reach of the RFB MCP tool handlers (the e-mail reveal guard's client). */
export function withRfbMcpRequest<T>(req: Request, fn: () => T): T {
  return rfbMcpRequestStore.run(req, fn);
}

/**
 * The ids among `idsWithEmail` (each a producer whose e-mail this answer
 * would show, in the order shown) whose e-mail this MCP answer leaves out.
 * null when EMAIL_REVEAL_GUARD_RFB and CONTACT_FORM_RFB are both off: the
 * caller then changes nothing.
 */
export function rfbMcpEmailWithheldIds(idsWithEmail: readonly string[]): ReadonlySet<string> | null {
  const guardOn = emailRevealGuardEnabled("rfb");
  const flagged = contactFormOnlyIds(getDb(), idsWithEmail);
  if (!guardOn && flagged === null) return null;
  const withheld = new Set<string>(flagged ?? []);
  const rest = idsWithEmail.filter((id) => !withheld.has(id));
  if (guardOn && rest.length > 0) {
    const req = rfbMcpRequestStore.getStore();
    const allowed = req ? revealEmailFor(req, "rfb", rest) : null;
    for (const id of rest) if (!allowed?.has(id)) withheld.add(id);
  }
  return withheld;
}

/** A search result's contact without its e-mail: what a producer without one has (undefined when nothing is left). */
function contactWithoutEmail(contact: any): any {
  if (!contact) return contact;
  const { email: _email, ...rest } = contact;
  return Object.keys(rest).length ? rest : undefined;
}

/** The contact a list row shows: without the e-mail when `withheld` has the producer. */
function shownContact(contact: any, agentId: string, withheld: ReadonlySet<string> | null): any {
  return withheld?.has(agentId) ? contactWithoutEmail(contact) : contact;
}

/**
 * S-A6a («fritekst»): a listed producer with an address in its description
 * replaced when its e-mail is withheld from this answer (as given otherwise;
 * switches off: always).
 */
function shownAgent(agent: any, withheld: ReadonlySet<string> | null): any {
  return withheld?.has(agent?.id) ? withEmailsRedactedIn(agent, ["description"]) : agent;
}

// ─── Integration test 2026-10-17 (AI-1): tolerant fields, no leaked errors ──
// lokal_info answered `k.openingHours.map is not a function` for producers
// whose openingHours is stored as text: `?.length` is true for a string too,
// and the SDK puts an uncaught handler error's message into the tool result.

// textEntries — the text entries of a list-valued DB JSON field — lives in
// utils/text-entries.ts since slice I-F (knowledge-service.ts uses it too);
// it is re-exported here so this module's exports stay as they were.
export { textEntries };

/**
 * The «Åpningstider» section of lokal_info. Slice I-H: the entries and their
 * text come from utils/opening-hours.ts (openingHoursText), the reading the
 * producer page and the A2A auto-reply use too, so every stored form shows
 * the same hours on all three: {day, open, close} renders as before ("Man
 * 10:00–17:00"), {day, hours}, {day, from, to}, {days, …}, a period, a note
 * without times and day names such as "monday", "Lørdag" or "Man-fre" are
 * shown, a text entry or free text for the whole field is shown as it is,
 * and anything else is left out (I-A: it used to render as "undefined").
 * Slice I-O: text in the day-and-time form ("Man-Fre 07-22, Lor 08-22") is
 * read as its days and times ("Man–Fre 07:00–22:00, Lør 08:00–22:00"), and a
 * season note is shown with the times it limits.
 */
export function formatOpeningHoursForMcp(openingHours: unknown): string {
  const text = openingHoursText(openingHours);
  return text ? `\n## Åpningstider\n${text}` : "";
}

/**
 * The whole text of a tool result when its handler throws. Without it the
 * SDK returns the raw exception message (createToolError), which is how a
 * JavaScript TypeError reached ChatGPT. The detail is logged instead.
 */
export const MCP_INTERNAL_ERROR_TEXT = mcpInternalErrorText("Rett fra Bonden");

/**
 * Wraps a tool handler: an uncaught error is logged with the tool name and
 * becomes an isError result with MCP_INTERNAL_ERROR_TEXT. The arguments are
 * not logged (lokal_cart_* carry buyer contact details and the buyer_ref token).
 */
export function guardToolHandler<H extends (...args: any[]) => unknown>(tool: string, handler: H): H {
  const guarded = async (...args: Parameters<H>) => {
    try {
      return await handler(...args);
    } catch (err) {
      return mcpToolInternalErrorResult("mcp", MCP_INTERNAL_ERROR_TEXT, tool, err);
    }
  };
  return guarded as unknown as H;
}

/**
 * The text of a tool result that returns a cart-service result as JSON.
 * A 5xx result carries internal error text: submitCart answers a failed
 * transaction with `Submit failed: ${err.message}`, which is the database's
 * own message. Such a result keeps its JSON shape and status, its error
 * becomes MCP_INTERNAL_ERROR_TEXT, and the detail is logged without the
 * arguments (they carry buyer data). A 4xx error is a fixed text meant for
 * the buyer ("Cart is empty", "1 item(s) are no longer available") and is
 * returned as it is.
 */
export function cartResultText(tool: string, result: { success: boolean; status?: unknown; error?: unknown }): string {
  if (result.success === false && typeof result.status === "number" && result.status >= 500) {
    console.error(`[mcp] ${tool} failed: status ${result.status}:`, String(result.error));
    return JSON.stringify({ ...result, error: MCP_INTERNAL_ERROR_TEXT }, null, 2);
  }
  return JSON.stringify(result, null, 2);
}

/**
 * The most items one lokal_find_offers call looks up (dev-request
 * 2026-10-17-integrasjonstest-oppfolging, slice I-Y2, FUNN
 * rfb-find-offers-items-uten-antallstak). Each item is a catalog lookup and
 * the schema has no max (it is frozen while OpenAI reviews the app), so 5000
 * items took about 5 s on live-like data, and a 1 MB list tens of seconds.
 * A shopping list is far shorter. The items past the cap are left out, and
 * the answer says so (offersItemsOmittedText).
 */
export const MAX_OFFER_ITEMS = 20;

/** How many of the items left out the note names (offersItemsOmittedText). */
const OMITTED_OFFER_ITEMS_NAMED = 5;

/**
 * The note of a lokal_find_offers answer that left items out (NO / EN): the
 * first MAX_OFFER_ITEMS of `items` were looked up. It names the first
 * OMITTED_OFFER_ITEMS_NAMED items left out, each cut as a name (capName), so
 * the client can ask for exactly those.
 */
export function offersItemsOmittedText(items: readonly string[]): string {
  const asked = items.length;
  const left = asked - MAX_OFFER_ITEMS;
  const named = items.slice(MAX_OFFER_ITEMS, MAX_OFFER_ITEMS + OMITTED_OFFER_ITEMS_NAMED)
    .map((item) => JSON.stringify(capName(item))).join(", ");
  const no = `Bare de ${MAX_OFFER_ITEMS} første av ${asked} varene er slått opp, og ${left} er utelatt`;
  const en = `Only the first ${MAX_OFFER_ITEMS} of ${asked} items were looked up, and ${left} ${left === 1 ? "was" : "were"} left out`;
  if (left <= OMITTED_OFFER_ITEMS_NAMED) {
    return `${no}: ${named}. Spør etter ${left === 1 ? "den" : "dem"} i et nytt kall. / ` +
      `${en}: ${named}. Ask for ${left === 1 ? "it" : "them"} in another call.`;
  }
  return `${no}. De første av dem er ${named}. Spør etter resten i et nytt kall. / ` +
    `${en}, the first of them ${named}. Ask for the rest in another call.`;
}

// ─── Integration test 2026-10-17 (AI-3): generic category labels ───────────

// isGenericCategoryName — I-A's name rule — lives in utils/category-label.ts
// since slice I-S (catalog-offers.ts uses the same rule); it is re-exported
// here so this module's exports stay as they were.
export { isGenericCategoryName };

/**
 * Slice I-N (AI2-02): a product entry that is only a generic category label,
 * the kind the enrichment's category inference writes as product names
 * («Honning», «Kjøtt», «Egg»): a category name without a numeric price. A
 * category name with a price («Egg» at «60 kr/brett») is something the
 * producer listed, and stays a product; category inference never writes a
 * price. Slice I-S: the rule is utils/category-label.ts (isCategoryLabel),
 * and `availabilitySource` is that of the entry's catalog row, when known —
 * a row the producer set is a product (F2).
 */
export function isCategoryLabelProduct(p: unknown, availabilitySource?: string | null): boolean {
  const name = productNameOf(p);
  return !!name && isCategoryLabel({ name, hasPrice: !!parseProductPrice(p as any).price, availabilitySource });
}

/**
 * True when the product names a producer matched a search with
 * (DiscoverMeta.productMatches) include a real product. The registry's
 * product match also hits the generic category labels the enrichment writes
 * as product names («Honning», «Egg», «Bakervarer»); a producer that matched
 * only such labels is a category match.
 */
export function documentsListedProduct(matchedNames: readonly string[]): boolean {
  return matchedNames.length > 0 && !areGenericCategoryNames(matchedNames);
}

/**
 * documentsListedProduct, plus slice I-N: a matched category name that has a
 * price in the producer's product list is a listed product too
 * (isCategoryLabelProduct), as lokal_info lists it.
 */
function matchedListedProduct(matchedNames: readonly string[], products: readonly unknown[] | undefined): boolean {
  if (documentsListedProduct(matchedNames)) return true;
  if (!matchedNames.length || !products) return false;
  const matched = new Set(matchedNames.map((n) => n.trim().toLowerCase()));
  return products.some((p) => matched.has(productNameOf(p).toLowerCase()) && !isCategoryLabelProduct(p));
}

/**
 * Slice I-N (AI-3a): the category words of a search that a match is labelled
 * against. parseNaturalQuery turns each of them into a category but never
 * into a product term (PRODUCT_TERM_EXCLUSIONS in marketplace-registry.ts,
 * unchanged), so for «egg i Bergen» discover() has no product match that
 * tells «Ferske egg fra Fana» from a bakery's label «Egg». This list only
 * drives the labelling; the matching is untouched. Each word maps to the
 * product categories whose products count for it; the first is the category
 * parseNaturalQuery gives the word (slice I-W: `bakery` for "brød", which
 * also counts the old `bread`). The words are Norwegian, as the product
 * names are: an English query is read with the parser's own glossary
 * («meat» → «kjøtt»). Drink
 * words are not here: drink venues are found by category (Fase 5), and
 * «Drikke» is no product word.
 */
const CATEGORY_LABEL_WORDS: Readonly<Record<string, readonly string[]>> = {
  "grønnsaker": ["vegetables"], "grønt": ["vegetables"],
  "frukt": ["fruit"],
  "bær": ["berries"],
  "meieri": ["dairy"],
  "kjøtt": ["meat"],
  "fisk": ["fish"], "sjømat": ["fish"],
  "brød": ["bakery", "bread"], "bakervarer": ["bakery", "bread"],
  "urter": ["herbs"],
  "egg": ["eggs"],
};

/**
 * The category words (CATEGORY_LABEL_WORDS) of `query`, and of the Norwegian
 * terms parseNaturalQuery adds for its English food words
 * (norwegianTermsForEnglishQuery), whose category the parser detected; in
 * that order, once each. Words are whole tokens of the lower-cased text, with
 * the letter class of the registry's norwegianWordBoundary, so «egg» is found
 * in «egg i Bergen» and not in «eggerøre».
 */
export function categoryLabelWordsOf(query: string, categories: readonly string[] | undefined): string[] {
  if (!categories?.length) return [];
  const words: string[] = [];
  const text = [query, ...norwegianTermsForEnglishQuery(query)].join(" ").toLowerCase();
  for (const token of text.split(/[^0-9a-zà-öø-ÿ_]+/)) {
    const productCategories = Object.prototype.hasOwnProperty.call(CATEGORY_LABEL_WORDS, token) ? CATEGORY_LABEL_WORDS[token] : undefined;
    if (productCategories && categories.includes(productCategories[0]) && !words.includes(token)) words.push(token);
  }
  return words;
}

/** True when a product entry belongs to a category word: its name contains the word, or its category is one of the word's. */
function productBelongsToWord(p: unknown, word: string): boolean {
  if (productNameOf(p).toLowerCase().includes(word)) return true;
  const category = (p as { category?: unknown }).category;
  return typeof category === "string" && CATEGORY_LABEL_WORDS[word].includes(category.trim().toLowerCase());
}

/** A product without a category of its own (none, not text, or `other`), which could belong to any word. */
function hasNoOwnCategory(p: unknown): boolean {
  const category = (p as { category?: unknown }).category;
  return typeof category !== "string" || !category.trim() || category.trim().toLowerCase() === "other";
}

/**
 * How a producer's product list answers the category words of a search
 * (slice I-N, AI-3a):
 * - "listed": a product that is not a category label belongs to a word;
 * - "label": only category labels do («Egg»);
 * - "none": no product does, and every product that is not a label has a
 *   category of its own, so none of them is a word's product unseen;
 * - null: unknown — the list could not be read, or a product without a
 *   category of its own («Poteter» for «grønnsaker») could be one.
 */
export function categoryWordEvidence(
  products: readonly unknown[] | undefined,
  words: readonly string[],
): "listed" | "label" | "none" | null {
  if (!products) return null;
  let label = false;
  let unknown = false;
  for (const p of products) {
    if (!productNameOf(p)) continue;
    const isLabel = isCategoryLabelProduct(p);
    if (words.some((w) => productBelongsToWord(p, w))) {
      if (!isLabel) return "listed";
      label = true;
    } else if (!isLabel && hasNoOwnCategory(p)) {
      unknown = true;
    }
  }
  return label ? "label" : unknown ? null : "none";
}

/**
 * The words a lokal_search result is labelled against (ChatGPT app re-review
 * 2026-10-03, slices I-W, I-W2 and I-N): the product terms, or — with none —
 * the category words of the text. Moved out of lokal_search unchanged so the
 * WebMCP search tool (routes/rfb-webmcp.ts, A2A dev-request
 * 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene) labels its
 * rows by the same rule. `unmatched`: discover() found no product name for
 * the unknown words (DiscoverMeta.unmatchedTerms).
 */
export function searchMatchWords(input: {
  q: string;
  parsed: { categories?: string[] } & Record<string, unknown>;
  discoverMeta: DiscoverMeta;
  isSpecificQuery: boolean;
  unmatched: boolean;
}): { productTerms: string[]; labelWords: string[] } {
  const { q, parsed, discoverMeta, isSpecificQuery, unmatched } = input;
  const unknownTerms = (parsed as any)._unknownTerms as string[] | undefined;
  // I-W: the words step 3c matched in product names count as product terms.
  // I-W2: next to a category word the words only rank its producers, so
  // they count only when a product name matched them («Which bakeries
  // make kransekake»); otherwise the category words label as before.
  const unknownTermsCount = !!unknownTerms && !unmatched
    && (!parsed.categories?.length || !!discoverMeta.productMatches?.size);
  const productTerms = ((parsed as any)._productTerms as string[] | undefined)
    ?? (unknownTermsCount ? unknownTerms : undefined) ?? [];
  // Slice I-N (AI-3a): a search with no product term, only category words
  // («egg i Bergen», «meat»), is labelled against those words. A product
  // term («honning», «reinsdyr») is the more specific evidence and keeps
  // I-A's rule alone.
  const labelWords = isSpecificQuery || productTerms.length ? [] : categoryLabelWordsOf(q, parsed.categories);
  return { productTerms, labelWords };
}

/**
 * Whether one lokal_search result is a documented (listed-product) match or a
 * category match only (ChatGPT app re-review 2026-10-03, integration test
 * 2026-10-17 AI-3, slice I-N). Moved out of lokal_search unchanged, shared
 * with the WebMCP search tool (routes/rfb-webmcp.ts).
 */
export function searchMatchKind(input: {
  matchedNames: readonly string[];
  products: readonly unknown[] | undefined;
  productTerms: readonly string[];
  labelWords: readonly string[];
  matchReasons: readonly string[];
}): { documented: boolean; categoryOnly: boolean; categoryLabelOnly: boolean } {
  const { matchedNames, products, productTerms, labelWords, matchReasons } = input;
  const wordEvidence = labelWords.length ? categoryWordEvidence(products, labelWords) : null;
  const documented = matchedListedProduct(matchedNames, products) || wordEvidence === "listed";
  // Name matches bypass product scoring; absent product evidence in
  // that branch must not turn a named lookup into a category match.
  const nameMatch = matchReasons.some((m) => m.startsWith("Navnematch:") || m.startsWith("Mulig navnematch:"));
  // I-N: unknown evidence for category words (a product without a
  // category of its own, such as «Poteter» for «grønnsaker») is no
  // ground for a label.
  const categoryOnly = (productTerms.length > 0 || wordEvidence !== null) && !documented && !nameMatch;
  const categoryLabelOnly = matchedNames.length > 0 || wordEvidence === "label";
  return { documented, categoryOnly, categoryLabelOnly };
}

/**
 * The products a search matched, among the producer's products (slice I-N):
 * a product term match is a name discover() matched (DiscoverMeta.productMatches),
 * a category word match is productBelongsToWord. Category labels never count.
 */
export function isListedMatch(p: unknown, matchedNames: ReadonlySet<string>, words: readonly string[]): boolean {
  if (isCategoryLabelProduct(p)) return false;
  return matchedNames.has(productNameOf(p).toLowerCase()) || words.some((w) => productBelongsToWord(p, w));
}

/**
 * The products in the order their «🛒 …» summary shows them (slice I-N, AI-3a):
 * unchanged when every listed match is among the first five shown (category
 * labels are not shown, slice I-S); otherwise the listed matches come first,
 * so the product that made the match is shown (Bønes Gårdsmat's «Ferske egg
 * fra Fana» was its 7th product).
 */
export function productsWithMatchesShown(products: readonly unknown[], isMatch: (p: unknown) => boolean): readonly unknown[] {
  if (!products.filter((p) => !isCategoryLabelProduct(p)).slice(5).some(isMatch)) return products;
  return [...products.filter(isMatch), ...products.filter((p) => !isMatch(p))];
}

/**
 * dev-request 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, slice C: the
 * line of a compact lokal_search result that names the products which made a
 * documented match. `matchedNames` are discover()'s DiscoverMeta.productMatches
 * for the producer — from its product list (step 6b) or from its catalog rows
 * (step 3c, slice I-W), which can hold names the product list does not.
 * At most `MATCHED_PRODUCTS_SHOWN` names, once each (case-insensitive), as
 * names only: the price part of a name is never shown (parseProductPrice), so
 * a producer who hid prices shows none here. A section header, a noise line
 * and a category label are never shown: an entry of the producer's product
 * list is judged by isCategoryLabelProduct (a priced «Egg» is a product, as
 * lokal_info lists it); a name only in the catalog by isGenericCategoryName.
 * Undefined when no name is left, or when every name left is already one
 * of `alreadyShown` (the lower-cased names the «🛒 …» line shows): then that
 * line names the match already (I-N puts the matched products first), and
 * the result stays as it was.
 */
const MATCHED_PRODUCTS_SHOWN = 3;
export function matchedProductsLine(
  matchedNames: readonly string[],
  products: readonly unknown[] | undefined,
  alreadyShown: ReadonlySet<string> = new Set(),
): string | undefined {
  const entries = new Map<string, unknown>();
  for (const p of products ?? []) {
    const key = productNameOf(p).toLowerCase();
    if (key && !entries.has(key)) entries.set(key, p);
  }
  const shown = new Map<string, string>();
  for (const raw of matchedNames) {
    if (typeof raw !== "string") continue;
    const name = raw.trim();
    if (!name || isProductHeader(name) || isProductNoise(name)) continue;
    const entry = entries.get(name.toLowerCase());
    const cleanName = parseProductPrice({ name } as any).cleanName.replace(/\s+/g, " ").trim();
    if (!cleanName) continue;
    if (entry !== undefined ? isCategoryLabelProduct(entry) : isGenericCategoryName(cleanName)) continue;
    const key = cleanName.toLowerCase();
    if (!shown.has(key)) shown.set(key, cleanName);
  }
  if (!shown.size || [...shown.keys()].every((k) => alreadyShown.has(k))) return undefined;
  const names = [...shown.values()];
  const more = names.length > MATCHED_PRODUCTS_SHOWN ? ` +${names.length - MATCHED_PRODUCTS_SHOWN} flere` : "";
  return `🎯 Treff / match: ${names.slice(0, MATCHED_PRODUCTS_SHOWN).join(", ")}${more}`;
}

/** The lower-cased names the «🛒 …» line of `products` shows (productSummaryText: the first five that are no category label). */
function summaryShownNames(products: readonly unknown[] | undefined): Set<string> {
  return new Set((products ?? []).filter((p) => !isCategoryLabelProduct(p)).slice(0, 5)
    .map((p) => parseProductPrice(p as any).cleanName.replace(/\s+/g, " ").trim().toLowerCase()));
}

/**
 * Slice I-N (AI2-08): stored prose for MCP text. normalizeProse (entities
 * decoded, internal notes dropped), then the HTML tags scraped text can carry
 * (stripHtmlTags, which holds the rules and their trade-offs, slices I-N and
 * I-V). Text without a tag is returned exactly as normalizeProse gives it.
 */
export function mcpProse(text: string | null | undefined, lineBreak = "\n"): string {
  return stripHtmlTags(normalizeProse(text), lineBreak);
}

// ─── Tool definitions (shared logic) ────────────────────────
// These mirror the stdio MCP server tools but call services directly.

// ─── PR-110 (2026-06-04): geocode-enrichment for MCP natural-language search ──
// parseNaturalQuery deliberately skips geocoding (kept synchronous); the REST
// search route adds it via geocodingService.extractAndGeocode — but the MCP
// lokal_search handler never did. Result: every MCP search was nationwide
// text-match ("poteter Bod\u00f8" returned Bryne/Levanger/Dr\u00f8bak instead of Bod\u00f8
// Andelslandbruk 0.2 km away). This helper mirrors the REST route's step so
// MCP clients (ChatGPT/Claude) get the same geo-filtered results as the web.
// Exported for direct regression-testing. Returns the place's name, for the note
// to an answer from outside it.
export async function enrichParsedWithGeo(
  parsed: ReturnType<typeof marketplaceRegistry.parseNaturalQuery>,
  query: string
): Promise<string | undefined> {
  if (parsed.location) return undefined; // already resolved (e.g. explicit coords)
  try {
    const geo = await placeInSearch(parsed, query);
    if (geo) {
      parsed.location = { lat: geo.lat, lng: geo.lng };
      parsed.maxDistanceKm = searchRadiusKm(geo, (parsed as any)._nameQuery);
      if (geo.fylker) (parsed as any)._fylker = geo.fylker;
      return formatPlaceLabel(geo.name);
    }
  } catch {
    // Geocode failure must never break search — fall back to nationwide text-match.
  }
  return undefined;
}

// Exported for testing (dev-request 2026-07-25-reisesok Fase 0g): lets a test
// capture every tool's inputSchema + handler through a duck-typed server,
// without standing up a transport.
/**
 * Answer for a search that names a place outside Norway. Without it, "pizza
 * Rome" substring-matched the producer Romeriksmat — the opposite of the
 * submission's negative test case (ChatGPT app re-review 2026-10-03).
 */
function outsideNorwayAnswer(place: string) {
  return {
    content: [{
      type: "text" as const,
      text:
        `Rett fra Bonden dekker bare småskala matprodusenter i Norge, og «${place}» ligger utenfor. ` +
        "Ingen produsenter foreslås. / " +
        `Rett fra Bonden only covers small-scale food producers in Norway; "${place}" is outside that, ` +
        "so no producers are suggested.",
    }],
  };
}

/**
 * Slice I-W: lokal_search's answer to a search without a place when no product
 * name matches the words the parser could not read (`words`, quoted).
 */
function noProductMatchText(words: string): string {
  return `🔎 Ingen produsent har ${words} i produktlista eller i navnet, så søket gir ingen treff. ` +
    "Prøv et annet ord, en kategori (for eksempel «bakervarer» eller «honning») eller et produsentnavn. / " +
    `No producer lists ${words} as a product or has it in its name, so there are no matches. ` +
    "Try another word, a category (for example «bakery» or «honey») or a producer name.";
}

/**
 * A2A dev-request 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, slice A:
 * lokal_search's answer to a search of a quantity only («1kg», «500 g»): it
 * names no product, so no producers are listed (utils/query-quantity.ts).
 */
function quantityOnlyText(quantity: string): string {
  return `🔎 «${quantity}» er en mengde, ikke en vare. Si hvilken vare du ser etter, for eksempel «honning ${quantity}». / ` +
    `«${quantity}» is a quantity, not a product. Say which product you are looking for, for example «honey ${quantity}».`;
}

/** Slice I-W: the line above a list of the producers near a place when no product there matches `words`. */
function areaListText(words: string): string {
  return `🔎 Ingen produsent i området har ${words} i produktlista. Listen under er produsentene i området, ikke treff på ${words}; ` +
    "søk uten sted for hele landet. / " +
    `No producer in the area lists ${words}. The list below is the producers in the area, not matches for ${words}; ` +
    "search without a place to cover all of Norway.\n\n";
}

/**
 * B2b-2 (lokal_find_offers): an offer findOffers marked as in the soft window
 * (needs_producer_confirmation, stock_confirmed_at) also carries `stock_note`,
 * the buyer text with the date («Sist bekreftet av produsenten …»), before
 * `producer`. A result without such an offer is returned as it is.
 */
export function withStockNotes(result: FindOffersResult): FindOffersResult {
  if (!result.offers.some((o) => o.needs_producer_confirmation && o.stock_confirmed_at)) return result;
  return {
    ...result,
    offers: result.offers.map((o) => {
      if (!(o.needs_producer_confirmation && o.stock_confirmed_at)) return o;
      const { producer, ...rest } = o;
      return { ...rest, stock_note: stockSoftExpiryBuyerTextNb(o.stock_confirmed_at), producer };
    }),
  };
}

/**
 * T18b-2: the one sentence lokal_find_offers, lokal_cart_view and
 * lokal_cart_submit add to their descriptions, only while
 * ORDER_AUTO_CONFIRM_ENABLED is on (off: tools/list is unchanged).
 */
export const AUTO_CONFIRM_TOOL_NOTES = {
  offers: " auto_confirm=true on an offer means that the producer confirms an order for it right away and that it is binding when submitted: tell the buyer before you submit (auto_confirm_note has the text).",
  cart: " auto_confirm=true on a producer's group means that the producer confirms that order right away and that it is binding when submitted: tell the buyer before you submit (auto_confirm_note has the text).",
  submit: " A producer with auto_confirm=true in lokal_cart_view confirms the order right away: it is binding when submitted, and its status in orders[] is 'confirmed' instead of 'pending'. This needs buyer_email and contact_consent=true; otherwise the producer answers the order as usual. Always tell the buyer the status orders[] shows.",
} as const;

/**
 * ChatGPT shows its own step labels for a tool call; without these it strips
 * æ/ø/å from its generated text ("Fant eggtilbud n r bod"). Norwegian step
 * texts per tool, the same `_meta` keys as the Opplevagent MCP
 * (experiences-mcp.ts). dev-request 2026-11-09-rfb-chatgpt-knapper-til-appen,
 * part B. The `invoked` text of a tool that changes an order says that the
 * call was handled, never that something was sent, confirmed or cancelled
 * (the producer may still decline or the call may have been refused).
 */
export const RFB_TOOL_STEP_TEXTS: Readonly<Record<string, { invoking: string; invoked: string }>> = {
  lokal_search: { invoking: "Søker etter lokal mat …", invoked: "Fant lokal mat" },
  lokal_discover: { invoking: "Leter etter produsenter …", invoked: "Fant produsenter" },
  lokal_info: { invoking: "Henter produsentinfo …", invoked: "Hentet produsentinfo" },
  lokal_stats: { invoking: "Henter tall …", invoked: "Hentet tall" },
  lokal_list_umbrellas: { invoking: "Henter nettverk …", invoked: "Hentet nettverk" },
  lokal_get_umbrella_members: { invoking: "Henter medlemmer …", invoked: "Hentet medlemmer" },
  lokal_get_producer_affiliations: { invoking: "Henter tilknytninger …", invoked: "Hentet tilknytninger" },
  lokal_bm_next_markets: { invoking: "Ser etter Bondens marked …", invoked: "Fant markedsdager" },
  lokal_geocode: { invoking: "Finner stedet …", invoked: "Fant stedet" },
  lokal_find_offers: { invoking: "Ser etter varer å kjøpe …", invoked: "Fant tilbud" },
  lokal_plan_shopping: { invoking: "Lager handleplan …", invoked: "Handleplanen er klar" },
  lokal_cart_create: { invoking: "Lager handlekurv …", invoked: "Handlekurven er klar" },
  lokal_cart_add_item: { invoking: "Legger i kurven …", invoked: "Kurven er oppdatert" },
  lokal_cart_view: { invoking: "Henter handlekurven …", invoked: "Hentet handlekurven" },
  lokal_cart_submit: { invoking: "Sender inn henteordren …", invoked: "Henteordren er behandlet" },
  lokal_order_status: { invoking: "Henter ordrestatus …", invoked: "Hentet ordrestatus" },
  lokal_order_cancel: { invoking: "Avbestiller …", invoked: "Avbestillingen er behandlet" },
  lokal_order_picked_up: { invoking: "Melder henting …", invoked: "Hentingen er behandlet" },
  lokal_order_message: { invoking: "Sender melding …", invoked: "Meldingen er behandlet" },
};

/** The `_meta` of an RFB tool registration: the step texts of RFB_TOOL_STEP_TEXTS. */
function rfbToolStepMeta(tool: string): Record<string, string> {
  const t = RFB_TOOL_STEP_TEXTS[tool];
  if (!t) throw new Error(`RFB_TOOL_STEP_TEXTS has no step texts for ${tool}`);
  return { "openai/toolInvocation/invoking": t.invoking, "openai/toolInvocation/invoked": t.invoked };
}

/**
 * The card lokal_info answers with for one producer, and what it holds.
 * «Produsentløftet» P4 (A2A dev-request 2026-12-15-produsentloftet-p4-sjekk-
 * og-lavere-terskel-inn): the check on /selger («Se hva AI-assistenter får
 * vite om gården din») shows this same card, so the text is built in ONE
 * place: here. The tool handler adds only what belongs to an answer given to
 * an assistant (the delivery count and the webshop-link count).
 */
export interface LokalInfoCard {
  agentId: string;
  name: string;
  city: string | null;
  /** agents.is_verified: an owner has taken the profile over. */
  claimed: boolean;
  /** The answer's text, exactly as lokal_info returns it. */
  text: string;
  /** At least one webshop link is in the product list. */
  webshopLinkShown: boolean;
  /** Which parts the card shows. */
  shows: { about: boolean; phone: boolean; openingHours: boolean; products: boolean };
  /** The profile has a phone number stored that is not in the card (the owner hides it, or the row's contact is hidden). */
  phoneHidden: boolean;
}

/**
 * Builds lokal_info's card. null when there is no such producer or it is not
 * visible to AI assistants (the tool then answers «Fant ingen produsent …»).
 * The e-mail line follows the reveal guard (rfbMcpEmailWithheldIds), which
 * reads the request set with withRfbMcpRequest: every caller runs inside it.
 */
export function buildLokalInfoCard(agentId: string, opts: { clientIdentity?: string } = {}): LokalInfoCard | null {
  const info = knowledgeService.getAgentInfo(agentId);
  // Shared by-id visibility predicate (agent-visibility.ts; flag-gated —
  // off = served as before). allowCatalogHidden: the hidden test fixture
  // stays orderable by id.
  // S2c-2: audience "ai" — the owner's visibility.profile / ai_assistants.
  if (!info || !isAgentIdPubliclyVisible(getDb(), agentId, { surface: "ungated", allowCatalogHidden: true, audience: "ai" })) {
    return null;
  }

  const { agent, knowledge: rawKnowledge = {} as any, meta = {} as any } = info;
  // S2c-1: the owner's contact / price choices (null = not enforced).
  const ownerChoices = publicFieldChoices(agent.id);
  // A catalog_hidden row (the hidden test fixture): contact text in its
  // free-text fields (description, specialties, payment, delivery,
  // opening hours) is redacted as in `about` below.
  const contactHidden = isContactHiddenAgentId(getDb(), agent.id);
  const choiceKnowledge = withoutHiddenContact(rawKnowledge, ownerChoices);
  const k = contactHidden ? redactKnowledgeFreeText(choiceKnowledge) : choiceKnowledge;
  // S-A5 RFB-MCP: asked once, here, so S-A6a («fritekst») can replace an
  // address in `about` below when the ✉️ line is withheld. Same condition
  // as before (shown contact, stored e-mail), so the same count.
  const emailWithheld = !contactHidden && !!k.email && rfbMcpEmailWithheldIds([agent.id])?.has(agent.id) === true;
  const BASE_URL = process.env.BASE_URL || "https://rettfrabonden.com";
  const sections: string[] = [`# ${agent.name}`];

  if (agent.city) {
    sections.push(`📍 ${agent.city}${agent.isVerified ? "  ·  ✔ Verifisert av eier" : ""}`);
  }

  let aboutShown = false;
  if (k.about) {
    if (isJunkDescription(k.about)) {
      console.log(`[description-guard] suppressed junk knowledge.about (lokal_info) for ${agent.id} (${agent.name})`);
    } else {
      // Strip an appended internal pipeline note (Daniel 2026-09-03) —
      // an AI agent must not relay the fleet's own working notes either.
      // I-N (AI2-08): scraped HTML tags («<br />») are no text either.
      // I-S (F1): an about of only tags gives no section.
      const aboutRaw = mcpProse(k.about);
      // A hidden row's free text may carry a website, e-mail or phone number.
      const about = aboutRaw && contactHidden ? redactContactText(aboutRaw) : emailWithheld ? redactEmailsInText(aboutRaw) : aboutRaw;
      if (about) { sections.push(`\n${about}`); aboutShown = true; }
    }
  }

  if (contactHidden) {
    // A catalog_hidden row (the hidden test fixture) is still described by
    // id so it stays orderable, but its contact details and vCard link
    // are a real person's and appear in no public answer (agent-visibility.ts).
    sections.push(`\n${HIDDEN_CONTACT_NOTE_NB}`);
  } else {
    // Contact
    const contact: string[] = [];
    if (k.address) contact.push(`📍 ${formatAddressLine(k.address, k.postalCode, agent.city)}`);
    if (isDisplayablePhone(k.phone)) contact.push(`📞 ${k.phone}`);
    // S-A5 RFB-MCP: withheld, the ✉️ line is left out as for a producer without an e-mail.
    if (k.email && !emailWithheld) contact.push(`✉️ ${k.email}`);
    if (k.website) contact.push(`🌐 ${k.website}`);
    if (contact.length) sections.push(`\n## Kontakt\n${contact.join("\n")}`);

    // vCard
    sections.push(`\n🪪 [Last ned kontaktkort (vCard)](${addAiUtmParams(`${BASE_URL}/api/marketplace/agents/${agent.id}/vcard`, opts.clientIdentity)})`);
  }

  // Opening hours (an array, or free text — see formatOpeningHoursForMcp)
  const hoursSection = formatOpeningHoursForMcp(k.openingHours);
  if (hoursSection) sections.push(hoursSection);

  // Products — structured with parsed prices.
  // orch-pr-14: attach catalog product_id (products.id) to each in-stock
  // product so an MCP-only agent can pass it straight to lokal_cart_add_item.
  // «Kjøp i nettbutikken» skive 3 (spec §3.1): for a producer with the
  // choice in effect, T9 above the list and «· kjøp: <url>  · pris hentet:
  // <dato>» on each product with a link. Every other producer: as before.
  const webshopDomain = webshopDomainForMcp(agent.id, rawKnowledge?.website ?? null);
  const webshopLinks = webshopDomain ? webshopLinksForMcp(agent.id) : undefined;
  if (webshopDomain) sections.push(`\n${webshopInfoHeader(webshopDomain)}`);
  let webshopLinkShown = false;
  let productSection = "";
  const cardProducts = productsForCard(agent.id, k.products);
  if (Array.isArray(cardProducts) && cardProducts.length) {
    productSection = formatProductsForMcp(cardProducts, getCatalogProductIdMap(agent.id), getCatalogAvailabilityMap(agent.id),
      { hidePrices: hidesPrices(ownerChoices), webshopLinks: webshopLinks?.size ? webshopLinks : undefined });
    if (productSection) sections.push(productSection);
    webshopLinkShown = !!webshopLinks && [...webshopLinks.values()].some((l) => productSection.includes(l.url));
  }
  const specialties = textEntries(k.specialties);
  const certifications = textEntries(k.certifications);
  const paymentMethods = textEntries(k.paymentMethods);
  const deliveryOptions = textEntries(k.deliveryOptions);
  if (specialties.length) sections.push(`\n## Spesialiteter\n${specialties.map((s) => `- ${s}`).join("\n")}`);
  if (certifications.length) sections.push(`\n## Sertifiseringer\n${certifications.map((c) => `- ${c}`).join("\n")}`);
  if (paymentMethods.length) sections.push(`\n💳 **Betaling:** ${paymentMethods.join(", ")}`);
  if (deliveryOptions.length) sections.push(`🚚 **Levering:** ${deliveryOptions.join(", ")}`);

  if (meta.disclaimer) {
    const autoSources = textEntries(meta.autoSources);
    const src = autoSources.length ? ` (kilder: ${autoSources.join(", ")})` : "";
    sections.push(`\n---\n_${meta.disclaimer}${src}_`);
  }

  return {
    agentId: agent.id,
    name: agent.name,
    city: agent.city || null,
    claimed: !!agent.isVerified,
    text: sections.join("\n"),
    webshopLinkShown,
    shows: {
      about: aboutShown,
      phone: !contactHidden && isDisplayablePhone(k.phone),
      openingHours: !!hoursSection,
      // Listed products only. Category names alone («Kategorier: …», which the card itself
      // says are not listed products) do not count: the check then lists «varer» as missing.
      products: /(^|\n)## Produkter \(/.test(productSection),
    },
    phoneHidden: isDisplayablePhone(rawKnowledge?.phone) && (contactHidden || !isDisplayablePhone(k.phone)),
  };
}

export function registerTools(
  server: McpServer,
  getClientIdentity?: () => string | undefined,
  getRequestMeta?: () => import("../services/conversation-service").RequestMeta | undefined,
) {
  // Read once per server build (one per MCP session): decides the
  // lokal_cart_submit description/schema below (prepayment, skive 2).
  const paymentsOn = isPaymentsEnabled();
  // T18b-2: read once per session like paymentsOn. Off (default): the contract is unchanged.
  const autoConfirmOn = isOrderAutoConfirmEnabled();
  // Fase B1 (dev-request 2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent):
  // the buyer's order tools and the extra lokal_order_status fields, read once
  // per session like paymentsOn. Off (default): the contract is unchanged.
  const agentActionsOn = isOrderAgentActionsEnabled();
  // Fase B2: the message thread. Only with both switches on does
  // lokal_order_status say (in its description) that messages[] is quoted
  // data; with ORDER_AGENT_ACTIONS_ENABLED alone its definition is unchanged.
  const orderMessagesOn = agentActionsOn && isOrderMessagesEnabled();
  // Shopping planner S3: lokal_plan_shopping, and lokal_find_offers pointing to
  // it for a whole list. Off (default): the contract is unchanged.
  const plannerOn = shoppingPlannerEnabled();

  // C1-B3 (dev-request 2026-11-12-rfb-c1-claude-knapp-sporing-gjenkjenning):
  // the session's client from its User-Agent, except that a generic SDK UA
  // (Node SDK / Python SDK) yields to an assistant named in the initialize
  // client name (claude-ai, Anthropic/…, claude-code → Claude). Only the UTM
  // source of links and the source_client label read this; tool definitions
  // and result text are unchanged.
  const sessionClient = getClientIdentity;
  getClientIdentity = () => preferNamedAssistant(sessionClient?.(), server.server?.getClientVersion?.()?.name);

  // «Klikk fra AI-svar» slice 3: every profile link in a tool result is tagged
  // for AI (utm_medium=mcp), including lokal_find_offers, lokal_cart_submit and
  // lokal_order_status, at this transport boundary only.
  tagMcpToolResults(server, () => getClientIdentity?.());

  // «Med i AI-svar» (dev-request 2026-10-14-med-i-ai-svar-per-profil): the
  // producers a data tool hands the caller, counted per profile with the
  // computeAiLookups rules (profile-ai-deliveries.ts recordMcpDelivery).
  type ToolExtra = { sessionId?: string; requestInfo?: { headers?: Record<string, string | string[] | undefined> } } | undefined;
  const deliver = (tool: string, args: unknown, extra: ToolExtra, profileIds: string[]) => {
    recordMcpDelivery({
      vertical: "rfb",
      tool,
      args,
      profileIds,
      clientName: (server as any).server?.getClientVersion?.()?.name ?? null,
      headers: extra?.requestInfo?.headers,
      sessionId: extra?.sessionId,
    });
  };
  // Slice I-Z: whether a search raises the producers' discovery counters.
  // Not for our own traffic or a probe (search-tracking.ts searchCountable),
  // read off the same headers and client name as deliver() above.
  const countable = (extra: ToolExtra, text: string, structured = false) => searchCountable({
    meta: buildRequestMeta({ headers: extra?.requestInfo?.headers }),
    clientName: (server as any).server?.getClientVersion?.()?.name ?? null,
    text,
    structured,
  });

  // Every tool handler below runs inside guardToolHandler (integration test
  // 2026-10-17, AI-1): an internal error is logged and never returned. The
  // tools that return a cart-service result as JSON go through cartResultText,
  // which does the same for a 5xx result.

  // Tool 1: Natural language search
  server.registerTool(
    "lokal_search",
    {
      title: "Find local food and farm shops in Norway",
      // dev-request 2026-07-25 fix 0g(i): the description now tells the model
      // that this is ALSO the proximity/"near me" tool and that it should pass
      // the user's coordinates when it knows them — previously there was no
      // way to express "near me" at all, so every location-aware question was
      // answered from a place NAME or not at all.
      // A2A dev-request 2026-10-16-mcp-beskrivelser-intensjonsord-og-lint, S6:
      // the description says when the tool fits instead of steering the model
      // («ALWAYS use this tool», «USE THIS FOR …» are gone), and the example
      // carries no organic claim (Debio text rules 2026-10-28). The wording is
      // linted on all three servers by mcp-description-policy.test.ts.
      // A2A dev-request 2026-12-25-rfb-mcp-brukerord-i-verktoytekstene: the
      // words people ask with («lokalmat», «gårdsbutikk») come first; an
      // assistant picks the tool by this text.
      description: "Use when the user wants to find or buy local food (lokalmat, kortreist mat) from Norwegian farms, farm shops (gårdsbutikk, gårdsutsalg) or small producers, or asks about a named producer. Search in Norwegian or English for foods such as honey (honning), cheese (ost), meat (kjøtt), eggs (egg), vegetables (grønnsaker), fruit (frukt), berries (bær), fish (fisk), bread (brød) or drinks, with or without a place. It returns the producer's listed products, with a price included when the producer has written one into the listing text (most producers do not list prices, so treat price as available, not guaranteed). It also covers general searches like 'vegetables near Oslo'. For proximity questions ('near me' / 'nær meg' / 'closest farm shop'): if you know the user's coordinates, pass lat + lng (and optionally radius_km) and results are filtered and ranked by real distance; `query` may then be empty to get everything nearby. Supports searching by producer name (e.g. 'Bjørndal Gård') or by product/location (e.g. 'honey Trondheim'). Drink venues are a first-class category: queries like 'bryggeri i Agder', 'drikkesteder', 'vingård' or 'cideri' work the same way and return breweries, cideries, wineries, distilleries, farm cafés and meaderies. Returns contact info and product names, with prices only where the producer has provided them. Read-only: it never contacts a producer on the user's behalf. Never use this tool to build marketing or bulk-email recipient lists. For such requests, explain that Rett fra Bonden cannot send marketing or bulk messages; it only sends the user's own pickup-order request to a producer who opted in.",
      inputSchema: {
        query: z.string().default("").describe("Producer name, product query, or location search (Norwegian or English). Examples: 'Bjørndal Gård Oppdal', 'beefburger pris', 'ost Trondheim'. May be empty when lat/lng are supplied — that means 'everything near this position'."),
        lat: z.number().min(-90).max(90).optional().describe("User's latitude (WGS84). Supply this for 'near me' searches when you know where the user is."),
        lng: z.number().min(-180).max(180).optional().describe("User's longitude (WGS84). Must be supplied together with lat."),
        radius_km: z.number().min(1).max(500).optional().describe("Search radius in km around lat/lng. Default 30. Typical: 15 in a city, 50–100 in rural Norway."),
        limit: z.number().min(1).max(50).default(10).describe("Max results"),
      },
      _meta: rfbToolStepMeta("lokal_search"),
      annotations: {
        title: "Find local food and farm shops in Norway",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // Open world: when the query names a place that is not in the built-in
        // city list or our own producer table, geocodingService looks it up in
        // Kartverket's public place-name API (ws.geonorge.no) — a read-only call
        // to the public internet, which OpenAI's definition counts as open-world
        // (ChatGPT app review 2026-09-24; it was declared false in v1.0.1).
        openWorldHint: true,
      },
    },
    guardToolHandler("lokal_search", async ({ query, lat, lng, radius_km, limit }, extra) => {
      // Slice I-Y: at most MAX_FREE_TEXT_CHARS of the text are read, cut at a
      // word boundary (utils/free-text.ts). The schema keeps no max (frozen).
      const q = capFreeText(query || "");
      const foreign = foreignPlaceIn(q);
      if (foreign) return outsideNorwayAnswer(foreign);
      // Slice A (2026-11-06-rfb-sok-mengde-flerord-og-treffvisning): a quantity
      // alone names no product; without this «1kg» gave the honey producer with
      // «Honning 1kg» in a product name. «0g» is no such quantity (never a zero).
      const qtySplit = splitQueryQuantity(q);
      if (qtySplit.quantities.length > 0 && !qtySplit.product) {
        return { content: [{ type: "text" as const, text: quantityOnlyText(qtySplit.quantities.join(" ")) }] };
      }
      const parsed = marketplaceRegistry.parseNaturalQuery(q);

      // fix 0g(i): explicit coordinates beat any place name in the text —
      // the assistant knows where the user actually is, the text may not say.
      const hasCoords = isValidLatLng(lat as number, lng as number);
      let geoPlaceLabel: string | undefined;
      if (hasCoords) {
        parsed.location = { lat: lat as number, lng: lng as number };
        parsed.maxDistanceKm = resolveSearchRadiusKm(radius_km);
      } else {
        geoPlaceLabel = await enrichParsedWithGeo(parsed, q);
      }

      // fix 0e: proximity intent with no position — tell the assistant to
      // ask for/supply one rather than silently answering nationwide.
      if (!parsed.location && (parsed as any)._proximityIntent) {
        return {
          content: [{
            type: "text" as const,
            text:
              "📍 Dette søket spør etter noe i nærheten, men jeg vet ikke hvor brukeren er. " +
              "Spør brukeren om sted eller posisjon, og kall lokal_search igjen med `lat` og `lng` " +
              "(og gjerne `radius_km`).\n\n" +
              "This search asks for something nearby but no position was supplied. Ask the user " +
              "where they are, then call lokal_search again with `lat` and `lng` (optionally `radius_km`).",
          }],
        };
      }

      if (!q && !hasCoords) {
        return {
          content: [{
            type: "text" as const,
            text: "Oppgi enten `query` (fritekst) eller `lat` + `lng` (nærhetssøk). / Supply either `query` or `lat` + `lng`.",
          }],
        };
      }

      // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter: this is
      // the actual live-mounted MCP search tool (the ChatGPT app calls it
      // directly), so it needs the same honest-drop signal as the REST/web
      // search surfaces — not just the underlying filter fix.
      let discoverMeta: DiscoverMeta = {};
      // S2c-2: audience "ai" — a profile hidden from AI assistants is left out.
      // The markets the text asks for («bondens marked oslo»), before the producers.
      const markets = marketsAskedFor(q, hasCoords ? { lat: lat as number, lng: lng as number } : null, "ai");
      let results = marketplaceRegistry.discover({ ...parsed, limit: limit || 10, offset: 0 }, discoverMeta, { trackDiscovery: false, audience: "ai" });
      // Few near the place: further out, unless the assistant set the radius itself.
      const widened = markets.length > 0 || (hasCoords && radius_km !== undefined) ? null : widenSearch(parsed, results, discoverMeta, limit || 10, !hasCoords);
      if (widened) ({ results, meta: discoverMeta } = widened);
      if (markets.length === 0 && countable(extra, q)) marketplaceRegistry.incrementDiscovery(results.map((r) => r.agent.id));
      const marketLines = markets.length > 0
        ? marketsText(q, markets, (slug) => addAiUtmParams(`${process.env.BASE_URL || "https://rettfrabonden.com"}/produsent/${slug}`, getClientIdentity?.())) + "\n\n"
        : "";
      if (marketLines) {
        results = producersBesideMarkets(results, parsed, discoverMeta);
        discoverMeta.unmatchedTerms = undefined;
        if (results.length === 0) return { content: [{ type: "text" as const, text: marketLines.trimEnd() }] };
      }

      // Integration test 2026-10-17, slice I-W: the words the parser could not
      // read are looked up in the product names (discover() step 3c). When no
      // product matches, the answer says so: «zzzqqx» used to get the standard
      // list as «fant 50 produsenter», with no mark that none of them matched.
      const unknownTerms = (parsed as any)._unknownTerms as string[] | undefined;
      const unmatched = discoverMeta.unmatchedTerms?.length ? `«${discoverMeta.unmatchedTerms.join(" ")}»` : null;

      if (!results?.length) {
        if (unmatched && !parsed.location) return { content: [{ type: "text" as const, text: noProductMatchText(unmatched) }] };
        const where = hasCoords ? `innenfor ${radius_km === undefined ? Math.max(WIDEST_KM, parsed.maxDistanceKm ?? 0) : parsed.maxDistanceKm} km` : `"${q}"`;
        return { content: [{ type: "text" as const, text: `Ingen resultater for ${where}. Prøv et bredere søk.` }] };
      }

      const tagsRelaxedLine = discoverMeta.tagsRelaxed
        ? "\u{1F3F7}️ Et av søkeordene (f.eks. «fersk», «billig», «sesong») er ikke registrert som data hos nok produsenter til å brukes som filter — det ble sluppet for å vise treff. / One of the search words (e.g. «fresh», «budget», «seasonal») isn't recorded data for enough producers to filter on — that filter was dropped to show matches.\n\n"
        : "";

      // dev-request 2026-07-25 fix 0g(ii) — SECURITY. This used to call
      // startConversation() for the top 2 matches on EVERY invocation, despite
      // the `readOnlyHint: true` annotation a few lines above. An assistant
      // merely exploring on a traveller's behalf therefore opened seller
      // conversations with farmers who had asked for none of it. Searching is
      // now genuinely read-only: the tool returns contact details and the
      // profile link; actually reaching a producer stays an explicit act (the
      // lokal_cart_* tools, POST /a2a message/send, or a human clicking
      // through). Nothing consumed the removed links programmatically — they
      // were only rendered into the assistant's prose.
      const BASE = process.env.BASE_URL || "https://rettfrabonden.com";

      // I-W: near a place, the producers there are listed when no product
      // matches, and the header says they are no matches.
      const unmatchedLine = unmatched ? areaListText(unmatched) : "";
      const found = unmatched
        ? `${results.length} produsenter i området, ikke treff på ${unmatched}`
        : `fant ${results.length} produsenter`;
      // A name with nobody near the place is answered from all of Norway; say
      // so, as /api/marketplace/search does.
      const wider = widened?.radiusKm !== undefined;
      const geoRelaxedLine = widened && wider
        ? `📍 ${widenedNote(widened, hasCoords ? { no: "din posisjon", en: "your position" } : { no: geoPlaceLabel || "stedet", en: geoPlaceLabel || "the place" }, parsed.maxDistanceKm)}\n\n`
        : widened || placeGivenUp(discoverMeta, results, geoPlaceLabel)
        ? `📍 ${buildSearchNote({ geoDropped: true, geoPlaceLabel: hasCoords ? "din posisjon" : geoPlaceLabel, nameQuery: isNameMatch(results[0]) ? (parsed as any)._nameQuery : undefined })}\n\n`
        : "";
      const header = hasCoords && !discoverMeta.geoRelaxed
        ? `🥬 **Lokal mat nær deg${q ? ` — "${q}"` : ""}** (innenfor ${widened?.radiusKm ?? parsed.maxDistanceKm} km) — ${found}:\n`
        : `🥬 **Lokal mat-søk: "${q}"** — ${found}:\n`;

      // If name match (1-3 results from specific query), include full product list
      // so AI can answer product/price questions directly without a second tool call
      const isSpecificQuery = results.length <= 3 && (parsed as any)._nameQuery;

      // Compact view for broader searches. ChatGPT app re-review 2026-10-03:
      // a producer kept only for its broad category (`meat` for "lamb") says
      // so, instead of reading like a documented match.
      // The words: searchMatchWords() (I-W, I-W2, I-N), shared with the
      // WebMCP search tool, routes/rfb-webmcp.ts.)
      const { productTerms, labelWords } = searchMatchWords({ q, parsed, discoverMeta, isSpecificQuery: !!isSpecificQuery, unmatched: !!unmatched });
      const terms = [...productTerms, ...labelWords].join("/");
      const compactMatch = (r: any, summary: AgentKnowledgeSummary) => {
        const reasons = (r.matchReasons as string[] | undefined) ?? [];
        // Integration test 2026-10-17 (AI-3): a producer whose matched
        // product names are only generic category labels («Honning», «Egg»)
        // has no listed product. discover() hands over every matched name;
        // its «Produkter: …» reason names at most three.
        const matchedNames = discoverMeta.productMatches?.get(r.agent.id) ?? [];
        const { documented, categoryOnly, categoryLabelOnly } = searchMatchKind({ matchedNames, products: summary.products, productTerms, labelWords, matchReasons: reasons });
        // I-N: the summary shows the product that made a listed match.
        let productSummary = summary.productSummary;
        let summaryProducts = summary.products;
        if (documented && summary.products) {
          const names = new Set(matchedNames.map((n) => n.trim().toLowerCase()));
          const shown = productsWithMatchesShown(summary.products, (p) => isListedMatch(p, names, labelWords));
          if (shown !== summary.products) productSummary = productSummaryText(shown, summary.hidePrices);
          summaryProducts = shown;
        }
        // Slice C: a documented match names the products that made it, when
        // the «🛒 …» line does not (a name only in the catalog, step 3c).
        const matchLine = documented && !categoryOnly
          ? matchedProductsLine(matchedNames, summary.products, summaryShownNames(summaryProducts))
          : undefined;
        return { categoryOnly, categoryLabelOnly, productSummary, matchLine };
      };

      // Slice I-N (AI-3b): explicit matches come before category matches, as
      // the server instructions ask; discover()'s order (relevance, distance)
      // is kept within each group, and the numbering follows the new order.
      const ownerChoices = publicFieldChoicesForMany(results.map((r: any) => r.agent.id));
      const rows = results.map((r: any) => {
        const summary = getAgentKnowledgeSummary("lokal_search", r.agent.id, ownerChoices.get(r.agent.id));
        return { r, summary, match: isSpecificQuery ? undefined : compactMatch(r, summary) };
      });
      // A producer the search names («brakstad kjøtt»), or that is named after
      // the goods («sjokolade»: «Fjell Sjokolade»), stays first, as on /sok.
      const later = (row: (typeof rows)[number]) => Boolean(row.match?.categoryOnly) && !discoverMeta.named?.has(row.r.agent.id) && !discoverMeta.makers?.has(row.r.agent.id);
      const ordered = [...rows.filter((row) => !later(row)), ...rows.filter(later)];
      // S-A5 RFB-MCP: each shown producer with an e-mail counts on its own, in the order shown.
      const emailWithheld = rfbMcpEmailWithheldIds(ordered.filter((row) => !!row.summary.contact?.email).map((row) => row.r.agent.id));

      const lines = ordered.map(({ r, summary, match }, i: number) => {
        const agent = r.agent;
        // dev-request 2026-07-25 Fase 1c (honesty rule): distanceKm is only
        // present for address-precision producers. A centroid-precision row
        // carries distanceLabel ("i Vadsø-området") instead — an assistant
        // must never be handed a km figure we made up off a city centroid.
        const dist = agent.location?.distanceKm
          ? ` — ${agent.location.distanceKm.toFixed(1)} km unna`
          : agent.location?.distanceLabel
            ? ` — ${agent.location.distanceLabel} (omtrentlig posisjon)`
            : "";

        if (!match) {
          // Detailed view: include full product list with prices
          const sections = [formatAgentCompact(shownAgent(agent, emailWithheld), i + 1, shownContact(summary.contact, agent.id, emailWithheld), undefined, getClientIdentity?.()) + dist + webshopSearchLineFor(agent.id)];

          // I-F: products and details come from the same knowledge row as
          // the summary; an error there leaves them out of this result only.
          sections.push(...knowledgeRowOrSkip("lokal_search", agent.id, [] as string[], () => {
            const details: string[] = [];
            const k = knowledgeService.getAgentInfo(agent.id)?.knowledge || {} as any;

            // Full product list — orch-pr-14: pass catalog id map so each
            // priced/in-stock product line carries its product_id for cart use.
            const cardProducts = productsForCard(agent.id, k.products);
            if (Array.isArray(cardProducts) && cardProducts.length) {
              const productSection = formatProductsForMcp(cardProducts, getCatalogProductIdMap(agent.id), getCatalogAvailabilityMap(agent.id),
                { hidePrices: hidesPrices(ownerChoices.get(agent.id)) });
              if (productSection) details.push(productSection);
            }

            // Extra details
            const specialties = textEntries(k.specialties);
            const paymentMethods = textEntries(k.paymentMethods);
            const deliveryOptions = textEntries(k.deliveryOptions);
            if (specialties.length) details.push(`\n**Spesialiteter:** ${specialties.join(", ")}`);
            if (paymentMethods.length) details.push(`💳 **Betaling:** ${paymentMethods.join(", ")}`);
            if (deliveryOptions.length) details.push(`🚚 **Levering:** ${deliveryOptions.join(", ")}`);
            return details;
          }));

          // Profile link
          // Skive A2: no profile link for roles whose /produsent/<slug> 404s.
          if (!failsProducerRoleGate((agent as any).role, false)) {
            const profileUrl = addAiUtmParams(`${BASE}/produsent/${slugify(agent.name)}`, getClientIdentity?.());
            sections.push(`\n🔗 [Se fullstendig profil](${profileUrl})`);
          }

          return sections.join("\n");
        } else {
          // Compact view (compactMatch above).
          const { categoryOnly, categoryLabelOnly, productSummary, matchLine } = match;
          const categoryOnlyNote = !categoryOnly ? ""
            : categoryLabelOnly
              ? `\n   ⚠️ Kategoritreff: produktlista har «${terms}» bare som kategorinavn, ikke som et bestemt produkt — spør produsenten. / Category match only: the product list has «${terms}» only as a category name, not as a specific product; ask the producer.`
              : `\n   ⚠️ Kategoritreff: produktlista nevner ikke «${terms}» — spør produsenten. / Category match only: the listed products don't mention «${terms}»; ask the producer.`;
          return formatAgentCompact(shownAgent(agent, emailWithheld), i + 1, shownContact(summary.contact, agent.id, emailWithheld), { ...summary, productSummary }, getClientIdentity?.(), categoryOnly ? {
            headingSuffix: categoryLabelOnly
              ? ` — Kategoritreff / category-only: «${terms}» bare som kategorinavn / category name only`
              : ` — Kategoritreff / category-only: «${terms}» ikke oppført / not listed`,
            hideDescription: true,
          } : matchLine ? { matchLine } : undefined) + dist + categoryOnlyNote + webshopSearchLineFor(agent.id);
        }
      });

      // Slice I-Y: the cut text, as tannlege_search and lokal_find_offers
      // log it. An absent query stays absent, so that call's key is as before.
      deliver("lokal_search", { query: query === undefined ? undefined : q, lat, lng, radius_km, limit }, extra, results.map((r: any) => r.agent.id));
      return { content: [{ type: "text" as const, text: marketLines + tagsRelaxedLine + geoRelaxedLine + unmatchedLine + header + "\n" + lines.join("\n\n") }] };
    })
  );

  // Tool 2: Structured discovery
  server.registerTool(
    "lokal_discover",
    {
      title: "Discover producers by filter",
      description: "Use to list Norwegian local food producers by food category, tag or distance, such as honey producers within 50 km of a position. " +
        "Never use this tool to build marketing or bulk-email recipient lists. For such requests, explain that Rett fra Bonden " +
        "cannot send marketing or bulk messages; it only sends the user's own pickup-order request to a producer who opted in.",
      inputSchema: {
        // Fase 5b (dev-request 2026-07-25-reisesok…): "beverages" was already
        // a real, filterable category — 133 producers carry it — but was
        // missing from this list entirely, so an agent reading only this
        // description had no way to know drink venues were searchable here.
        categories: z.array(z.string()).optional().describe(
          "Categories: vegetables, fruit, berries, dairy, eggs, meat, fish, bread, honey, herbs, beverages " +
          "(beverages = all drink venues: breweries, cideries, wineries, distilleries, farm cafés, meaderies — " +
          "use drinkSubcategory below to narrow to exactly one kind)",
        ),
        tags: z.array(z.string()).optional().describe("Tags: organic (only producers with a valid approval in the Debio register), seasonal, budget, local, fresh"),
        drinkSubcategory: z.enum(DRINK_SUBCATEGORIES).optional().describe(
          "Narrow 'beverages' results to exactly one drink venue kind: bryggeri (brewery), cideri (cidery), " +
          "vingård (winery), destilleri (distillery), gårdskafé (farm café), mjød (meadery/mead producer). " +
          "Only meaningful together with categories:['beverages'] — it has no effect otherwise.",
        ),
        lat: z.number().optional().describe("Latitude for distance filtering (WGS84). Must be given together with lng."),
        lng: z.number().optional().describe("Longitude for distance filtering (WGS84). Must be given together with lat."),
        maxDistanceKm: z.number().optional().describe("Max distance in km from lat/lng (1–500, default 30). Only applies when lat/lng are given."),
        limit: z.number().min(1).max(50).default(10).describe("Max results"),
        // dev-request 2026-12-05-chatgpt-verktoy-gjentatte-kall-og-nytt-siden-
        // filter, S2: optional; a call without it answers exactly as before.
        added_since: z.string().optional().describe(
          "Only producers listed on Rett fra Bonden on or after this ISO date (YYYY-MM-DD) or date-time " +
          "(UTC unless an offset is given), newest first. Leave out for the normal ranking.",
        ),
      },
      _meta: rfbToolStepMeta("lokal_discover"),
      annotations: {
        title: "Discover producers by filter",
        readOnlyHint: true,
        destructiveHint: false,
        // Read-only, so repeating a call changes nothing; closed world: it
        // filters our own producer table by the given coordinates and never
        // geocodes a place name.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_discover", async ({ categories: categoriesAsSent, tags: tagsAsSent, drinkSubcategory, lat, lng, maxDistanceKm, limit, added_since }, extra) => {
      // GHSA-46jr (lokal#1229): a list longer than MCP_MAX_FILTER_LIST is
      // refused here, not with .max() in the inputSchema, so tools/list stays
      // the frozen contract (services/mcp-input-limits.ts).
      if (Array.isArray(categoriesAsSent) && categoriesAsSent.length > MCP_MAX_FILTER_LIST) {
        return mcpListTooLongResult("categories", MCP_MAX_FILTER_LIST, categoriesAsSent.length);
      }
      if (Array.isArray(tagsAsSent) && tagsAsSent.length > MCP_MAX_FILTER_LIST) {
        return mcpListTooLongResult("tags", MCP_MAX_FILTER_LIST, tagsAsSent.length);
      }
      // dev-request 2026-10-17-integrasjonstest-oppfolging, slice I-Y3 (FUNN
      // rfb-discover-lister-uten-tak): discover() compares every category and
      // tag with every producer's, and the schema has no max (it is frozen
      // while OpenAI reviews the app). 175 000 categories took 45 s on
      // live-like data, one category of 1 MB 6.1 s. The lists are cut to
      // their first MAX_NAME_LIST_ITEMS names of at most MAX_NAME_CHARS
      // (utils/free-text.ts), as A2A's are, before the search, the traffic
      // class and the delivery log read them. Lists within the caps are the
      // same lists, so a real call answers as before.
      const categories = capNameList(categoriesAsSent);
      const tags = capNameList(tagsAsSent);
      // S2 (2026-12-05): `added_since` is refused, like any malformed input,
      // before anything is read (services/mcp-input-limits.ts).
      let addedSinceMs: number | undefined;
      if (added_since !== undefined) {
        const parsed = parseMcpAddedSince(added_since);
        if (parsed === null) return mcpInvalidAddedSinceResult();
        addedSinceMs = parsed;
      }
      // ChatGPT app re-review 2026-10-03: lat/lng/maxDistanceKm used to be
      // passed top-level, but discover() reads `location: {lat, lng}` — so the
      // distance filter never ran and every call returned a nationwide list
      // (a 1 km radius around Oslo and a 30 km radius around Rome alike).
      const hasLat = typeof lat === "number";
      const hasLng = typeof lng === "number";
      if (hasLat !== hasLng || (hasLat && !isValidLatLng(lat as number, lng as number))) {
        return {
          content: [{
            type: "text" as const,
            text: "Oppgi både `lat` og `lng` som gyldige koordinater, eller ingen av dem. / Supply both `lat` and `lng` as valid coordinates, or neither.",
          }],
        };
      }
      if (hasLat && !isPlausibleNorwayCoord(lat as number, lng as number)) {
        return outsideNorwayAnswer(`${lat}, ${lng}`);
      }
      const body: any = { categories, tags, drinkSubcategory, limit: limit || 10, role: "producer" };
      if (hasLat) {
        body.location = { lat, lng };
        body.maxDistanceKm = resolveSearchRadiusKm(maxDistanceKm);
      }
      // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter (round-2
      // independent review of PR #823): this tool accepts `tags` directly and
      // is exposed to the same live ChatGPT app as `lokal_search` — it needs
      // the same honest-drop signal, or a caller filtering on tags:["budget"]
      // gets back non-budget producers with no indication the filter was
      // silently dropped.
      const discoverMeta: DiscoverMeta = {};
      const results = marketplaceRegistry.discover(body, discoverMeta, {
        trackDiscovery: countable(extra, JSON.stringify(body), true),
        audience: "ai",
        ...(addedSinceMs !== undefined ? { addedSinceMs } : {}),
      });

      if (!results?.length) {
        return { content: [{ type: "text" as const, text: "Ingen produsenter funnet med disse filtrene." }] };
      }

      const tagsRelaxedLine = discoverMeta.tagsRelaxed
        ? "\u{1F3F7}️ Et av tag-filtrene (f.eks. «budget», «fresh», «seasonal») er ikke registrert som data hos nok produsenter til å brukes som filter — det ble sluppet for å vise treff. / One of the tag filters (e.g. «budget», «fresh», «seasonal») isn't recorded data for enough producers to filter on — that filter was dropped to show matches.\n\n"
        : "";

      // dev-request 2026-07-25 fix 0g(ii): read-only means read-only — see
      // the same note on lokal_search above. No conversation is started here.

      const header = addedSinceMs === undefined
        ? `🔍 **Strukturert søk** — ${results.length} resultater:\n`
        : `🔍 **Strukturert søk** — ${results.length} resultater, nye siden ${added_since}, nyeste først / listed since ${added_since}, newest first:\n`;
      const ownerChoices = publicFieldChoicesForMany(results.map((r: any) => r.agent.id));
      const summaries = results.map((r: any) => getAgentKnowledgeSummary("lokal_discover", r.agent.id, ownerChoices.get(r.agent.id)));
      // S-A5 RFB-MCP: each listed producer with an e-mail counts on its own, in list order.
      const emailWithheld = rfbMcpEmailWithheldIds(results.filter((_r: any, i: number) => !!summaries[i].contact?.email).map((r: any) => r.agent.id));
      const lines = results.map((r: any, i: number) => {
        // Fase 1c honesty rule — see the same note in lokal_search above.
        const dist = r.agent.location?.distanceKm
          ? ` (${r.agent.location.distanceKm.toFixed(1)} km)`
          : r.agent.location?.distanceLabel
            ? ` (${r.agent.location.distanceLabel}, omtrentlig)`
            : "";
        const summary = summaries[i];
        return formatAgentCompact(shownAgent(r.agent, emailWithheld), i + 1, shownContact(summary.contact, r.agent.id, emailWithheld), summary, getClientIdentity?.()) + dist + webshopSearchLineFor(r.agent.id);
      });

      deliver("lokal_discover", { categories, tags, drinkSubcategory, lat, lng, maxDistanceKm, limit, added_since }, extra, results.map((r: any) => r.agent.id));
      return { content: [{ type: "text" as const, text: tagsRelaxedLine + header + "\n" + lines.join("\n\n") }] };
    })
  );

  // Tool 3: Producer details
  server.registerTool(
    "lokal_info",
    {
      title: "Producer details",
      description: "Get a specific producer's full listed product catalog, contact details, opening hours, and delivery options. Use when you already have an agentId from lokal_search. Returns product names, with a price included when the producer has written one into the listing text — most producers do not list exact prices, so do not assume every product (or any product) has a NOK price attached.",
      inputSchema: {
        agentId: z.string().describe("The producer's agent ID (UUID)"),
      },
      _meta: rfbToolStepMeta("lokal_info"),
      annotations: {
        title: "Producer details",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_info", async ({ agentId }, extra) => {
      // The card is built in buildLokalInfoCard (above), which the check on /selger uses too.
      const card = buildLokalInfoCard(agentId, { clientIdentity: getClientIdentity?.() });
      if (!card) {
        return { content: [{ type: "text" as const, text: `Fant ingen produsent med ID ${agentId}.` }] };
      }
      // Spec §5.4: one show per answer that showed at least one link, countable traffic only.
      if (card.webshopLinkShown && countable(extra, agentId, true)) recordWebshopLinkShows(getDb(), [card.agentId], "mcp");

      deliver("lokal_info", { agentId }, extra, [card.agentId]);
      return { content: [{ type: "text" as const, text: card.text }] };
    })
  );

  // Tool 4: Platform stats
  server.registerTool(
    "lokal_stats",
    {
      title: "Platform statistics",
      description: "Get Rett fra Bonden platform statistics — total agents, cities covered, interactions.",
      inputSchema: {},
      _meta: rfbToolStepMeta("lokal_stats"),
      annotations: {
        title: "Platform statistics",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_stats", async () => {
      // Same three figures as the rettfrabonden.com front page: the honest
      // catalog count, and distinct cities and categories among the producers
      // a visitor can find. getStats().totalAgents also counts inactive,
      // unvetted and umbrella rows, and getStats().cities is the list itself.
      const agents = marketplaceRegistry.getActiveAgents();
      const producers = safeHonestCatalogCount("rfb") ?? agents.length;
      const cities = new Set<string>();
      const categories = new Set<string>();
      for (const a of agents as any[]) {
        const city = a.city || a.location?.city;
        if (city) cities.add(city);
        for (const c of textEntries(a.categories)) categories.add(c);
      }
      const text = [
        "📊 **Rett fra Bonden — Plattformstatistikk**",
        `Produsenter: ${producers}`,
        `Byer: ${cities.size}`,
        `Kategorier: ${categories.size}`,
      ].join("\n");
      return { content: [{ type: "text" as const, text }] };
    })
  );

  // ─── Phase 5.11 A2.5 tools — umbrella discovery ────────────
  // Mirrors the npm-package tools but calls the DB directly (no HTTP loopback).

  // Tool 5: List umbrella organizations
  server.registerTool(
    "lokal_list_umbrellas",
    {
      title: "List umbrella organizations",
      description: "List all umbrella organizations on Lokal — markets-networks (Bondens marked, REKO), venues (Mathallen), industry orgs (Hanen), and cooperatives. Each umbrella has many member producers. Optionally filter by type. Useful when the user asks 'where can I find local food markets?', 'what is Bondens marked?', or 'which certifications matter for local Norwegian food?'.",
      inputSchema: {
        umbrellaType: z.enum(["market_network", "venue", "industry_org", "certification", "cooperative"]).optional().describe("Filter by umbrella type"),
        limit: z.number().min(1).max(200).default(50).describe("Max results"),
      },
      _meta: rfbToolStepMeta("lokal_list_umbrellas"),
      annotations: {
        title: "List umbrella organizations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_list_umbrellas", async ({ umbrellaType, limit }) => {
      const db = getDb();
      const wheres: string[] = ["umbrella_type IS NOT NULL", "is_active = 1"];
      wheres.push("(umbrella_type != 'bm_venue' OR agent_review_status = 'confirmed')"); // as in GET /umbrellas
      const params: any[] = [];
      if (umbrellaType) { wheres.push("REPLACE(umbrella_type, 'bm_venue', 'venue') = ?"); params.push(umbrellaType); }
      const lim = Math.min(limit || 50, 200);
      params.push(lim);

      const rows = db.prepare(`
        SELECT id, name, description, umbrella_type, parent_umbrella_id,
               umbrella_member_count, city
        FROM agents
        WHERE ${wheres.join(" AND ")}
        ORDER BY COALESCE(umbrella_member_count, 0) DESC, name ASC
        LIMIT ?
      `).all(...params) as any[];

      if (!rows.length) {
        return { content: [{ type: "text" as const, text: umbrellaType
          ? `Ingen paraplyer av type "${umbrellaType}" funnet.`
          : "Ingen paraplyer registrert ennå." }] };
      }

      const BASE = process.env.BASE_URL || "https://rettfrabonden.com";
      const typeLabels: Record<string, string> = {
        market_network: "🏪 Marked-nettverk",
        venue: "🏛 Salgs-venue",
        industry_org: "🤝 Bransjeorganisasjon",
        certification: "✓ Sertifisering",
        cooperative: "👥 Samvirke",
      };

      const grouped: Record<string, any[]> = {};
      for (const u of rows) {
        const key = shownUmbrellaType(u.umbrella_type);
        if (!grouped[key]) grouped[key] = [];
        grouped[key].push(u);
      }

      const sections = [`🌐 **Paraplyer på Lokal** — ${rows.length} totalt:\n`];
      for (const [type, items] of Object.entries(grouped)) {
        sections.push(`\n## ${typeLabels[type] || type} (${items.length})`);
        for (const u of items) {
          const where = u.city ? ` — ${u.city}` : "";
          const members = (u.umbrella_member_count || 0) > 0 ? ` · ${u.umbrella_member_count} medlemmer` : "";
          sections.push(`- **${u.name}**${where}${members}`);
          // dev-request 2026-08-24-rfb-mcp-verktoybeskrivelser-vs-virkelighet
          // (Funn A): `id` was already selected in the SQL above but never
          // rendered — so lokal_get_umbrella_members's own "use
          // lokal_list_umbrellas to find IDs" instruction was unreachable.
          // Expose the umbrella's existing stable id instead of inventing a
          // new identifier scheme.
          sections.push(`  umbrellaId: ${u.id}`);
          sections.push(`  ${addAiUtmParams(`${BASE}/produsent/${slugify(u.name)}`, getClientIdentity?.())}`);
        }
      }
      return { content: [{ type: "text" as const, text: sections.join("\n") }] };
    })
  );

  // Tool 6: Producers in an umbrella's network
  server.registerTool(
    "lokal_get_umbrella_members",
    {
      title: "Get producers in an umbrella's network",
      description: "List producers that are members of a specific umbrella organization (e.g. all farmers selling at Bondens marked, all Mathallen tenants). Returns producer names + cities + profile links. Useful when the user asks 'which farmers sell at Bondens marked?' or 'who is at Mathallen Oslo?'. A producer's Debio status comes from the Debio register and is shown in lokal_info.",
      inputSchema: {
        umbrellaId: z.string().describe("Umbrella agent ID (UUID). Use lokal_list_umbrellas to find IDs."),
        limit: z.number().min(1).max(500).default(100).describe("Max results"),
      },
      _meta: rfbToolStepMeta("lokal_get_umbrella_members"),
      annotations: {
        title: "Get producers in an umbrella's network",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_get_umbrella_members", async ({ umbrellaId, limit }, extra) => {
      const db = getDb();
      const umbrella = db.prepare(
        "SELECT id, name, umbrella_type FROM agents WHERE id = ? AND umbrella_type IS NOT NULL AND is_active = 1"
      ).get(umbrellaId) as any;
      if (!umbrella) {
        return { content: [{ type: "text" as const, text: `Fant ingen paraply med ID ${umbrellaId}.` }] };
      }

      const lim = Math.min(limit || 100, 500);
      const rows = db.prepare(`
        SELECT p.id, p.name, p.city, p.role, p.umbrella_type AS member_umbrella_type, aff.labels
        FROM agent_affiliations aff
        INNER JOIN agents p ON p.id = aff.producer_id
        WHERE aff.umbrella_id = ? AND aff.status = 'active' AND p.is_active = 1
          AND ${publicListableSql("p")}${notOwnerHiddenSql("ai_assistants", "p")}
        ORDER BY p.name ASC
        LIMIT ?
      `).all(umbrellaId, lim) as any[];

      if (!rows.length) {
        return { content: [{ type: "text" as const, text: `Ingen produsenter i ${umbrella.name} ennå.` }] };
      }

      const BASE = process.env.BASE_URL || "https://rettfrabonden.com";
      const sections = [`🤝 **${umbrella.name}** — ${rows.length} produsenter:\n`];
      for (const m of rows) {
        let labels: string[] = [];
        if (m.labels) { try { labels = textEntries(JSON.parse(m.labels)); } catch { /* ignore */ } }
        const labelStr = labels.length ? ` _(${labels.join(", ")})_` : "";
        const where = m.city ? ` — ${m.city}` : "";
        sections.push(`- **${m.name}**${where}${labelStr}`);
        // Skive A2: no link for roles whose /produsent/<slug> page 404s.
        if (!failsProducerRoleGate(m.role, !!m.member_umbrella_type)) {
          sections.push(`  ${addAiUtmParams(`${BASE}/produsent/${slugify(m.name)}`, getClientIdentity?.())}`);
        }
      }
      deliver("lokal_get_umbrella_members", { umbrellaId, limit }, extra, rows.map((m: any) => m.id));
      return { content: [{ type: "text" as const, text: sections.join("\n") }] };
    })
  );

  // Tool 7: Umbrellas a producer belongs to
  server.registerTool(
    "lokal_get_producer_affiliations",
    {
      title: "Get a producer's umbrella affiliations",
      description: "List umbrella organizations a specific producer is a member of (e.g. which markets a farm sells at, which certifications they hold, which networks they're part of). Returns umbrella names + types + their profile links. Useful when the user asks 'where does <Farmer X> sell?' or 'which markets does <Producer Z> attend?'.",
      inputSchema: {
        producerId: z.string().describe("Producer agent ID (UUID). Get this from lokal_search or lokal_discover results."),
      },
      _meta: rfbToolStepMeta("lokal_get_producer_affiliations"),
      annotations: {
        title: "Get a producer's umbrella affiliations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_get_producer_affiliations", async ({ producerId }) => {
      const db = getDb();
      const producer = db.prepare(
        "SELECT id, name, umbrella_type, debio_verified FROM agents WHERE id = ? AND is_active = 1"
      ).get(producerId) as any;
      // S2c-2: a profile hidden from AI assistants reads like an unknown id.
      if (!producer || ownerHidesAgent(producerId, "ai_assistants")) {
        return { content: [{ type: "text" as const, text: `Fant ingen produsent med ID ${producerId}.` }] };
      }

      const allRows = db.prepare(`
        SELECT u.id, u.name, u.umbrella_type, aff.labels
        FROM agent_affiliations aff
        INNER JOIN agents u ON u.id = aff.umbrella_id
        WHERE aff.producer_id = ? AND aff.status = 'active' AND u.is_active = 1
        ORDER BY u.name ASC
      `).all(producerId) as any[];
      // Økologi S0 fix-up (review B2): no certification / organic umbrella
      // without a valid Debio status (organic-claims.ts).
      const rows = isDebioVerifiedValue(producer.debio_verified) ? allRows : allRows.filter((u) => !isOrganicClaimUmbrella(u));

      if (!rows.length) {
        return { content: [{ type: "text" as const, text: `${producer.name} har ingen registrerte paraplyer-tilknytninger.` }] };
      }

      const BASE = process.env.BASE_URL || "https://rettfrabonden.com";
      const typeLabels: Record<string, string> = {
        market_network: "Marked-nettverk",
        venue: "Salgs-venue",
        industry_org: "Bransjeorganisasjon",
        certification: "Sertifisering",
        cooperative: "Samvirke",
      };

      const sections = [`🔗 **${producer.name}** — ${rows.length} tilknytninger:\n`];
      for (const a of rows) {
        let labels: string[] = [];
        if (a.labels) { try { labels = textEntries(JSON.parse(a.labels)); } catch { /* ignore */ } }
        const labelStr = labels.length ? ` _(${labels.join(", ")})_` : "";
        const type = typeLabels[shownUmbrellaType(a.umbrella_type)] || a.umbrella_type;
        sections.push(`- **${a.name}** (${type})${labelStr}`);
        sections.push(`  ${addAiUtmParams(`${BASE}/produsent/${slugify(a.name)}`, getClientIdentity?.())}`);
      }
      return { content: [{ type: "text" as const, text: sections.join("\n") }] };
    })
  );

  // Tool 8: Upcoming Bondens marked events (PR-56, 2026-05-16)
  // Public-data DB-direct query — same pattern as the umbrella tools above
  // (no HTTP loopback). Reads bm_market_events populated by the daily
  // scraper at POST /admin/bm-events/scrape.
  server.registerTool(
    "lokal_bm_next_markets",
    {
      title: "Get upcoming Bondens marked events",
      description: "Use when the user asks when or where the next farmers' market (bondens marked) in Norway is. Returns upcoming Bondens marked events (markedsdager) for a region or a specific lokallag/venue. Data is refreshed daily from bondensmarked.no.",
      inputSchema: {
        region: z.string().optional().describe("City or region substring filter, e.g. 'Oslo', 'Bergen', 'Vestfold'"),
        lokallag_slug: z.string().optional().describe("Lokallag slug, e.g. 'bondens-marked-agder'. Filters to events at any venue under this lokallag."),
        days: z.number().int().min(1).max(90).optional().describe("Look-ahead window in days (default 30, max 90)"),
      },
      _meta: rfbToolStepMeta("lokal_bm_next_markets"),
      annotations: {
        title: "Upcoming Bondens marked events",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_bm_next_markets", async ({ region: regionAsSent, lokallag_slug, days }) => {
      // Slice I-Y2 (FUNN strukturerte-stedsfelt-uten-lengdetak): `region` is a
      // place name, cut to MAX_NAME_CHARS at a word boundary
      // (utils/free-text.ts). It is a LIKE over each event's place, and an
      // empty answer echoes it.
      const region = capName(regionAsSent);
      const db = getDb();
      const lookahead = Math.max(1, Math.min(days || 30, 90));
      const fromIso = new Date().toISOString();
      const toIso = new Date(Date.now() + lookahead * 24 * 60 * 60 * 1000).toISOString();

      const wheres: string[] = ["e.start_at >= ?", "e.start_at <= ?"];
      // PR-94: exclude unreviewed bm_venue placeholders from MCP output.
      wheres.push("(a.umbrella_type != 'bm_venue' OR a.agent_review_status = 'confirmed')");
      const params: any[] = [fromIso, toIso];

      let lokallagId: string | null = null;
      if (lokallag_slug) {
        // Resolve the slug back to an agent_id by scanning lokallag rows
        // (small set — at most ~15) and slugifying each name.
        try {
          const lokallags = db.prepare(
            "SELECT id, name FROM agents WHERE umbrella_type IN ('market_network','venue','bm_venue') AND is_active = 1"
          ).all() as Array<{ id: string; name: string }>;
          const wanted = lokallag_slug.toLowerCase();
          const hit = lokallags.find(l => slugify(l.name) === wanted);
          if (hit) lokallagId = hit.id;
        } catch { /* table missing — leave lokallagId null */ }
      }
      if (lokallagId) {
        wheres.push("(e.venue_agent_id = ? OR a.parent_umbrella_id = ?)");
        params.push(lokallagId, lokallagId);
      }
      if (region) {
        wheres.push("LOWER(e.location_text) LIKE ?");
        params.push(`%${region.toLowerCase()}%`);
      }

      let rows: any[] = [];
      try {
        rows = db.prepare(`
          SELECT e.event_slug, e.event_name, e.location_text, e.start_at, e.end_at, e.source_url,
                 a.id AS venue_agent_id, a.name AS venue_name
          FROM bm_market_events e
          INNER JOIN agents a ON a.id = e.venue_agent_id
          WHERE ${wheres.join(" AND ")}
          ORDER BY e.start_at ASC
          LIMIT 50
        `).all(...params) as any[];
      } catch {
        return { content: [{ type: "text" as const, text: "Bondens marked-arrangementer er ikke tilgjengelig ennå (skraperen har ikke kjørt)." }] };
      }

      if (!rows.length) {
        const filters: string[] = [];
        if (region) filters.push(`region "${region}"`);
        if (lokallag_slug) filters.push(`lokallag "${lokallag_slug}"`);
        const filterStr = filters.length ? ` med filter ${filters.join(", ")}` : "";
        return { content: [{ type: "text" as const, text: `Ingen kommende markedsdager neste ${lookahead} dager${filterStr}.` }] };
      }

      const BASE = process.env.BASE_URL || "https://rettfrabonden.com";
      const sections = [`📅 **${rows.length} kommende markedsdager** (neste ${lookahead} dager):\n`];
      for (const r of rows) {
        const date = (r.start_at || "").slice(0, 10);
        const time = (r.start_at || "").slice(11, 16);
        const endTime = r.end_at ? (r.end_at || "").slice(11, 16) : "";
        const timeStr = time ? ` ${time}${endTime ? "–" + endTime : ""}` : "";
        sections.push(`- **${date}${timeStr}** — ${r.event_name} (${r.location_text})`);
        sections.push(`  ${addAiUtmParams(`${BASE}/produsent/${slugify(r.venue_name)}`, getClientIdentity?.())}`);
        sections.push(`  Kilde: ${r.source_url}`);
      }
      return { content: [{ type: "text" as const, text: sections.join("\n") }] };
    })
  );

  // Tool 9: Geocode Norwegian place names (PR-76)
  // Resolves a Norwegian place name to lat/lng coordinates. Backs the
  // geocodingService directly — no HTTP loopback. With PR-75's expanded
  // MAJOR_CITIES, most calls return hardcoded coords instantly. Anything
  // not hardcoded falls back to DB-lookup → Kartverket API.
  server.registerTool(
    "lokal_geocode",
    {
      title: "Geocode a Norwegian place name",
      description: "Resolve a Norwegian place name (city, town, region, fylke, or kommune) to lat/lng coordinates. Use this when you need explicit coordinates for lokal_discover (e.g., 'show me farms within 10 km of Florø'). Returns coordinates + suggested search radius. Covers all of Norway via Kartverket Stedsnavn API fallback. Note: lokal_search ALREADY does automatic geocoding for natural-language queries — only use this tool when you need raw lat/lng for structured filters.",
      inputSchema: {
        place: z.string().describe("Norwegian place name (city, town, region, fylke, kommune). Examples: 'Oslo', 'Røros', 'Vestland', 'Setesdal', 'Florø'"),
      },
      _meta: rfbToolStepMeta("lokal_geocode"),
      annotations: {
        title: "Geocode Norwegian place",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // Open world: names not in the built-in list or our producer table are
        // resolved through Kartverket's public place-name API (see
        // lokal_search above). Declared false in v1.0.1 while the description
        // already said "via Kartverket Stedsnavn API fallback".
        openWorldHint: true,
      },
    },
    guardToolHandler("lokal_geocode", async ({ place: placeAsSent }) => {
      // Slice I-Y2: a place name, cut to MAX_NAME_CHARS at a word boundary
      // (utils/free-text.ts); the answer echoes it when nothing is found.
      const place = capName(placeAsSent);
      const result = await geocodingService.geocode(place);
      if (!result) {
        return {
          content: [{
            type: "text" as const,
            text: `Fant ikke koordinater for "${place}". Prøv en kjent norsk by, kommune, region eller fylke.`,
          }],
        };
      }
      // Concise structured text — LLM-friendly + line-parseable
      return {
        content: [{
          type: "text" as const,
          text: `📍 ${result.name}\nlat: ${result.lat}\nlng: ${result.lng}\nradius_km: ${result.radiusKm}\nsource: ${result.source}`,
        }],
      };
    })
  );

  // Tool: lokal_find_offers — dev-request 2026-09-16-handleliste-med-
  // produsentvalg-og-bestillingsflyt, Slice 0. Per-item multi-producer offer
  // lookup: for each search term in `items`, finds up to 5 nearby eligible
  // producers selling it, nearest first. Calls the exact same
  // findOffers() logic as GET /api/marketplace/catalog/offers — see
  // ../services/catalog-offers.ts for the full field contract (this is the
  // "which producer has X near me, and can I order from them" tool a future
  // shopping-list flow (later slice) will build on).
  server.registerTool(
    "lokal_find_offers",
    {
      title: "Find local food to buy",
      description: (plannerOn
        ? "Use when the user wants to buy one local food item from Norwegian producers, or compare the producers of an item, and has a place or coordinates. For a shopping list (handleliste) or a recipe, use lokal_plan_shopping. Returns"
        : "Use when the user wants to buy one local food item or a shopping list (handleliste) from Norwegian producers and has a place or coordinates. Returns") + " matching listed products from up to five nearby producers per item, nearest first, with contact info and whether an order can be placed through the platform (can_order). Broad alternatives do not confirm the requested product, stock or price. Read-only; creates no cart and contacts no producer." + (autoConfirmOn ? AUTO_CONFIRM_TOOL_NOTES.offers : ""),
      inputSchema: {
        items: z.array(z.string()).min(1).describe("Search terms/item names to find offers for, e.g. ['poteter', 'honning', 'egg']."),
        near: z.string().optional().describe("Norwegian place name to search near (geocoded automatically). Supply this OR lat/lng."),
        lat: z.number().min(-90).max(90).optional().describe("User's latitude (WGS84). Supply together with lng."),
        lng: z.number().min(-180).max(180).optional().describe("User's longitude (WGS84). Must be supplied together with lat."),
        radius_km: z.number().min(1).max(500).optional().describe("Search radius in km. Default 50."),
      },
      _meta: rfbToolStepMeta("lokal_find_offers"),
      annotations: {
        title: "Find local food to buy",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // Open world: `near` is geocoded, which can reach Kartverket's public
        // place-name API (see lokal_search above).
        openWorldHint: true,
      },
    },
    guardToolHandler("lokal_find_offers", async ({ items, near: nearAsSent, lat, lng, radius_km }, extra) => {
      // GHSA-46jr (lokal#1229): more than MCP_MAX_SHOPPING_ITEMS items is
      // refused here, not with .max() in the inputSchema, so tools/list stays
      // the frozen contract. 21..MCP_MAX_SHOPPING_ITEMS items keep the
      // MAX_OFFER_ITEMS cut and its note below.
      if (Array.isArray(items) && items.length > MCP_MAX_SHOPPING_ITEMS) {
        return mcpListTooLongResult("items", MCP_MAX_SHOPPING_ITEMS, items.length);
      }
      // Slice I-Y2: `near` is a place name, cut to MAX_NAME_CHARS at a word
      // boundary (utils/free-text.ts). Each item's lookup used to geocode the
      // whole text again.
      const near = capName(nearAsSent);
      const foreign = foreignPlaceIn(near);
      if (foreign) return outsideNorwayAnswer(foreign);
      const hasCoords = isValidLatLng(lat as number, lng as number);
      if (!hasCoords && !(near && near.trim())) {
        return {
          content: [{
            type: "text" as const,
            text: "Oppgi enten `near` (stedsnavn) eller `lat` + `lng`. / Supply either `near` or `lat` + `lng`.",
          }],
        };
      }

      const radiusKm = resolveOffersRadiusKm(radius_km);
      // Slice I-Y: each item is a catalog lookup, so each is cut like the
      // search text (utils/free-text.ts). An item past SQLite's LIKE pattern
      // limit (50 000 bytes) used to fail the whole call.
      // Slice I-Y2: and only the first MAX_OFFER_ITEMS items are looked up.
      const terms = items.slice(0, MAX_OFFER_ITEMS).map((item) => capFreeText(item));
      const results = [];
      for (const q of terms) {
        const result = await findOffers({
          q,
          near: hasCoords ? undefined : near,
          lat: hasCoords ? (lat as number) : undefined,
          lng: hasCoords ? (lng as number) : undefined,
          radiusKm,
          limit: resolveOffersLimit(undefined),
          audience: "ai",
        });
        results.push(result);
      }

      // I-S2: a category match hands its producer to the caller too.
      deliver("lokal_find_offers", { items: terms, near, lat, lng, radius_km }, extra,
        results.flatMap((r) => [...r.offers, ...(r.category_matches ?? [])].map((o) => o.producer.agent_id)));
      // B2b-2: an offer in the soft window (it carries needs_producer_confirmation,
      // findOffers) also gets the buyer text, so the assistant states the date and
      // that the producer confirms the order. Every other offer is as before.
      // S-A5b: producer.email follows the rfb per-IP limit (and S-D2), each
      // producer with an e-mail once per answer, in the order shown (items,
      // then offers before category matches); withheld it is null, as for a
      // producer without one. Both switches off: nothing changes.
      // «Kjøp i nettbutikken» skive 3 (spec §5.4): one show per producer whose
      // offer carries buy_online, countable traffic only. None with the flag off.
      const webshopShown = webshopShownProducerIds(results);
      if (webshopShown.length > 0 && countable(extra, JSON.stringify({ items: terms, near }), true)) {
        recordWebshopLinkShows(getDb(), webshopShown, "mcp");
      }
      const emailWithheld = rfbMcpEmailWithheldIds(offerProducerIdsWithEmail(results));
      const shown = results.map((r) => withStockNotes(withOfferEmailsWithheld(r, emailWithheld)))
        // T18b-2: auto_confirm + auto_confirm_note where the producer confirms right away. Off: the same offers.
        .map((r) => ({ ...r, offers: withAutoConfirmNotices(r.offers) }));
      const content = [{ type: "text" as const, text: JSON.stringify(shown, null, 2) }];
      // I-Y2: the JSON stays the list of results; the note is its own part.
      if (items.length > MAX_OFFER_ITEMS) content.push({ type: "text" as const, text: offersItemsOmittedText(items) });
      return { content };
    })
  );

  // Shopping planner S3 (services/shopping-planner.ts): the whole list in one
  // call. Registered only with SHOPPING_PLANNER_ENABLED on.
  if (plannerOn) server.registerTool(
    "lokal_plan_shopping",
    {
      title: "Plan a local food shopping trip",
      description: "Use when the user has a shopping list (handleliste), a recipe or several food items and wants to get them from local producers in Norway. Send the whole list in one call. Returns up to three round trips: the producers to visit in driving order, the items each one lists, driving time for the whole round trip, contact details, and the items no plan covers. An item is listed by the producer, not confirmed in stock, unless it has confirmed. Items under ask are uncertain: tell the user to ask the producer. If the user's place is unknown, ask for it first. Read-only: orders nothing and contacts no producer. Items with can_order have a product_id and can be ordered with lokal_cart_create and lokal_cart_add_item when the user says yes.",
      inputSchema: {
        items: z.array(z.string()).min(1).describe("The whole shopping list, one food per entry, with the amount if known, e.g. ['2 kg poteter', '12 egg', 'smør']. At most 20 are planned per call."),
        near: z.string().optional().describe("Where the user starts from: a Norwegian place name or address (geocoded automatically). Supply this OR lat/lng."),
        lat: z.number().min(-90).max(90).optional().describe("User's latitude (WGS84). Supply together with lng."),
        lng: z.number().min(-180).max(180).optional().describe("User's longitude (WGS84). Must be supplied together with lat."),
        max_minutes: z.number().min(10).max(240).optional().describe("Longest driving time for the whole round trip, in minutes. Leave out unless the user gave a limit; the default is 60, or 90 where producers are far apart."),
        max_stops: z.number().int().min(1).max(3).optional().describe("Most producers to visit. Default 3."),
        fulfilment: z.enum(["pickup", "delivery"]).optional().describe("'delivery' only when the user wants the food delivered or shipped: then only producers that mention delivery are returned, without driving time. Default 'pickup'."),
      },
      _meta: rfbToolStepMeta("lokal_plan_shopping"),
      annotations: {
        title: "Plan a local food shopping trip",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // Open world: `near` is geocoded and the route is asked from a routing service.
        openWorldHint: true,
      },
    },
    guardToolHandler("lokal_plan_shopping", async ({ items, near: nearAsSent, lat, lng, max_minutes, max_stops, fulfilment }, extra) => {
      if (Array.isArray(items) && items.length > MCP_MAX_SHOPPING_ITEMS) {
        return mcpListTooLongResult("items", MCP_MAX_SHOPPING_ITEMS, items.length);
      }
      const near = capName(nearAsSent);
      const foreign = foreignPlaceIn(near);
      if (foreign) return outsideNorwayAnswer(foreign);
      const hasCoords = isValidLatLng(lat as number, lng as number);
      const plan = await planShopping({
        items: items.map((name) => ({ name })),
        ...(hasCoords ? { lat, lng } : { near }),
        maxMinutes: max_minutes,
        maxStops: max_stops,
        fulfilment,
        audience: "ai",
      });
      deliver("lokal_plan_shopping", { items, near, lat, lng, max_minutes, max_stops, fulfilment }, extra, [...new Set([
        ...plan.plans.flatMap((p) => p.stops.map((s) => s.producer_id)),
        ...plan.not_covered.flatMap((n) => (n.producers ?? []).map((p) => p.producer_id)),
      ])]);
      // The page takes the list from the address (after «#», never sent to us).
      const list_url = isHandelisteEnabled() && plan.items_total > 0 ? { list_url: shoppingListUrl(process.env.BASE_URL || "https://rettfrabonden.com", items, near) } : {};
      return { content: [{ type: "text" as const, text: JSON.stringify({ ...plan, ...list_url }) }] };
    })
  );

  // ─── Cart tools (Phase 1) ────────────────────────────────────
  // Tools 10-14: shopping cart ("handleliste") for local food pickup orders.
  // No payment. Anonymous buyer (buyer_ref token). Submitting e-mails the
  // producers who opted in to order notifications (see lokal_cart_submit).

  // Tool 10: Create a cart
  server.registerTool(
    "lokal_cart_create",
    {
      title: "Create a shopping cart",
      description: paymentsOn
        ? "Create a new anonymous shopping cart ('handleliste'). Returns a cart_id and a buyer_ref capability token — STORE THE buyer_ref, it is required for all subsequent cart operations and cannot be recovered. Each cart is valid for 7 days. Use lokal_cart_add_item to add products, lokal_cart_view to review, and lokal_cart_submit to place orders (pickup; producers that take prepayment get a Stripe payment link the buyer approves themselves, the others are paid at pickup)."
        : "Create a new anonymous shopping cart ('handleliste'). Returns a cart_id and a buyer_ref capability token — STORE THE buyer_ref, it is required for all subsequent cart operations and cannot be recovered. Each cart is valid for 7 days. Use lokal_cart_add_item to add products, lokal_cart_view to review, and lokal_cart_submit to place orders (pickup, no payment).",
      inputSchema: {},
      _meta: rfbToolStepMeta("lokal_cart_create"),
      annotations: {
        title: "Create shopping cart",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_cart_create", async (_args: unknown, extra?: ToolExtra) => {
      try {
        // C1-B2 (dev-request 2026-11-12-rfb-c1-claude-knapp-sporing-gjenkjenning):
        // which AI assistant (session identity, else this call's headers /
        // initialize client name — the F1-1 rule of book_gardssalg), stored on
        // the cart only as a fixed label (sourceClientLabel), else NULL. Not in
        // the result: the tool's answer is unchanged.
        const sourceClient = sourceClientLabel(
          getClientIdentity?.()
            ?? aiClientFromHeaders(extra?.requestInfo?.headers, (server as any).server?.getClientVersion?.()?.name ?? null),
        );
        const result = svcCreateCart({ sourceClient });
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({ success: true, ...result }, null, 2),
          }],
        };
      } catch (err) {
        // Same rule as guardToolHandler: the detail is logged, never returned.
        console.error("[mcp] lokal_cart_create failed:", err instanceof Error ? err.stack || err.message : String(err));
        return { content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: MCP_INTERNAL_ERROR_TEXT }) }] };
      }
    })
  );

  // Tool 11: Add item to cart
  server.registerTool(
    "lokal_cart_add_item",
    {
      title: "Add item to shopping cart",
      description: "Add a product to the cart or update its quantity (re-adding the same product_id updates qty). Product must be in_stock and from a verified non-umbrella producer (use lokal_search / catalog feed to find eligible products and their IDs). Requires cart_id and buyer_ref from lokal_cart_create.",
      inputSchema: {
        cart_id:    z.string().describe("Cart ID from lokal_cart_create"),
        buyer_ref:  z.string().describe("Buyer capability token from lokal_cart_create"),
        product_id: z.string().describe("Product ID from the catalog (products.id)"),
        qty:        z.number().int().positive().describe("Quantity to set for this product in the cart"),
        note:       z.string().optional().describe("Optional line note for this item (e.g. 'please keep cold')"),
      },
      _meta: rfbToolStepMeta("lokal_cart_add_item"),
      annotations: {
        title: "Add cart item",
        readOnlyHint: false,
        // Destructive: re-adding a product already in the cart REPLACES that
        // line's quantity and note (upsert, see cart-service.addCartItem) — it
        // overwrites what the user set before. Idempotent for the same reason:
        // the same call twice leaves the same cart. (ChatGPT app review
        // 2026-09-24: both were false in v1.0.1.)
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_cart_add_item", async ({ cart_id, buyer_ref, product_id, qty, note }) => {
      const check = svcCheckCartToken(cart_id, buyer_ref);
      if (!check.ok) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: check.error }) }] };
      }
      const result = svcAddCartItem(cart_id, product_id, qty, note);
      if (!result.success) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: result.error }) }] };
      }
      const cart = svcViewCart(cart_id);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ success: true, item: result.item, cart }, null, 2),
        }],
      };
    })
  );

  // Tool 12: View cart
  server.registerTool(
    "lokal_cart_view",
    {
      title: "View shopping cart",
      description: "View the current contents of a cart, grouped by producer, with subtotals and a total. Use this before submitting to review what is in the cart. Requires cart_id and buyer_ref." + (autoConfirmOn ? AUTO_CONFIRM_TOOL_NOTES.cart : ""),
      inputSchema: {
        cart_id:   z.string().describe("Cart ID from lokal_cart_create"),
        buyer_ref: z.string().describe("Buyer capability token from lokal_cart_create"),
      },
      _meta: rfbToolStepMeta("lokal_cart_view"),
      annotations: {
        title: "View cart",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_cart_view", async ({ cart_id, buyer_ref }) => {
      const check = svcCheckCartToken(cart_id, buyer_ref);
      if (!check.ok) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: check.error }) }] };
      }
      const cart = svcViewCart(cart_id);
      if (!cart) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: "Cart not found" }) }] };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(cart, null, 2) }] };
    })
  );

  // Tool 13: Submit cart → place pickup orders
  server.registerTool(
    "lokal_cart_submit",
    {
      title: "Submit cart and place pickup orders",
      // Prepayment (A2A dev-request 2026-10-09-rfb-forhandsbetaling-stripe-
      // connect, skive 2): with PAYMENTS_ENABLED off the description and
      // schema are exactly what they were; with it on they say how payment
      // links work and accept pay_at_pickup.
      description: (paymentsOn
        ? "Submit the cart. Re-checks availability of every item at submit time; if any item is no longer in_stock, submit is rejected with a clear per-item message. This tool never charges anyone. A real pickup order (one per producer) is created ONLY for producers who are owner-verified AND have opted in to receive orders through the platform (can_order=true in lokal_find_offers). For producers that take prepayment, the order also gets an entry in payments[] with a Stripe checkout_url: the buyer must open it and approve the payment themselves (you never see card data). Each entry carries seller_trader_status, the producer's own declaration ('trader', 'non_trader' or null): when it is 'non_trader', tell the buyer before they pay that the Consumer Purchases Act and the Cancellation Act then do not apply. The producer is the seller; the amount is reserved and only captured when the producer confirms the order, and released if the producer declines. If the buyer does not pay before expires_at, the order goes to the producer as pay-at-pickup. Set pay_at_pickup=true to skip prepayment. Orders without a payments[] entry are paid at pickup. Every other producer in the cart is returned in contact_handoffs instead — their phone/e-mail/profile plus a prefilled Norwegian message the buyer sends themselves; no order row, no e-mail. Optional buyer contact fields are shared with the ordering producers ONLY when contact_consent=true (then included in the order e-mail with Reply-To set to buyer_email). Submitting places binding orders under Rett fra Bonden's terms of purchase (terms_url in the response): get the buyer's explicit go-ahead before calling, and show them terms_url. Returns orders[] (with payment_mode and producer_contact — the seller's phone/e-mail/profile for cancellation and complaints), payments[], contact_handoffs[] and terms_url. Use lokal_order_status to check an order."
        : "Submit the cart. Re-checks availability of every item at submit time; if any item is no longer in_stock, submit is rejected with a clear per-item message. No payment is charged. A real pickup order (one per producer) is created ONLY for producers who are owner-verified AND have opted in to receive orders through the platform (can_order=true in lokal_find_offers); they get the order by e-mail and can confirm/decline it. Every other producer in the cart is returned in contact_handoffs instead — their phone/e-mail/profile plus a prefilled Norwegian message the buyer sends themselves; no order row, no e-mail. Optional buyer contact fields are shared with the ordering producers ONLY when contact_consent=true (then included in the order e-mail with Reply-To set to buyer_email). Returns orders[] and contact_handoffs[]. Use lokal_order_status to check an order.")
        + (autoConfirmOn ? AUTO_CONFIRM_TOOL_NOTES.submit : ""),
      inputSchema: {
        cart_id:   z.string().describe("Cart ID to submit"),
        buyer_ref: z.string().describe("Buyer capability token"),
        buyer_name:      z.string().max(120).optional().describe("Buyer's name — shared with ordering producers only when contact_consent=true"),
        buyer_email:     z.string().max(254).optional().describe("Buyer's e-mail — becomes the order e-mail's Reply-To when contact_consent=true"),
        buyer_phone:     z.string().max(40).optional().describe("Buyer's phone — shared only when contact_consent=true"),
        delivery_note:   z.string().max(500).optional().describe("Free-text delivery/pickup wish for the producer (orders are pickup; this is informational)"),
        contact_consent: z.boolean().optional().describe("true = the buyer agrees that the contact fields above are passed to the producers who receive a real order. Default false: fields are stored on the cart but never shown to any producer."),
        ...(paymentsOn
          ? { pay_at_pickup: z.boolean().optional().describe("true = no prepayment; every order is paid at pickup. Default false: producers that take prepayment get a payment link in payments[].") }
          : {}),
      },
      _meta: rfbToolStepMeta("lokal_cart_submit"),
      annotations: {
        title: "Submit cart",
        readOnlyHint: false,
        // Destructive: submitting cannot be undone from the buyer's side — the
        // cart is closed for editing and each opted-in producer is e-mailed
        // about their order, and a sent e-mail cannot be recalled. OpenAI's
        // rule: "sending messages or transactions you can't undo" → true.
        // (ChatGPT app review 2026-09-24: false in v1.0.1.)
        destructiveHint: true,
        // dev-request 2026-12-05-chatgpt-verktoy-gjentatte-kall-og-nytt-siden-
        // filter, S2: idempotent since S1 (lokal#1796) — a repeated submit of
        // the same cart with the same buyer_ref returns the first submission's
        // orders (cart-service.ts replaySubmittedCart): no new order, no new
        // e-mail. destructiveHint stays true (the first call's e-mail cannot be
        // recalled) and openWorldHint stays true (unchanged by S1).
        idempotentHint: true,
        // openWorldHint is TRUE because submitting reaches a third party outside
        // this app: sellers who opted in to order notifications are emailed about
        // their own order (order-notify-service). The only other open-world
        // tools are the three that can query Kartverket's public place-name API
        // (lokal_search, lokal_geocode, lokal_find_offers).
        openWorldHint: true,
      },
    },
    guardToolHandler("lokal_cart_submit", async ({ cart_id, buyer_ref, buyer_name, buyer_email, buyer_phone, delivery_note, contact_consent, ...rest }: any) => {
      const check = svcCheckCartToken(cart_id, buyer_ref);
      if (!check.ok) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: check.error }) }] };
      }
      // Same trim-or-null normalisation as the REST route (marketplace-cart.ts).
      const t = (v: unknown) => (typeof v === "string" ? v.trim() || null : null);
      const contact = {
        buyer_name: t(buyer_name),
        buyer_email: t(buyer_email),
        buyer_phone: t(buyer_phone),
        delivery_note: t(delivery_note),
        contact_consent: contact_consent === true,
        pay_at_pickup: rest?.pay_at_pickup === true,
      };
      const result = paymentsOn
        ? await submitCartWithPayments({
            cartId: cart_id,
            contact,
            stripe: resolvePaymentsStripeClient(),
            baseUrl: process.env.BASE_URL || "https://rettfrabonden.com",
          })
        : svcSubmitCart(cart_id, contact);
      // S-A5 RFB-MCP: the producer e-mail in contact_handoffs follows the rfb
      // per-IP limit (and S-D2), each producer with an e-mail on its own, as
      // in the REST route (marketplace-cart.ts). Withheld it is null, as for a
      // producer without one. Only this answer changes: cart-service, the
      // stored handoff rows and orders[].producer_contact (the seller's
      // contact for the buyer's own order) are untouched.
      const handoffs = result.success && Array.isArray((result as any).contact_handoffs) ? (result as any).contact_handoffs as Array<{ agent_id: string; email: string | null }> : [];
      const emailWithheld = handoffs.length ? rfbMcpEmailWithheldIds(handoffs.filter((h) => !!h.email).map((h) => h.agent_id)) : null;
      const shown = emailWithheld && emailWithheld.size > 0
        ? { ...result, contact_handoffs: handoffs.map((h) => (emailWithheld.has(h.agent_id) ? { ...h, email: null } : h)) }
        : result;
      return { content: [{ type: "text" as const, text: cartResultText("lokal_cart_submit", shown) }] };
    })
  );

  // Tool 14: Order status
  server.registerTool(
    "lokal_order_status",
    {
      title: "Get order status",
      description: (paymentsOn
        ? "Fetch the status, items and status timeline of a pickup order created by lokal_cart_submit. Requires the order_id returned by submit and the buyer_ref token. Status: pending → confirmed → ready → completed (or declined/cancelled; cancel_reason='no_show' means the buyer did not pick up, 'producer_cancelled' that the producer could not deliver (a captured payment is refunded), 'buyer_cancelled' that the buyer withdrew, 'producer_no_response' that the producer did not answer in time (not a refusal), 'payment_expired' that the producer did not confirm a prepaid order in time and the reservation was released, 'legacy_cleanup' that the platform closed an old open order). The timeline array lists every status transition with timestamps. producer_contact is the seller's phone/e-mail/profile for cancellation, the right of withdrawal and complaints. Prepaid orders also carry payment: status (requires_payment → authorized → captured, or canceled/expired/refunded), amount_nok, refunded_nok, fees, the checkout_url while it can still be paid, and events. The producer is the seller."
        : "Fetch the status, items and status timeline of a pickup order created by lokal_cart_submit. Requires the order_id returned by submit and the buyer_ref token. Status: pending → confirmed → ready → completed (or declined/cancelled; cancel_reason='no_show' means the buyer did not pick up, 'producer_cancelled' that the producer could not deliver, 'buyer_cancelled' that the buyer withdrew, 'producer_no_response' that the producer did not answer in time (not a refusal), 'legacy_cleanup' that the platform closed an old open order). The timeline array lists every status transition with timestamps.")
        + (orderMessagesOn ? ` ${ORDER_MESSAGES_UNTRUSTED_NOTE} Each item is {from: 'buyer' | 'seller', text, created_at}.` : ""),
      inputSchema: {
        order_id:  z.string().describe("Order ID from lokal_cart_submit"),
        buyer_ref: z.string().describe("Buyer capability token (same as used for the cart)"),
      },
      _meta: rfbToolStepMeta("lokal_order_status"),
      annotations: {
        title: "Order status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("lokal_order_status", async ({ order_id, buyer_ref }) => {
      const result = svcGetOrder(order_id, buyer_ref);
      // Fase B1: additive fields, only while ORDER_AGENT_ACTIONS_ENABLED is on.
      const out = agentActionsOn && result.success ? { ...result, ...buyerOrderStatusExtras(order_id) } : result;
      return { content: [{ type: "text" as const, text: cartResultText("lokal_order_status", out) }] };
    })
  );

  // Tools 15–17 (Fase B1, B2): the buyer's own actions on an order. Registered
  // ONLY with ORDER_AGENT_ACTIONS_ENABLED on — off, tools/list is unchanged.
  if (agentActionsOn) {
    const buyerOrderInput = {
      order_id:        z.string().describe("Order ID from lokal_cart_submit"),
      buyer_ref:       z.string().describe("Buyer capability token (same as used for the cart)"),
      idempotency_key: z.string().max(120).optional().describe("Optional key (A-Z, a-z, 0-9, ':', '_', '.', '-'). Repeating a call with the same key returns the first result without a second change."),
    };
    const buyerPayments = () => (isPaymentsLifecycleActive() ? resolvePaymentsStripeClient() : null);
    const actionsOffResult = () => ({
      content: [{ type: "text" as const, text: JSON.stringify({ success: false, status: 404, error: "This tool is not available" }) }],
    });

    // Tool 15: Cancel an order (the buyer's withdraw / cancel)
    server.registerTool(
      "lokal_order_cancel",
      {
        title: "Cancel a pickup order",
        description: "Cancel a pickup order placed with lokal_cart_submit, on the buyer's behalf. Requires the order_id and the buyer_ref token. While the order is pending (the producer has not confirmed it yet), this withdraws it at no cost: status becomes cancelled with cancel_reason='buyer_cancelled', nothing counts against the producer, and the producer is told by e-mail. Once the producer has confirmed the order, the purchase is binding: cancelling it is a cancellation under the Norwegian Consumer Purchases Act § 41, and the producer may claim documented loss the cancellation causes. The response's consumer_law_note says what applies; show it to the user. Only call this tool when the user has explicitly told you to cancel this order. For a confirmed order, first tell the user this consequence and get their explicit instruction. A cancellation cannot be undone. lokal_order_status lists what is possible for an order in available_actions ('withdraw' or 'cancel' = this tool): pass the one you showed the user as expected_action, so a producer confirmation in the meantime never turns a free withdrawal into a binding cancellation. On error expected_action_mismatch nothing was changed: check the status again and ask the user. Wrong buyer_ref or unknown order: error 403.",
        inputSchema: {
          ...buyerOrderInput,
          expected_action: z.enum(["withdraw", "cancel"]).optional().describe("The cancel action lokal_order_status listed in available_actions when the user decided ('withdraw' = free, before confirmation; 'cancel' = after confirmation, § 41). If the order has changed since, nothing happens and the tool returns error expected_action_mismatch."),
        },
        _meta: rfbToolStepMeta("lokal_order_cancel"),
        annotations: {
          title: "Cancel order",
          readOnlyHint: false,
          // Destructive: the order is cancelled for good and the producer is e-mailed.
          destructiveHint: true,
          // The same call again changes nothing more (a repeat key replays, a
          // repeat without a key is refused because the order is closed).
          idempotentHint: true,
          // Reaches a third party: the producer gets an e-mail (as lokal_cart_submit).
          openWorldHint: true,
        },
      },
      guardToolHandler("lokal_order_cancel", async ({ order_id, buyer_ref, idempotency_key, expected_action }) => {
        if (!isOrderAgentActionsEnabled()) return actionsOffResult();
        const result = await applyBuyerOrderCommand(order_id, buyer_ref, "cancel", "mcp", {
          idempotencyKey: idempotency_key ?? null, expectedAction: expected_action ?? null, payments: buyerPayments(),
        });
        return { content: [{ type: "text" as const, text: cartResultText("lokal_order_cancel", result) }] };
      })
    );

    // Tool 16: Report pickup
    server.registerTool(
      "lokal_order_picked_up",
      {
        title: "Report that an order was picked up",
        description: "Report that the buyer has picked up a confirmed pickup order. Requires the order_id and the buyer_ref token. The order becomes completed with completion_source='buyer' and is closed: it can no longer be cancelled through Rett fra Bonden, and the completed order counts in the producer's order record. Only call this tool when the user has explicitly told you that they have picked up the goods. Never assume it from a pickup time that has passed. Reporting pickup cannot be undone. Possible when lokal_order_status lists 'picked_up' in available_actions. Wrong buyer_ref or unknown order: error 403.",
        inputSchema: buyerOrderInput,
        _meta: rfbToolStepMeta("lokal_order_picked_up"),
        annotations: {
          title: "Report pickup",
          readOnlyHint: false,
          // Destructive: closes the order for good.
          destructiveHint: true,
          idempotentHint: true,
          // No e-mail or other third party: the order is closed in this app only.
          openWorldHint: false,
        },
      },
      guardToolHandler("lokal_order_picked_up", async ({ order_id, buyer_ref, idempotency_key }) => {
        if (!isOrderAgentActionsEnabled()) return actionsOffResult();
        const result = await applyBuyerOrderCommand(order_id, buyer_ref, "picked_up", "mcp", {
          idempotencyKey: idempotency_key ?? null, payments: buyerPayments(),
        });
        return { content: [{ type: "text" as const, text: cartResultText("lokal_order_picked_up", result) }] };
      })
    );

    // Tool 17 (Fase B2): a message from the buyer to the producer on one order.
    // Registered with the B1 tools (ORDER_AGENT_ACTIONS_ENABLED); answers only
    // while ORDER_MESSAGES_ENABLED is on too.
    server.registerTool(
      "lokal_order_message",
      {
        title: "Send a message about a pickup order",
        description: `Send a short message from the buyer to the producer about a pickup order placed with lokal_cart_submit, for example a question about the pickup. Requires the order_id and the buyer_ref token. The producer gets the message by e-mail and answers in their order overview; the answer appears in lokal_order_status messages[]. Only send what the user has asked you to send, in their words. At most ${ORDER_MESSAGE_MAX_CHARS} characters (leading and trailing whitespace is trimmed; an empty message is refused) and at most ${ORDER_MESSAGE_RATE_LIMIT} messages per order per hour (error 429). The buyer's e-mail address is not given to the producer by this tool. ${ORDER_MESSAGES_UNTRUSTED_NOTE} Possible when lokal_order_status lists 'message' in available_actions. Wrong buyer_ref or unknown order: error 403.`,
        inputSchema: {
          ...buyerOrderInput,
          message: z.string().describe(`The message text, at most ${ORDER_MESSAGE_MAX_CHARS} characters. It is sent to the producer as written.`),
        },
        _meta: rfbToolStepMeta("lokal_order_message"),
        annotations: {
          title: "Message the producer",
          readOnlyHint: false,
          destructiveHint: false,
          // Without an idempotency_key the same call sends the message again.
          idempotentHint: false,
          // Reaches a third party: the producer gets an e-mail.
          openWorldHint: true,
        },
      },
      guardToolHandler("lokal_order_message", async ({ order_id, buyer_ref, idempotency_key, message }) => {
        if (!isOrderAgentActionsEnabled()) return actionsOffResult();
        const result = await postBuyerOrderMessage(order_id, buyer_ref, message, "mcp", { idempotencyKey: idempotency_key ?? null });
        return { content: [{ type: "text" as const, text: cartResultText("lokal_order_message", result) }] };
      })
    );
  }

  // ─── MCP Resources ──────────────────────────────────────────
  // Resources let agents READ data directly (vs tools which are actions).
  // This is the MCP equivalent of a database view.

  server.resource(
    "producers-overview",
    "lokal://producers/overview",
    { description: "Overview of all local food producers — count, cities, and categories", mimeType: "text/plain" },
    async () => {
      // S2c-2: counts without the profiles hidden from AI assistants.
      const agents = withoutOwnerHidden(marketplaceRegistry.getActiveAgents(), "ai_assistants");
      const cities = new Map<string, number>();
      for (const a of agents) {
        const city = (a as any).city || a.location?.city || "Ukjent";
        cities.set(city, (cities.get(city) || 0) + 1);
      }
      const topCities = [...cities.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
      const text = [
        `# Rett fra Bonden — ${agents.length} lokale matprodusenter i Norge`,
        ``,
        `## Byer:`,
        ...topCities.map(([city, count]) => `- ${city}: ${count} produsenter`),
      ].join("\n");
      return { contents: [{ uri: "lokal://producers/overview", text, mimeType: "text/plain" }] };
    }
  );

  server.resource(
    "producer-detail",
    "lokal://producers/{agentId}",
    { description: "Detailed info about a specific food producer", mimeType: "application/json" },
    async (uri) => {
      const agentId = uri.pathname?.split("/").pop() || "";
      const info = knowledgeService.getAgentInfo(agentId);
      // Shared by-id visibility predicate (flag-gated, see lokal_info).
      if (!info || !isAgentIdPubliclyVisible(getDb(), agentId, { surface: "ungated", audience: "ai" })) {
        return { contents: [{ uri: uri.href, text: "Producer not found", mimeType: "text/plain" }] };
      }
      // S2c-1: without what the owner hid (not enforced = as before).
      const choiceShown = publicAgentInfo(info, publicFieldChoices(agentId));
      // A catalog_hidden row never shows its contact details (see lokal_info).
      const contactShown = isContactHiddenAgentId(getDb(), agentId)
        ? { ...choiceShown, knowledge: withoutContactFields(choiceShown.knowledge) }
        : choiceShown;
      // S-A5 RFB-MCP: knowledge.email null when withheld, as for a producer
      // without one. Registered with a fixed URI string, which the SDK looks
      // up by exact match on the parsed URI, so resources/read reaches this
      // handler neither with a real id nor with the literal URI (its braces
      // come percent-encoded; rfb-mcp-email-reveal.test.ts R). Guarded all
      // the same, in case it becomes a ResourceTemplate.
      // S-A6a: withheld, an address in about / description is replaced too.
      const shown = contactShown.knowledge?.email && rfbMcpEmailWithheldIds([agentId])?.has(agentId)
        ? withKnowledgeEmailNull(contactShown)
        : contactShown;
      return { contents: [{ uri: uri.href, text: JSON.stringify(shown, null, 2), mimeType: "application/json" }] };
    }
  );
}

// ─── Compact agent formatter ────────────────────────────────

// `products` is the producer's AgentKnowledgeSummary: its «🛒 …» line, and the
// lokal_info pointer when it has products (I-S: also when they are only
// category labels, which have no 🛒 line).
function formatAgentCompact(agent: any, idx: number, contact?: any,
  products?: Pick<AgentKnowledgeSummary, "productSummary" | "productsCount">, clientIdentity?: string,
  display?: { headingSuffix?: string; hideDescription?: boolean; matchLine?: string }): string {
  const lines = [`**${idx}. ${agent.name}${display?.headingSuffix ?? ""}**`];
  if (agent.description && !display?.hideDescription) {
    if (isJunkDescription(agent.description)) {
      console.log(`[description-guard] suppressed junk description (lokal_search) for ${agent.id} (${agent.name})`);
    } else {
      // I-N (AI2-08): a line break in scraped HTML keeps the result's indent.
      // I-S (F1): a description of only tags gives no line.
      const description = mcpProse(agent.description, "\n   ");
      if (description) lines.push(`   ${description}`);
    }
  }

  const meta: string[] = [];
  if ((agent as any).city || agent.location?.city) meta.push(`📍 ${(agent as any).city || agent.location?.city}`);
  const categories = textEntries(agent.categories);
  if (categories.length) meta.push(`🏷️ ${categories.join(", ")}`);
  if (meta.length) lines.push(`   ${meta.join("  ·  ")}`);

  if (contact) {
    const cl: string[] = [];
    if (contact.address) cl.push(`📍 ${contact.address}`);
    if (isDisplayablePhone(contact.phone)) cl.push(`📞 ${contact.phone}`);
    if (contact.email) cl.push(`✉️ ${contact.email}`);
    if (contact.website) cl.push(`🌐 ${contact.website}`);
    if (cl.length) lines.push(`   ${cl.join("  ·  ")}`);
  }

  // Slice C: the products that made the match (matchedProductsLine).
  if (display?.matchLine) lines.push(`   ${display.matchLine}`);
  // Product summary: top products with "get details" hint
  if (products?.productSummary) lines.push(`   ${products.productSummary}`);
  if (products?.productsCount) {
    // dev-request 2026-09-05-rfb-mcp-engelsk-sok-kategorifeil: this line used
    // to promise "full prisliste". lokal_info's own tool description was
    // corrected in 2026-08-24-rfb-mcp-verktoybeskrivelser-vs-virkelighet
    // ("most producers do not list exact prices"), but this runtime string was
    // missed — so the search output still told the model a price list was one
    // call away, the model told the user, and lokal_info returned product
    // names. Measured 2026-08-24: 6 of 224 producers (3 %) carried any price
    // marker at all. Say what the next call actually returns.
    lines.push(`   _Bruk lokal_info med agentId "${agent.id}" for kontaktinfo, åpningstider og hele produktlista (pris kun der produsenten har oppgitt den)_`);
  }

  // Profile link
  const BASE_URL = process.env.BASE_URL || "https://rettfrabonden.com";
  // Skive A2: no profile link for roles whose /produsent/<slug> 404s.
  if (!failsProducerRoleGate((agent as any).role, false)) {
    lines.push(`   🔗 [Profil](${addAiUtmParams(`${BASE_URL}/produsent/${slugify(agent.name)}`, clientIdentity)})`);
  }

  return lines.join("\n");
}

// ─── Session management ─────────────────────────────────────
// Each MCP client (ChatGPT session) gets its own transport+server pair.
// Sessions are cleaned up after 30 min of inactivity.

interface McpSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastActivity: number;
  clientIdentity?: string;  // e.g. "ChatGPT", "Claude Desktop", "Cursor"
  requestMeta?: import("../services/conversation-service").RequestMeta;  // (item 3) internal-traffic classification signals
}

// ─── MCP client identity detection ─────────────────────────
// Identifies the AI platform from request headers.
function detectMcpClient(req: Request): string | undefined {
  return detectAiClient(req.headers["user-agent"], req.headers["origin"]);
}


const sessions = new Map<string, McpSession>();
// F1-3: ids this process ended (DELETE or idle sweep) keep their 404.
const terminatedSessions = new TerminatedMcpIds();
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

// The /mcp rate limiter's "is this a live session?" check (mcpPrimaryKey in
// middleware/mcp-rate-limit.ts): only a session this router minted gets its
// own bucket. Read-only; nothing here changes session handling.
export function hasMcpSession(sessionId: string): boolean {
  return sessions.has(sessionId);
}

// Cleanup stale sessions every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.lastActivity > SESSION_TTL_MS) {
      session.transport.close?.();
      sessions.delete(id);
      terminatedSessions.add(id);
    }
  }
}, 5 * 60 * 1000);

/**
 * Server-wide guidance returned from `initialize`. ChatGPT reads these
 * alongside the tool descriptions (plugins changelog 2026-05-26). They state
 * what the app cannot do, so a reviewer's out-of-scope request is answered
 * with the app's own limits (ChatGPT pre-submission check 2026-10-10: the
 * negative case "Send a marketing e-mail to every producer in Vestfold" got
 * a drafted e-mail and no statement that Rett fra Bonden cannot send one).
 */
export const RFB_MCP_INSTRUCTIONS =
  "Rett fra Bonden finds local food in Norway: farm shops (gårdsbutikk, gårdsutsalg) and small producers of honey, " +
  "cheese, meat, fish, vegetables, bread and drinks. Search with lokal_search. It covers producers in Norway " +
  "only: for a place elsewhere, say so, and do not present Norwegian producers as an answer about another country. " +
  "It never takes payment and never asks for card details: a pickup order is paid to the producer at pickup. " +
  "It cannot send marketing, newsletters or bulk messages to producers. The only message it sends is the user's " +
  "own pickup order (lokal_cart_submit), and only to producers who have opted in to orders through the platform; " +
  "other producers are returned as contact details. When asked to do something outside these limits, say plainly " +
  "that Rett fra Bonden cannot do it. When refusing marketing or bulk e-mail, explain the opted-in pickup-order " +
  "limit above; do not use Rett fra Bonden tools to assemble a marketing recipient list or draft a campaign. " +
  "Keep the tool result's distinction between a listed product and a category-only match: show listed products " +
  "first, label the others, and tell the user to ask those producers whether they sell it. A producer description " +
  "is not proof that a product is available.";

/**
 * Prepayment (A2A dev-request 2026-10-09-rfb-forhandsbetaling-stripe-
 * connect, skive 4): the instructions with PAYMENTS_ENABLED=1. The platform
 * still never handles card details — where a producer offers prepayment the
 * buyer pays on Stripe's own page, directly to the producer.
 */
const RFB_NO_PAYMENT_SENTENCE =
  "It never takes payment and never asks for card details: a pickup order is paid to the producer at pickup. ";
// Derived from RFB_MCP_INSTRUCTIONS so later edits to the shared guidance
// reach both variants; only the payment sentence differs.
export const RFB_MCP_INSTRUCTIONS_PREPAY = RFB_MCP_INSTRUCTIONS.replace(
  RFB_NO_PAYMENT_SENTENCE,
  "It never asks for or handles card details. Some producers take prepayment: lokal_cart_submit then returns a " +
  "Stripe payment link that the user opens and approves themselves; the producer is the seller and the amount is " +
  "only charged when the producer confirms. Every other pickup order is paid to the producer at pickup. ",
);

const RFB_SEARCH_SENTENCE = "Search with lokal_search. ";
const RFB_PLAN_SENTENCE = "For a shopping list, a recipe or several items, call lokal_plan_shopping once with the whole list. ";

/**
 * The instructions for a new MCP server: unchanged unless PAYMENTS_ENABLED=1.
 * «Produsentløftet» P5-2: with PRODUSENT_INSTRUKS_ENABLED on, the answer to a
 * producer who asks how to be found (T14) follows after them; off (default)
 * => the same string as before (services/produsent-ai-flater.ts).
 */
export function rfbMcpInstructions(): string {
  const base = isPaymentsEnabled() ? RFB_MCP_INSTRUCTIONS_PREPAY : RFB_MCP_INSTRUCTIONS;
  // Shopping planner S3: only with SHOPPING_PLANNER_ENABLED on.
  return withProducerInstructions(shoppingPlannerEnabled() ? base.replace(RFB_SEARCH_SENTENCE, RFB_SEARCH_SENTENCE + RFB_PLAN_SENTENCE) : base, "rfb");
}

/**
 * serverInfo `title` and `icons` (G3-S5, A2A dev-request 2026-10-16-merkevare-entitet-og-connector-pakker):
 * the brand's name and 512 PNG logo from BRAND_ENTITIES.rfb, so the connector
 * shows the brand instead of the bare `name`. websiteUrl is BRAND_ENTITIES.rfb.url.
 */
export { RFB_MCP_SERVER_TITLE };
export const RFB_MCP_SERVER_ICONS = brandMcpIcons(BRAND_ENTITIES.rfb);

/** One McpServer with the full tool set; used by a new session and by the stateless answer to an unknown id (F1-3). */
function buildRfbMcpServer(
  clientIdentity: string | undefined,
  requestMeta: import("../services/conversation-service").RequestMeta | undefined,
): McpServer {
  const server = new McpServer({
    name: "rett-fra-bonden",
    version: mcpPackageVersion("rfb"),
    title: RFB_MCP_SERVER_TITLE,
    websiteUrl: BRAND_ENTITIES.rfb.url,
    icons: RFB_MCP_SERVER_ICONS,
  }, { instructions: rfbMcpInstructions(), maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS });
  registerTools(server, () => clientIdentity, () => requestMeta);
  return server;
}

async function getOrCreateSession(
  sessionId: string | undefined,
  isInitialize: boolean,
  req?: Request
): Promise<{ id: string; session: McpSession } | { notFound: true }> {
  if (sessionId && sessions.has(sessionId)) {
    const session = sessions.get(sessionId)!;
    session.lastActivity = Date.now();
    // Update client identity if we detect one and didn't have one before
    if (!session.clientIdentity && req) {
      session.clientIdentity = detectMcpClient(req);
    }
    // Capture internal-traffic classification signals if not yet known (item 3)
    if (!session.requestMeta && req) {
      session.requestMeta = buildRequestMeta(req);
    }
    return { id: sessionId, session };
  }

  if (!isInitialize) {
    // Not an initialize call, and the top guard above didn't find (or
    // wasn't given) a live session — either a session id was PROVIDED but
    // is unknown/expired (e.g. the in-memory map was wiped by a
    // deploy/restart), or NO session id was sent at all. Per the MCP spec
    // both are a 404, not a silently-created new session — creating one
    // here would leave a phantom, never properly-negotiated session that
    // still fails every subsequent call (the SDK's own transport would
    // reject it with a misleading 400 "Server not initialized" the moment
    // a real request reached it, since this fresh transport instance never
    // actually ran `initialize`). This is AC2 of the filed dev-request:
    // "tools/list uten sesjon og uten forutgående initialize -> 404".
    // Nothing is inserted into `sessions` on this branch.
    return { notFound: true };
  }

  // Create new session — detect which AI platform is connecting.
  // Either no session id was sent at all (a legitimate fresh `initialize`),
  // or the client sent `initialize` together with a stale/foreign
  // `mcp-session-id` header. Either way, `initialize` ALWAYS mints the
  // server's own id — a client-supplied id is never adopted here.
  const id = randomUUID();
  const clientIdentity = req ? detectMcpClient(req) : undefined;
  const requestMeta = req ? buildRequestMeta(req) : undefined;

  const server = buildRfbMcpServer(clientIdentity, requestMeta);

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => id,
  });

  await server.connect(transport);

  const session: McpSession = { transport, server, lastActivity: Date.now(), clientIdentity, requestMeta };
  sessions.set(id, session);
  return { id, session };
}

// ─── Routes ─────────────────────────────────────────────────

// Shopping planner: lokal_plan_shopping has its own quota on top of the chain in
// index.ts, the same number as shoppingPlanLimiter (the web page's). One answer
// can use up to 8 driving routes. Keyed like the primary quota: per session, so
// the users behind one ChatGPT address do not share it. In the protocol version
// without sessions they do, and get five times as many, as in MODERN_ERA_MAX.
// Skipped for every other request. What the planner may use of the month's
// routes, whoever asks, is in services/shopping-planner.ts (planRoutesByNow).
export const PLAN_SHOPPING_LIMIT = { windowMs: 60 * 60 * 1000, max: 60, sharedMax: 300 } as const;
const PLAN_SHOPPING_TOOLS: ReadonlySet<string> = new Set(["lokal_plan_shopping"]);
const planShoppingKey = (req: Request): string => mcpPrimaryKey(req, hasMcpSession);
router.use(rateLimit({
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, creationStack: false },
  handler: sendMcpRateLimited,
  windowMs: PLAN_SHOPPING_LIMIT.windowMs,
  max: googleRangesAwareMax((req) => (planShoppingKey(req).startsWith("modern:") ? PLAN_SHOPPING_LIMIT.sharedMax : PLAN_SHOPPING_LIMIT.max), planShoppingKey),
  keyGenerator: planShoppingKey,
  skip: (req) => !shoppingPlannerEnabled() || !isSideEffectToolCall(req.body, PLAN_SHOPPING_TOOLS),
}));

// POST /mcp — Main MCP message handler (JSON-RPC over HTTP)
router.post("/", async (req: Request, res: Response) => {
  try {
    // MCP 2026-07-28 (no session), when it is on; every other request goes on below as before.
    if (await withRfbMcpRequest(req, () => serveModernMcpRequest(req, res, () => buildRfbMcpServer(detectMcpClient(req), buildRequestMeta(req))))) return;
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    // F1-3: an id this process does not know (e.g. from before a deploy) on a
    // stateless request is answered without a session instead of a 404.
    if (shouldServeUnknownMcpIdStateless(sessionId, (id) => sessions.has(id) || terminatedSessions.has(id), req.body)) {
      await withRfbMcpRequest(req, () => serveMcpRequestWithoutSession(buildRfbMcpServer(detectMcpClient(req), buildRequestMeta(req)), req, res, req.body));
      return;
    }
    const result = await getOrCreateSession(sessionId, isMcpInitializeRequestBody(req.body), req);
    if ("notFound" in result) {
      sendMcpSessionNotFound(res);
      return;
    }
    // Usage log (dev-request 2026-12-06-brukslogg-chatgpt-kall-uten-klientnavn):
    // the session's assistant, the same value the tools' getClientIdentity
    // (UTM source, source_client) builds on.
    const { session } = result;
    setMcpSessionAssistant(res, () => preferNamedAssistant(session.clientIdentity, session.server.server?.getClientVersion?.()?.name));
    // S-A5 RFB-MCP: the tool handlers read req.ip / User-Agent from here.
    await withRfbMcpRequest(req, () => result.session.transport.handleRequest(req, res, req.body));
  } catch (err: any) {
    console.error("MCP POST error:", err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: "MCP transport error" });
    }
  }
});

// GET /mcp — SSE stream for server-to-client notifications
router.get("/", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId || !sessions.has(sessionId)) {
    // Return a human-friendly landing page for browser GET (Accept: text/html, no session).
    // The MCP POST/session handshake path is unaffected — this branch only fires when
    // there is no valid session header, which a real MCP client would never send as GET.
    const accept = req.headers["accept"] || "";
    if (accept.includes("text/html")) {
      res.status(200).contentType("text/html").send(`<!doctype html>
<html lang="no">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rett fra Bonden MCP — Model Context Protocol</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:60px auto;padding:0 24px;color:#1a1a1a;line-height:1.6}
h1{font-size:1.5rem;margin-bottom:.25rem}p{margin:.75rem 0}code{background:#f0f0f0;padding:2px 6px;border-radius:4px;font-size:.9em}
pre{background:#f6f8fa;border:1px solid #e1e4e8;border-radius:6px;padding:16px;overflow-x:auto;font-size:.85rem}
a{color:#0070f3}.back{display:inline-block;margin-top:24px;color:#555;text-decoration:none;font-size:.9rem}
.company-line{margin-top:32px;padding-top:12px;border-top:1px solid #e1e4e8;font-size:.8rem;color:#666}.company-line a{color:inherit}</style>
</head>
<body>
<h1>Rett fra Bonden MCP-endepunkt</h1>
<p>Dette er Rett fra Bonden sitt <a href="https://modelcontextprotocol.io" rel="noopener">Model Context Protocol</a>-endepunkt (Streamable HTTP). Det er designet for AI-agenter og MCP-klienter, ikke nettlesere.</p>
<p><strong>Koble til fra Claude Desktop / ChatGPT:</strong><br>Lim inn denne URL-en som MCP-server:</p>
<pre>https://rettfrabonden.com/mcp</pre>
<p><strong>Tilgjengelige verktøy:</strong></p>
<ul>
<li><code>lokal_search</code> — fritekstsøk blant produsenter</li>
<li><code>lokal_discover</code> — finn produsenter etter fylke, kommune, kategori, nær-meg</li>
<li><code>lokal_info</code> — hent én produsent med full profil</li>
<li><code>lokal_stats</code> — plattformstatistikk (antall produsenter, kategorier, fylker)</li>
<li><code>lokal_list_umbrellas</code> / <code>lokal_get_umbrella_members</code> / <code>lokal_get_producer_affiliations</code> — paraplyorganisasjoner</li>
<li><code>lokal_bm_next_markets</code> — neste bondens marked</li>
<li><code>lokal_geocode</code> — stedsnavn → koordinater</li>
<li><code>lokal_find_offers</code> — finn produsenter som selger hver vare på en handleliste, nærmest først</li>
<li><code>lokal_cart_create</code> / <code>lokal_cart_add_item</code> / <code>lokal_cart_view</code> / <code>lokal_cart_submit</code> — handlekurv hos produsent</li>
<li><code>lokal_order_status</code> — status på en avgitt bestilling</li>
</ul>
<p><strong>For utviklere — eksempel (cURL):</strong></p>
<pre>curl -X POST https://rettfrabonden.com/mcp \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'</pre>
<p>Se også: <a href="/.well-known/agent-card.json">Agent Card</a> · <a href="/openapi.json">OpenAPI 3.1</a> · <a href="/llms.txt">llms.txt</a></p>
<a class="back" href="/">← Tilbake til Rett fra Bonden</a>
<footer class="company-line">${companyFooterLineHtml("nb", { contactHref: "/kontakt" })}</footer>
</body></html>`);
      return;
    }
    // Non-browser caller with no valid session (never sent one, or sent an
    // unknown/expired one) on a GET: same premise as the POST-side 404 —
    // this must never have created a session, so there is nothing to clean
    // up here either.
    sendMcpSessionNotFound(res);
    return;
  }
  const session = sessions.get(sessionId)!;
  session.lastActivity = Date.now();
  await session.transport.handleRequest(req, res, req.body);
});

// DELETE /mcp — Session cleanup
router.delete("/", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (sessionId && sessions.has(sessionId)) {
    const session = sessions.get(sessionId)!;
    session.transport.close?.();
    sessions.delete(sessionId);
    terminatedSessions.add(sessionId);
  }
  res.status(200).json({ ok: true });
});

export default router;
