// ─── «Kjøp i nettbutikken» — the owner's switch and the link rule ───────────
// A2A dev-request 2026-11-21-rfb-kjop-i-nettbutikken-for-produsenter-med-egen-
// butikk, skive 2 («eiervalget»). Daniel approved the spec, the texts T1–T18
// and option A for S1–S4 on 2026-12-06, with the board's additions: a product
// with alcohol never gets a buy link, and links go only to the producer's own
// domain.
//
// This module holds
//   - the storage adapter of the «Mine valg» switch `orders.webshop`
//     («Send kunden til nettbutikken min»): one truth, the additive column
//     agents.webshop_link_opt_in (0 = off, the default), mirroring
//     ORDERS_ENABLED_ADAPTER (agents.order_notifications_opt_in);
//   - the link rule of spec §5.1 (one function, webshopLinkFor): which
//     catalog row may carry a link to the product page in the producer's own
//     web shop;
//   - hasWebshopLinks: the `enableRequires` condition of the switch (at least
//     one confirmed product passes the rule);
//   - webshopLinkActiveFor: the single run-time answer the later slices
//     (3: tools / cart / counting, 4: web pages, 5: owner stats) ask before
//     they change anything for a producer.
//
// Flag RFB_WEBSHOP_LINK_ENABLED (default off). With it off the registry entry
// is coming_soon (resolver, page, owner API), the adapter is never read or
// written, and webshopLinkActiveFor answers false without touching the
// database — every producer behaves exactly as before (AK4). While the flag
// is on, the switch applies only to subjects on OWNER_FEATURES_ALLOWED_SUBJECTS
// (`rfb:<agents.id>`, the pilot list; owner-feature tier `webshop_link`,
// default `pilot`): the resolver condition `webshopPilot`.
//
// Slice 2 changed no tool, cart, web page or statistics. Slice 3 («verktøy,
// kurv og telling») reads it in the tools (buy_online in findOffers, T9 / T10
// and the links in lokal_info), the cart (T11 / T12, 422), the redirect
// GET /ut/:agentId/vare/:productId and the counters (webshop_link_shows /
// webshop_link_clicks) — each only after webshopLinkActiveFor() says yes.

import { domainToUnicode } from "url";
import { rfbPlacesDisplayEnabled } from "./rfb-places-display";
import type { OwnerFeatureStorageAdapter, OwnerFeatureValue } from "../owner-features/registry";

/** The «Mine valg» key of the switch. */
export const WEBSHOP_LINK_KEY = "orders.webshop";
/** The switch's liveFlag; off by default. */
export const WEBSHOP_LINK_FLAG = "RFB_WEBSHOP_LINK_ENABLED";

/** RFB_WEBSHOP_LINK_ENABLED is on ("1" or "true"). */
export function webshopLinkFlagOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[WEBSHOP_LINK_FLAG];
  return v === "1" || v === "true";
}

/**
 * The pilot part of the gate: while the flag is on, the switch applies only
 * to a producer the owner-feature tier `webshop_link` lets in — by default
 * (tier `pilot`) only `rfb:<id>` on OWNER_FEATURES_ALLOWED_SUBJECTS; a wider
 * rollout is a Daniel-approved OWNER_FEATURE_TIERS change. Loaded lazily, so
 * the registry (which imports this module for the adapter) stays light.
 */
export function webshopLinkPilotAllows(agentId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const tiers = require("../owner-features/feature-tiers") as typeof import("../owner-features/feature-tiers");
  return tiers.ownerFeatureAccess("webshop_link", "rfb", agentId, env).allowed;
}

// ── Storage adapter ──────────────────────────────────────────────────────

/** On / off for an existing profile; null = no such agents row. Never writes. */
export function readWebshopLinkOptIn(db: any, agentId: string): boolean | null {
  const row = db.prepare("SELECT webshop_link_opt_in AS v FROM agents WHERE id = ?").get(agentId) as
    | { v: number | null }
    | undefined;
  if (!row) return null;
  return row.v === 1;
}

/** Writes the column. Returns false when no agents row was updated. */
export function writeWebshopLinkOptIn(db: any, agentId: string, on: boolean): boolean {
  const info = db.prepare("UPDATE agents SET webshop_link_opt_in = ? WHERE id = ?").run(on ? 1 : 0, agentId);
  return info.changes > 0;
}

