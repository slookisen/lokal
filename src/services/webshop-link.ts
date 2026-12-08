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
// Slice 2 changes no tool, cart, web page or statistics: nothing here is read
// by a buyer-facing surface yet.

import { domainToUnicode } from "url";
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
  if (comparableHost(u) !== comparableHost(site)) return "other_domain";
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
  if (!agent || !agent.website) return [];
  const producerTypes = producerTypesOf(agent.categories, agent.tags);
  const rows = db
    .prepare(
      `SELECT id, name, description, category, price_nok, availability_source, source, source_url, owner_confirmed_at, fetched_at
         FROM products
        WHERE agent_id = ? AND source IN (${WEBSHOP_LINK_SOURCES.map(() => "?").join(",")})
          AND owner_confirmed_at IS NOT NULL AND source_url IS NOT NULL
        ORDER BY name_norm, id`,
    )
    .all(agentId, ...WEBSHOP_LINK_SOURCES) as Array<WebshopLinkRow & { id: string; fetched_at: string | null }>;
  const out: WebshopLinkedProduct[] = [];
  for (const r of rows) {
    const link = webshopLinkFor({ ...r, producer_types: producerTypes }, agent.website);
    if (link) out.push({ productId: r.id, fetchedAt: r.fetched_at ?? null, ...link });
  }
  return out;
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
  if (!agentId || !webshopLinkFlagOn(env) || !webshopLinkPilotAllows(agentId, env)) return false;
  try {
    const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
    return rs.featureOn("rfb", agentId, "orders.webshop", { db: opts.db, env });
  } catch (e) {
    console.error(`[webshop-link] orders.webshop lookup failed for ${agentId}:`, e);
    return false;
  }
}