export const WEBSHOP_LINK_ADAPTER: OwnerFeatureStorageAdapter = {
  column: "agents.webshop_link_opt_in",
  read: (db, subjectId): OwnerFeatureValue => readWebshopLinkOptIn(db, subjectId),
  write: (db, subjectId, value) => writeWebshopLinkOptIn(db, subjectId, value === true),
};

// ── The link rule (spec §5.1, S2 = A) ────────────────────────────────────

/** products.source values the owner approved from their own website. */
export const WEBSHOP_LINK_SOURCES: readonly string[] = ["owner_import", "owner_auto_sync"];

/** One catalog row as the rule reads it (products columns, plus the producer's own types). */
export interface WebshopLinkRow {
  name: string;
  description?: string | null;
  category?: string | null;
  price_nok?: number | null;
  availability_source?: string | null;
  source?: string | null;
  source_url?: string | null;
  owner_confirmed_at?: string | null;
  /** agents.categories / tags entries (the alcohol rule reads a drink producer's type). */
  producer_types?: readonly string[];
}

export interface WebshopLink {
  /** The product's page in the producer's own shop (products.source_url, normalised). */
  url: string;
  /** The shop's domain as a person reads it: lower case, without «www.», IDN in Unicode. */
  shopDomain: string;
}

export type WebshopLinkRejection =
  | "not_owner_confirmed"  // 1: source is not owner_import / owner_auto_sync, or owner_confirmed_at is empty
  | "no_website"           // 3: the producer has no usable website
  | "no_source_url"        // 2: no source_url
  | "not_http"             // 2: not an http(s) URL (or not a URL, or carries credentials)
  | "other_domain"         // 3: another host than the website's (AK3)
  | "api_address"          // 4: /products.json, /wp-json/, /wc/store/ and other machine addresses
  | "front_page"           // 5: the shop's front page (path «/», or the website address itself)
  | "category_label"       // 6: a category label, not a product
  | "alcohol";             // board addition 2026-12-06: alcohol never gets a link (fail-closed)

function parseHttpUrl(raw: string | null | undefined): URL | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  return u;
}

/** The website (agent_knowledge.website) as a URL; a bare «solvanggard.com» gets https://. */
function parseWebsite(raw: string | null | undefined): URL | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return null;
  return parseHttpUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
}

/**
 * The host as the rule compares it: lower case (the URL parser already
 * lower-cases and turns an IDN into punycode, so «gårdsbutikk.no» and
 * «xn--grdsbutikk-…» are the same host), no trailing dot, no leading «www.».
 */
export function comparableHost(u: URL): string {
  return u.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

/**
 * Host and port as the rule compares them (skive 3, «Å ta før flagget slås
 * på»: comparableHost alone ignored the port, so «shop.no:8443» passed as
 * «shop.no»). The URL parser leaves the port empty when it is the scheme's
 * default, so https://shop.no and https://shop.no:443 are the same origin.
 */
function comparableOrigin(u: URL): string {
  return `${comparableHost(u)}:${u.port}`;
}

const API_PATH_RE = /\/wp-json(\/|$)|\/wc\/store(\/|$)|\/products\.json$|\.(json|js|xml)$/i;

function isApiAddress(u: URL): boolean {
  if (API_PATH_RE.test(u.pathname)) return true;
  // WordPress' REST API without pretty permalinks: /?rest_route=/wc/store/…
  return u.searchParams.has("rest_route");
}

function trimSlash(p: string): string {
  return p.replace(/\/+$/, "") || "/";
}

function isFrontPage(u: URL, website: URL): boolean {
  const p = trimSlash(u.pathname);
  if (p === "/" || /^\/index\.(html?|php)$/i.test(p)) return true;
  // The registered website address itself (a shop under a sub-path, e.g.
  // https://gard.no/butikk): the start page, not a product page.
  return p === trimSlash(website.pathname) && website.pathname !== "/";
}

function isCategoryLabelRow(row: WebshopLinkRow): boolean {
  const { isCategoryLabel } = require("../utils/category-label") as typeof import("../utils/category-label");
  return isCategoryLabel({ name: row.name, hasPrice: row.price_nok != null, availabilitySource: row.availability_source ?? null });
}

type AlcoholClassifier = typeof import("./cart-item-ban").classifyCartItemBan;
let alcoholClassifierForTesting: AlcoholClassifier | null = null;
/** Test seam: replace the F9 classifier (null = the real one). */
export function __setWebshopAlcoholClassifierForTesting(fn: AlcoholClassifier | null): void {
  alcoholClassifierForTesting = fn;
}

/** Alcohol by the cart's own rule (F9). Fail-closed: a classifier error counts as alcohol. */
function isAlcoholRow(row: WebshopLinkRow): boolean {
  try {
    const classifyCartItemBan = alcoholClassifierForTesting
      ?? (require("./cart-item-ban") as typeof import("./cart-item-ban")).classifyCartItemBan;
    const ban = classifyCartItemBan({
      name: row.name,
      description: row.description ?? null,
      category: row.category ?? null,
      producerTypes: row.producer_types ?? [],
    });
    return ban?.kind === "alcohol";
  } catch {
    return true;
  }
}

/**
 * Why a row gets no link, or null when it gets one. Checks in the order of
 * spec §5.1, then the board's alcohol rule.
 */
export function webshopLinkRejection(row: WebshopLinkRow, website: string | null | undefined): WebshopLinkRejection | null {
  const source = typeof row.source === "string" ? row.source : "";
  const confirmed = typeof row.owner_confirmed_at === "string" && row.owner_confirmed_at.trim() !== "";
  if (!WEBSHOP_LINK_SOURCES.includes(source) || !confirmed) return "not_owner_confirmed";
  if (!row.source_url || !String(row.source_url).trim()) return "no_source_url";
  const u = parseHttpUrl(row.source_url);
  if (!u) return "not_http";
  const site = parseWebsite(website);
  if (!site) return "no_website";
  if (comparableOrigin(u) !== comparableOrigin(site)) return "other_domain";
  if (isApiAddress(u)) return "api_address";
  if (isFrontPage(u, site)) return "front_page";
  if (isCategoryLabelRow(row)) return "category_label";
  if (isAlcoholRow(row)) return "alcohol";
  return null;
}

/** The link for one catalog row (spec §5.1), or null. Pure: no database. */
export function webshopLinkFor(row: WebshopLinkRow, website: string | null | undefined): WebshopLink | null {
  if (webshopLinkRejection(row, website) !== null) return null;
  const u = new URL(String(row.source_url).trim());
  return { url: u.href, shopDomain: domainToUnicode(comparableHost(u)) || comparableHost(u) };
}

// ── Database readers ─────────────────────────────────────────────────────

function producerTypesOf(categories: string | null, tags: string | null): string[] {
  const out: string[] = [];
  for (const raw of [categories, tags]) {
    if (!raw) continue;
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) for (const v of arr) if (typeof v === "string") out.push(v);
    } catch { /* not JSON: ignore */ }
  }
  return out;
}

export interface WebshopLinkedProduct extends WebshopLink {
  productId: string;
  /** products.fetched_at: when the price was read from the shop. */
  fetchedAt: string | null;
  /** products.name_norm (skive 3: lokal_info finds a product line's link by it). */
  nameNorm: string | null;
}

type WebshopProductDbRow = WebshopLinkRow & { id: string; name_norm: string | null; fetched_at: string | null };

const WEBSHOP_PRODUCT_COLUMNS =
  "p.id AS id, p.name AS name, p.name_norm AS name_norm, p.description AS description, p.category AS category, " +
  "p.price_nok AS price_nok, p.availability_source AS availability_source, p.source AS source, p.source_url AS source_url, " +
  "p.owner_confirmed_at AS owner_confirmed_at, p.fetched_at AS fetched_at";

function linkedProductOf(r: WebshopProductDbRow, producerTypes: string[], website: string | null): WebshopLinkedProduct | null {
  const link = webshopLinkFor({ ...r, producer_types: producerTypes }, website);
  return link ? { productId: r.id, fetchedAt: r.fetched_at ?? null, nameNorm: r.name_norm ?? null, ...link } : null;
}

/** The producer's stored website, or null when the public surfaces hide it (slice A4-R, rfb-places-display.ts). */
export function shownWebsite(db: any, agentId: string, website: string | null): string | null {
  if (!website || !rfbPlacesDisplayEnabled()) return website;
  const ks = require("./knowledge-service") as typeof import("./knowledge-service");
  return ks.rfbPlacesHiddenFieldsOf([agentId], db).get(agentId)?.has("website") ? null : website;
}

/** Every catalog row of the producer that passes the link rule, in name order. Never writes. */
export function webshopLinkedProducts(db: any, agentId: string): WebshopLinkedProduct[] {
  const agent = db
    .prepare(
      `SELECT a.categories AS categories, a.tags AS tags, k.website AS website
         FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE a.id = ?`,
    )
    .get(agentId) as { categories: string | null; tags: string | null; website: string | null } | undefined;
  const website = shownWebsite(db, agentId, agent?.website ?? null);
  if (!agent || !website) return [];
  const producerTypes = producerTypesOf(agent.categories, agent.tags);
  const rows = db
    .prepare(
      `SELECT ${WEBSHOP_PRODUCT_COLUMNS}
         FROM products p
        WHERE p.agent_id = ? AND p.source IN (${WEBSHOP_LINK_SOURCES.map(() => "?").join(",")})
          AND p.owner_confirmed_at IS NOT NULL AND p.source_url IS NOT NULL
        ORDER BY p.name_norm, p.id`,
    )
    .all(agentId, ...WEBSHOP_LINK_SOURCES) as WebshopProductDbRow[];
  const out: WebshopLinkedProduct[] = [];
  for (const r of rows) {
    const linked = linkedProductOf(r, producerTypes, website);
    if (linked) out.push(linked);
  }
  return out;
}

/**
 * One catalog row of this producer with its link (spec §5.1), or null: no
 * such product, another producer's product, or the rule does not hold.
 * Skive 3: the offer (buy_online), the cart refusal (T11 vs T12) and the
 * redirect read it. Never writes.
 */
export function webshopProductLink(db: any, agentId: string, productId: string): WebshopLinkedProduct | null {
  const r = db
    .prepare(
      `SELECT ${WEBSHOP_PRODUCT_COLUMNS}, a.categories AS agent_categories, a.tags AS agent_tags, k.website AS website
         FROM products p
         INNER JOIN agents a ON a.id = p.agent_id
         LEFT JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE p.id = ? AND p.agent_id = ?`,
    )
    .get(productId, agentId) as
    | (WebshopProductDbRow & { agent_categories: string | null; agent_tags: string | null; website: string | null })
    | undefined;
  const website = shownWebsite(db, agentId, r?.website ?? null);
  if (!r || !website) return null;
  return linkedProductOf(r, producerTypesOf(r.agent_categories, r.agent_tags), website);
}

/** The `hasWebshopLinks` condition: at least one confirmed product passes the link rule. */
export function hasWebshopLinks(db: any, agentId: string): boolean {
  return webshopLinkedProducts(db, agentId).length > 0;
}

/**
 * Is «Send kunden til nettbutikken min» in effect for this producer right
 * now? Flag on AND the producer on the pilot list AND the owner's switch on
 * (the resolver: verified owner, is_verified badge, column 1). The one answer
 * the later slices read. With the flag off: false, no database read.
 * A lookup error counts as off (today's behaviour) and is logged.
 */
export function webshopLinkActiveFor(
  agentId: string | null | undefined,
  opts: { db?: any; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const env = opts.env ?? process.env;
  if (!agentId || !webshopLinkFlagOn(env)) return false;
  // Skive 3 («Å ta før flagget slås på»): the pilot-list read is inside the
  // try too, so any failed lookup answers false (today's behaviour).
  try {
    if (!webshopLinkPilotAllows(agentId, env)) return false;
    const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
    return rs.featureOn("rfb", agentId, "orders.webshop", { db: opts.db, env });
  } catch (e) {
    console.error(`[webshop-link] orders.webshop lookup failed for ${agentId}:`, e);
    return false;
  }
}

// ── Skive 3: tools, cart and counting ────────────────────────────────────
// Everything below is read only for a producer webshopLinkActiveFor() says
// yes to (flag on, pilot list, the owner's switch on). With the flag off no
// caller reaches it, so every answer is byte-identical to before (AK4).

function baseUrl(): string {
  return process.env.BASE_URL || "https://rettfrabonden.com";
}

/** The counting redirect of one product (spec §5.2): /ut/<agentId>/vare/<productId>. */
export function webshopProductRedirectUrl(agentId: string, productId: string): string {
  return `${baseUrl()}/ut/${encodeURIComponent(agentId)}/vare/${encodeURIComponent(productId)}`;
}

/** The existing counting redirect to the producer's website (T12's link). */
export function webshopWebsiteRedirectUrl(agentId: string): string {
  return `${baseUrl()}/ut/${encodeURIComponent(agentId)}/website`;
}

/** The shop's domain as a person reads it (from agent_knowledge.website), or null. */
export function webshopShopDomain(website: string | null | undefined): string | null {
  const site = parseWebsite(website);
  if (!site) return null;
  const host = comparableHost(site);
  return domainToUnicode(host) || host;
}

/** products.fetched_at as a date (YYYY-MM-DD), or null when it is not one. */
export function webshopFetchedDate(fetchedAt: string | null | undefined): string | null {
  const m = typeof fetchedAt === "string" ? /^(\d{4}-\d{2}-\d{2})/.exec(fetchedAt.trim()) : null;
  return m ? m[1]! : null;
}

// The approved texts (spec §7, Daniel 2026-12-06), NO / EN, verbatim.

/** T7: the link text in a tool answer. */
export const WEBSHOP_T7_NB = "kjøp";

/** T8: buy_online.note. */
export function webshopBuyOnlineNote(producer: string, domain: string, date: string): string {
  return `Kjøpes i nettbutikken til ${producer} (${domain}). Prisen ble hentet ${date} og kan ha endret seg. Pris og lager gjelder i nettbutikken. / ` +
    `Bought in ${producer}'s online shop (${domain}). The price was fetched on ${date} and may have changed. Price and stock apply in the shop.`;
}

/** T9: lokal_info, above the product list. */
export function webshopInfoHeader(domain: string): string {
  return `Kjøp skjer i nettbutikken til produsenten (${domain}). Lenkene går til varen der. Varene kan ikke bestilles gjennom Rett fra Bonden. / ` +
    `Purchases are made in the producer's online shop (${domain}). The links go to the product there. The products cannot be ordered through Rett fra Bonden.`;
}

/** T10: lokal_search / lokal_discover, one line per such producer. */
export function webshopSearchLine(domain: string): string {
  return `Selger i egen nettbutikk (${domain}). Lenker til varene: lokal_info eller lokal_find_offers. / ` +
    `Sells in own online shop (${domain}). Links to the products: lokal_info or lokal_find_offers.`;
}

/** T11: the cart refuses a product with a link. */
export function webshopCartRefusalWithLink(producer: string, link: string): string {
  return `Denne varen selges i nettbutikken til ${producer} og kan ikke bestilles her. Kjøp den her: ${link} / ` +
    `This product is sold in ${producer}'s online shop and cannot be ordered here. Buy it here: ${link}`;
}

/** T12: the cart refuses a product without a link. */
export function webshopCartRefusalWithoutLink(producer: string, link: string): string {
  return `${producer} tar ikke imot bestillinger gjennom Rett fra Bonden. Se nettbutikken deres: ${link} / ` +
    `${producer} does not take orders through Rett fra Bonden. See their online shop: ${link}`;
}

/** The buy_online object of an offer (spec §3.1). */
export interface WebshopBuyOnline {
  url: string;
  shop_domain: string;
  price_fetched_at: string;
  note: string;
}

/**
 * buy_online for one product of a producer with the choice in effect, or
 * null. The board's addition (2026-12-06): a price is shown with its date, so
 * a product whose fetch date is unknown gets no buy_online (fail closed).
 * The caller has already asked webshopLinkActiveFor().
 */
export function webshopBuyOnlineFor(db: any, agentId: string, producerName: string, productId: string): WebshopBuyOnline | null {
  const linked = webshopProductLink(db, agentId, productId);
  const date = webshopFetchedDate(linked?.fetchedAt);
  if (!linked || !date) return null;
  return {
    url: webshopProductRedirectUrl(agentId, productId),
    shop_domain: linked.shopDomain,
    price_fetched_at: linked.fetchedAt!,
    note: webshopBuyOnlineNote(producerName, linked.shopDomain, date),
  };
}

/** Where a link was shown (spec §5.4). */
export type WebshopShowSurface = "mcp" | "a2a" | "api" | "web";

/**
 * One increment per producer for one answer or page that showed at least one
 * link (webshop_link_shows, per UTC day and surface). The caller counts only
 * countable traffic (searchCountable). Never throws: counting is best-effort.
 */
export function recordWebshopLinkShows(
  db: any,
  agentIds: Iterable<string>,
  surface: WebshopShowSurface,
  now: Date = new Date(),
): void {
  const ids = [...new Set([...agentIds].filter((id) => typeof id === "string" && id))];
  if (ids.length === 0) return;
  try {
    const day = now.toISOString().slice(0, 10);
    const stmt = db.prepare(
      `INSERT INTO webshop_link_shows (agent_id, day, surface, shows) VALUES (?, ?, ?, 1)
       ON CONFLICT(agent_id, day, surface) DO UPDATE SET shows = shows + 1`,
    );
    for (const id of ids) stmt.run(id, day, surface);
  } catch (e) {
    console.error("[webshop-link] failed to record shows:", e);
  }
}
