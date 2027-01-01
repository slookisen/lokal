import { v4 as uuid } from "uuid";
import { scheduleTakeoverPrefetch } from "./product-import/takeover-prefetch";
import crypto from "crypto";
import { getDb } from "../database/init";
import { isDisplayablePhone, validatePhoneForWrite, stripTrailingContactLabel, stripLeadingContactLabel } from "./contact-normalizer";
import { isJunkDescription, normalizeProse, organicOwnerGateActive, readableProse, storableProse } from "./description-quality";
import { textEntries } from "../utils/text-entries";
import { stripOrganicEntries, dropOrganicSentences, publicOrganicProducts, publicProductName } from "./organic-claims";
import { publicAgentText } from "./organic-public";
import { debioStatusShown } from "./debio-approval";
import { normalizeEmail } from "./blocklist-service";
import { customerRuleSql } from "./customer-rule";
import { revokeOwnerAccessExceptVerifiedOwners } from "./owner-access-revocation";
import {
  type ClaimRecommendation, type DomainHttpsCheck, BADGE_REVIEW_LABEL, BADGE_REVIEW_REASON, badgeWithheldClaimSql, claimDomainRuleEnabled, emailDomain, emailDomainMatchesWebsite,
  getDomainHttpsCheck, isFreeMailDomain, isHostedPlatformHost, isRootWebsite, registrableDomain, websiteHost,
} from "./claim-domain-rule";
import {
  type ClaimAssessment, type ClaimAssessmentDeps, type ClaimAssessmentInput, CLAIM_ASSESSMENT_TOTAL_TIMEOUT_MS,
  assessClaim, claimAssessmentEnabled, getClaimAssessmentDeps, normalizeOrgNr, normalizePhoneDigits, recordClaimIp,
  trackClaimAssessment,
} from "./claim-assessment";
import { isInferenceSource } from "./cross-source-validator";
import { RFB_PLACES_COLUMNS, rfbPlacesDisplayEnabled, rfbPlacesHiddenFields, shownRfbKnowledge, type RfbPlacesRow } from "./rfb-places-display";
import type { PlacesDisplayField } from "./places-display-policy";

// ─── PR-95 (2026-06-01): Debio cert relabelling ──────────────────────
//
// Daniel-directive: only show a "Debio" / "Debio-sertifisert" label when
// debio_verified=1 (i.e. the producer was matched against the public
// finnoko.debio.no/api/acm/companies feed by
// src/services/debio-verification-service.ts).
//
// Pre-PR-95 the seed-knowledge.ts auto-inferrer pushed "Debio-sertifisert"
// onto certifications[] for any agent whose description contained
// "organic"/"økologisk" — 73 agents on the platform, 0 actually verified.
// That inference line was deleted in PR-95 but stale "Debio-sertifisert"
// entries persist in agent_knowledge.certifications rows seeded prior to
// the deploy.
//
// This helper rewrites the OUTGOING API representation so:
//   - debio_verified=1 → ensure "Debio-godkjent" appears in the list
//                        (drop any stale "Debio-sertifisert" / "Debio").
//                        Økologi S1 (AC1.5): never «✓ Debio-verifisert».
//   - debio_verified=0 → no organic label at all. Økologi S0 (A2A
//                        dev-request 2026-10-28-rfb-okologisk-merking-debio-
//                        register-og-tekstrevisjon): «økologisk» is a legally
//                        protected term, so the old «Hevder økologisk» label
//                        is gone, and every organic claim word (shared list
//                        in organic-claims.ts) is filtered out of the entries;
//                        an entry that was only organic words is dropped.
//
// Pure function — does not mutate the input array.
//
// Integration test 2026-10-17 (I-F): `raw` is DB JSON, so it is read with
// textEntries — text entries, trimmed; a list stored as one string is one
// entry. A number or an object among the entries used to reach `.trim()` and
// throw out of every reader (lokal_info, lokal_search, /agents/:id/info).
export function relabelCertifications(
  raw: unknown,
  debioVerified: boolean,
): string[] {
  const list = textEntries(raw);
  if (!debioVerified) return stripOrganicEntries(list);
  const isDebioClaim = (s: string) => /^debio(\b|[-_\s])|debio[-_ ]?sertifisert/i.test(s);
  const isOrganicClaim = (s: string) => /^øk(o(logisk)?)?\b/i.test(s) || /^organic\b/i.test(s);
  const out: string[] = [];
  for (const item of list) {
    if (isDebioClaim(item) || isOrganicClaim(item)) continue; // re-emitted below
    out.push(item);
  }
  out.unshift("Debio-godkjent");
  return out;
}

// ─── Agent Knowledge Service ──────────────────────────────────
// The "Google My Business" layer for food agents.
//
// Every agent gets a knowledge profile — auto-populated from
// public sources at registration, enriched over time.
//
// When a buyer agent asks about a seller, this service returns
// everything we know: address, products, hours, reviews, etc.
//
// When a seller claims their agent, they can override and enrich
// the auto-populated data with verified, first-party info.
//
// Data provenance is always tracked:
//   - 'auto'   = scraped/imported from public sources
//   - 'owner'  = seller-provided after claiming
//   - 'hybrid' = mix of both (auto base + owner overrides)

export interface AgentKnowledge {
  agentId: string;
  address?: string;
  postalCode?: string;
  website?: string;
  phone?: string;
  email?: string;
  openingHours: OpeningHour[];
  products: ProductInfo[];
  about?: string;
  specialties: string[];
  certifications: string[];
  paymentMethods: string[];
  deliveryOptions: string[];
  googleRating?: number;
  googleReviewCount?: number;
  tripadvisorRating?: number;
  externalReviews: ExternalReview[];
  externalLinks: ExternalLink[];
  images: string[];
  // Tier 2 fields
  seasonality: SeasonalProduct[];     // Product-to-month mapping
  deliveryRadius?: number;            // km — how far they deliver
  minOrderValue?: number;             // NOK — minimum order for delivery
  dataSource: "auto" | "owner" | "hybrid";
  autoSources: string[];
  lastEnrichedAt?: string;
  ownerUpdatedAt?: string;
  preferences: Record<string, any>;
  /** Phase 4.9a — fields that are customer-curated (set by CS-agent on
   *  customer request). Enrichment must check this and skip locked fields
   *  to avoid overwriting customer's preferred content. */
  curatedFields?: Record<string, CuratedFieldMeta>;
}

/** Per-field lock metadata. Set by rfb-customer-service when applying
 *  a customer-requested change. Enrichment-agent reads and skips. */
export interface CuratedFieldMeta {
  locked_at: string;       // ISO 8601 UTC
  by: string;              // agent that set the lock (e.g. "rfb-customer-service")
  thread_id?: string;      // Gmail thread-id (audit trail)
  request_summary?: string; // 1-line: "Eirin (daglig leder) ba om ny beskrivelse"
}

// ─── Owner lock in the write layer ───────────────────────────
// dev-request 2026-10-22-rfb-mine-valg-eierbrytere (S1a point 1). The owner
// portal stamps curated_fields.<column>.by = "owner" on every owner save, but
// upsertKnowledge() used to overwrite such a field for any caller (enrichment,
// admin PUT /agents/:id/knowledge …). With OWNER_LOCK_ENFORCE_WRITES on, a
// write that does not come from the owner path leaves an owner-locked field
// as it is and reports it as skipped: owner_locked. Default OFF = the write
// is byte-identical to before. `products` is lockable like any other column
// (an owner-asserted product list / its categories live in that one column).

/** Env flag (read at call time, "1" or "true" = on). Default OFF. */
export const OWNER_LOCK_ENFORCE_FLAG = "OWNER_LOCK_ENFORCE_WRITES";

export function ownerLockEnforcedForWrites(): boolean {
  const v = process.env[OWNER_LOCK_ENFORCE_FLAG];
  return v === "1" || v === "true";
}

/** AgentKnowledge property -> the curated_fields key (the DB column name). */
const LOCKABLE_FIELD_KEYS: Record<string, string> = {
  address: "address", postalCode: "postal_code", website: "website", phone: "phone", email: "email",
  openingHours: "opening_hours", products: "products", about: "about", specialties: "specialties",
  certifications: "certifications", paymentMethods: "payment_methods", deliveryOptions: "delivery_options",
  googleRating: "google_rating", googleReviewCount: "google_review_count", tripadvisorRating: "tripadvisor_rating",
  externalReviews: "external_reviews", externalLinks: "external_links", images: "images", seasonality: "seasonality",
  deliveryRadius: "delivery_radius", minOrderValue: "min_order_value",
};

/** A field a knowledge write left alone. */
export interface SkippedKnowledgeField {
  field: string;
  reason: "owner_locked";
}

/** Result of upsertKnowledge(): fields dropped from the write because of an owner lock. */
export interface UpsertKnowledgeResult {
  skipped: SkippedKnowledgeField[];
}

/** Options of upsertKnowledge(). */
export interface UpsertKnowledgeOptions {
  /** True only on the owner path (ownerUpdate()); it may change owner-locked fields. */
  ownerPath?: boolean;
  /**
   * Produktimport skive 3: with `ownerPath`, store each product's own
   * source/sourceUrl/fetchedAt/confirmedAt as given instead of stamping the
   * whole list owner_manual. Only the owner import publish uses it: it merges
   * the owner's selected owner_import products into the stored list, and the
   * products it did not touch must keep their provenance (an enrichment
   * product must not become owner_manual). Ignored off the owner path.
   */
  preStampedProducts?: boolean;
  /** T19a: store the list as given, without moving prices out of names (the other products must stay unchanged). */
  verbatimProducts?: boolean;
  /**
   * Apply the owner lock to this (non-owner) write even when
   * OWNER_LOCK_ENFORCE_WRITES is off — the owner auto-updates refresh
   * (dev-request 2026-11-01-rfb-hold-profilen-oppdatert: every write it makes
   * goes through the owner lock). Ignored on the owner path.
   */
  enforceOwnerLock?: boolean;
}

/**
 * The curated_fields keys (DB column names) an owner save has locked
 * (`by: "owner"`) — the same rule as upsertKnowledge's owner lock, for
 * columns it does not write (agents.description / agents.categories).
 * Unreadable text reads as "no locks", as upsertKnowledge does; a caller that
 * must fail closed checks the text itself.
 */
export function ownerLockedFieldKeys(curatedFieldsJson: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!curatedFieldsJson) return out;
  try {
    const parsed = JSON.parse(curatedFieldsJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [key, meta] of Object.entries(parsed as Record<string, unknown>)) {
      if (meta && typeof meta === "object" && (meta as { by?: unknown }).by === "owner") out.add(key);
    }
  } catch {
    // unreadable → no locks (same as parseCuratedFields)
  }
  return out;
}

// ─── Økologi: free text on public reads ───────────────────────────────────
// Every public read of a producer without a valid Debio status loses the
// sentences with an organic claim, whoever wrote them (organic-public.ts).
// Read-side only; the stored text is unchanged. The owner-written checks
// below serve the owner portal's notice (S3c) and the chat reply.

/** Parsed curated_fields says `about` is owner-written (`about.by === "owner"`). */
export function aboutIsOwnerWritten(curatedFields: unknown): boolean {
  return !!curatedFields && typeof curatedFields === "object" &&
    (curatedFields as { about?: { by?: unknown } | null }).about?.by === "owner";
}

/**
 * Is agent_knowledge.about owner-written (curated_fields.about.by ===
 * "owner")? Tolerant: unreadable JSON / no row = false.
 */
export function ownerWroteAbout(agentId: string): boolean {
  try {
    const row = getDb().prepare("SELECT curated_fields FROM agent_knowledge WHERE agent_id = ?").get(agentId) as { curated_fields?: string | null } | undefined;
    if (!row?.curated_fields) return false;
    return aboutIsOwnerWritten(JSON.parse(row.curated_fields));
  } catch {
    return false;
  }
}

/** The producer has a valid Debio status (debioStatusShown). Tolerant: no row / error = false. */
export function debioStatusShownFor(agentId: string): boolean {
  try {
    const db = getDb();
    const agent = db.prepare("SELECT id, debio_verified FROM agents WHERE id = ?").get(agentId) as { id?: unknown; debio_verified?: unknown } | undefined;
    return debioStatusShown(agent, db);
  } catch {
    return false;
  }
}

/**
 * `about` (agent_knowledge.about or a published translation of it) as a public
 * surface that does not read getAgentInfo may show it: without a valid Debio
 * status, no organic sentence («» when nothing is left).
 */
export function publicOwnerAboutText<T extends string | null | undefined>(agentId: string, about: T): T | string {
  if (!about) return about;
  // Decoded first: some callers read the table directly, and a claim written
  // with HTML codes («&#216;kologiske …») is the same claim.
  return publicAgentText(agentId, readableProse(about) as string);
}

export interface SeasonalProduct {
  product: string;      // "Jordbær", "Epler", "Honning"
  months: number[];     // [6,7,8] = June-August
  note?: string;        // "Selvplukk i juni"
}

export interface OpeningHour {
  day: string;       // "mon", "tue", etc. or "saturday" for markets
  open: string;      // "09:00"
  close: string;     // "17:00"
  note?: string;     // "Kun i sesong (juni-september)"
}

export interface ProductInfo {
  name: string;
  category: string;
  seasonal: boolean;
  months?: number[];  // [6,7,8,9] = June-September
  organic?: boolean;
  note?: string;
  price?: string;       // "275/kg", "150", "200 pr.sekk"
  priceUnit?: string;   // "kr"
  // Produktimport skive 2 (dev-request 2026-10-21-rfb-produktimport-fra-egen-
  // nettside): where the product came from and when. Optional; a product
  // without `source` is enrichment data, as every stored product was before.
  // Stamped by upsertKnowledge (owner path → owner_manual) and carried into
  // `products` by product-catalog-sync. None of it makes a product orderable:
  // that is products.availability_source alone (cart-service).
  source?: ProductSource;
  sourceUrl?: string;   // page the price was read from (import / auto-sync)
  fetchedAt?: string;   // ISO time the price was read from sourceUrl
  confirmedAt?: string; // ISO time the owner last saved/confirmed the product
  // dev-request 2026-11-25-cs-endringsforesporsel-kan-legge-til-varer: an
  // `owner_reported` product (the owner told customer service) carries the
  // change request it came with, «cs_change_request:<id>» (the request row
  // holds the sender), and the unit the owner gave, if any.
  reportedVia?: string;
  unit?: string;
  // dev-request 2026-11-21-rfb-produktimport-lagerstatus-og-fullstendighet,
  // point 2: the shop's variant names (≥ 2), shown on the product as
  // «Finnes i: …» (services/product-variants.ts). Set by the owner import
  // and recomputed by the weekly auto-sync; never separate products.
  variants?: string[];
  // T19a: ISO time the owner set this price in «Varer». The weekly website
  // update leaves the price and unit of such a product alone (auto-sync.ts).
  ownerPriceAt?: string;
  // T19b: the owner has set only the price (the product itself was scraped), so
  // the weekly website update does not count it as owner-confirmed.
  ownerPriceOnly?: true;
}

/**
 * Who stated a product: the owner (by hand, by import, by weekly sync), the
 * owner through customer service (`owner_reported`), or enrichment.
 */
export type ProductSource = "owner_manual" | "owner_import" | "owner_auto_sync" | "owner_reported" | "enrichment";
export const PRODUCT_SOURCES: readonly ProductSource[] = ["owner_manual", "owner_import", "owner_auto_sync", "owner_reported", "enrichment"];
/**
 * The owner-stated sources: a profile shows a date line for these. Not
 * `owner_reported`: that product was written by customer service on the
 * owner's word, so CS may still change it (cs-change-requests.ts), and it
 * has no owner confirmation date.
 */
export const OWNER_PRODUCT_SOURCES: readonly ProductSource[] = ["owner_manual", "owner_import", "owner_auto_sync"];
/** The owner told customer service (a CS change request added the product). */
export const OWNER_REPORTED_SOURCE = "owner_reported" as const;
/**
 * Every source that is the owner's word: the owner sources plus
 * `owner_reported`. The product catalog sync treats these as owner data
 * (a scraped price never replaces them).
 */
export const OWNER_STATED_SOURCES: readonly ProductSource[] = [...OWNER_PRODUCT_SOURCES, OWNER_REPORTED_SOURCE];
/** `reportedVia` of an owner_reported product: the change request it came with. */
export const CS_REPORTED_VIA_PREFIX = "cs_change_request:";
export function isCsReportedVia(v: unknown): v is string {
  return typeof v === "string" && v.length > CS_REPORTED_VIA_PREFIX.length && v.length <= 200 && v.startsWith(CS_REPORTED_VIA_PREFIX) && !/\s/.test(v);
}

/**
 * Stamps the provenance of a products list before it is stored (skive 2).
 * Owner path (PUT /agents/:id/knowledge with claim token or API key): every
 * product is `owner_manual` and confirmed now, unless it already carries
 * `owner_import`/`owner_auto_sync` (an imported product the owner sends back
 * keeps its source, URL and fetch date). Any other path cannot claim an owner
 * source or an owner confirmation: such a value becomes `enrichment` and
 * `confirmedAt` is dropped. A product with none of these fields is returned
 * as is, so enrichment writes store byte for byte what they did. The one
 * exception off the owner path is `owner_reported` with a CS change-request
 * `reportedVia` (the admin write customer service uses): it keeps its source.
 */
export function stampProductSources(products: ProductInfo[], ownerPath: boolean, nowIso: string): ProductInfo[] {
  return products.map((p) => {
    if (!p || typeof p !== "object") return p;
    if (ownerPath) {
      if (p.source === "owner_import" || p.source === "owner_auto_sync") return { ...p, confirmedAt: nowIso };
      // An owner_reported product the owner saves in the portal is now their own (owner_manual).
      const { sourceUrl: _u, fetchedAt: _f, reportedVia: _r, ...rest } = p;
      return { ...rest, source: "owner_manual", confirmedAt: nowIso };
    }
    // owner_reported (customer service wrote what the owner told it, on this
    // non-owner path) keeps its source, as long as it names the change
    // request it came with; it never carries an owner confirmation.
    if (p.source === OWNER_REPORTED_SOURCE && isCsReportedVia(p.reportedVia)) {
      if (p.confirmedAt === undefined) return p;
      const { confirmedAt: _c, ...rest } = p;
      return rest;
    }
    if (p.source === undefined && p.confirmedAt === undefined) return p;
    const { confirmedAt: _c, source, ...rest } = p;
    return source === undefined ? rest : { ...rest, source: "enrichment" };
  });
}

// ─── Shared product parsing utilities ─────────────────────
// Used by MCP, A2A, auto-response, and web routes to normalize product data.

/** Check if a product entry is a section header (e.g. "🐑 LAM", "📋 STYKNINGSDELER") */
export function isProductHeader(name: string): boolean {
  if (!name || name.length > 50) return false;
  const stripped = name.replace(/[\p{Emoji_Presentation}\p{Emoji}\uFE0F]/gu, "").trim();
  return /^[A-ZÆØÅÉ\s&]+$/.test(stripped) && stripped.length >= 2;
}

/** Check if a product entry should be skipped (dividers, out-of-stock notes, metadata) */
export function isProductNoise(name: string): boolean {
  if (!name) return true;
  if (/^[❌⸻─—\s]+$/.test(name)) return true;           // dividers
  if (/^❌\s/.test(name)) return true;                     // "❌ Tomt for ..."
  if (/^(Alle unntatt|Håndlaget med)/i.test(name)) return true; // notes
  if (/^Kr\s*\.?\s*\d/i.test(name) && !name.includes("–")) return true; // price-only lines like "Kr.1000"
  return false;
}

/**
 * A product's price field as text. Integration test 2026-10-17 (I-F): the
 * products column is DB JSON, and a price is stored as a number (150) as well
 * as text ("275/kg"); a number reached `.trim()` in parseProductPrice and
 * threw out of lokal_info and lokal_search. Text is returned as it is (the
 * callers trim it), a positive number as its digits, and anything else is no
 * price — 0 included, which the old `p.price || ""` read as no price too.
 */
export function productPriceText(price: unknown): string {
  if (typeof price === "string") return price;
  return typeof price === "number" && Number.isFinite(price) && price > 0 ? String(price) : "";
}

/** Parse price from a product name like "Lammelår – kr 275/kg" → { cleanName, price } */
export function parseProductPrice(p: ProductInfo): { cleanName: string; price: string | null; section: string | null } {
  // I-F: `p` is one entry of the products DB JSON, so each field is read by
  // its type: a name that is not text is no name, and the price goes through
  // productPriceText. Text values give exactly the result they gave before.
  const entry: Partial<Record<keyof ProductInfo, unknown>> = p && typeof p === "object" ? p : {};
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  const priceText = productPriceText(entry.price);

  // Section header?
  if (isProductHeader(name)) {
    const headerText = name.replace(/[\p{Emoji_Presentation}\p{Emoji}\uFE0F]/gu, "").trim();
    const subInfo = priceText && !/^\d/.test(priceText) ? priceText : null;
    return { cleanName: headerText, price: null, section: subInfo || headerText };
  }

  // Skip noise
  if (isProductNoise(name)) return { cleanName: name, price: null, section: null };

  // Use existing price field if it has a numeric value
  let price = priceText.trim();
  if (price && !/\d/.test(price)) price = ""; // non-numeric price field = descriptor, not price

  let cleanName = name;

  // Parse price from name: "Product – kr XXX/kg" or "Product – kr XXX"
  if (!price) {
    const m = name.match(/^(.+?)\s*[–\-—]\s*kr\.?\s*([\d,.\s]+(?:\/\w+)?)\s*$/i);
    if (m) { cleanName = m[1].trim(); price = `kr ${m[2].trim()}`; }
  }
  // "Product kr.XXX" (no dash)
  if (!price) {
    const m = name.match(/^(.+?)\s+kr\.?\s*([\d,.\s]+(?:\/\w+)?)\s*$/i);
    if (m) { cleanName = m[1].trim(); price = `kr ${m[2].trim()}`; }
  }

  return { cleanName, price: price || null, section: null };
}

export interface ExternalReview {
  source: string;
  text: string;
  rating?: number;
  date?: string;
}

export interface ExternalLink {
  label: string;      // "Facebook-gruppe", "Neste marked"
  url: string;        // Full URL
  type: string;       // "facebook", "info", "schedule", "website"
}

// ─── Structured response for buyer agents ───────────────────
// This is what a buyer agent gets when asking about a seller.
// Clean, parseable, honest about data provenance.

export interface AgentInfoResponse {
  agent: {
    id: string;
    name: string;
    role: string;
    city?: string;
    trustScore: number;
    isVerified: boolean;
    isClaimed: boolean;
    languages: string[];
    schemaVersion: string;
    agentVersion: number;
    /** PR-95: true iff matched against finnoko.debio.no/api/acm/companies */
    debioVerified: boolean;
  };
  knowledge: {
    address?: string;
    postalCode?: string;
    website?: string;
    phone?: string;
    email?: string;
    openingHours: OpeningHour[];
    products: ProductInfo[];
    about?: string;
    description?: string;
    specialties: string[];
    certifications: string[];
    paymentMethods: string[];
    deliveryOptions: string[];
    images: string[];
    seasonality: SeasonalProduct[];
    deliveryRadius?: number;
    minOrderValue?: number;
    /** Never a Google rating (S4-A1a, see getAgentInfo). */
    ratings?: {
      tripadvisor?: { score: number };
    };
    /** Only with getAgentInfo(id, { withGoogleRating: true }): the site's own pages. */
    googleRating?: number;
    googleReviewCount?: number;
  };
  meta: {
    dataSource: "auto" | "owner" | "hybrid";
    autoSources: string[];
    lastUpdated: string;
    disclaimer: string;
  };
}

// ─── Integration test 2026-10-17 (I-F): field shapes of getAgentInfo ──────
// The knowledge columns are JSON whose shape nothing enforces: a list stored
// as one string, null, numbers or objects among its entries, a product with
// no text name. getAgentInfo feeds lokal_info, lokal_search, the producer
// pages and GET /agents/:id/info, so it hands each field over in the shape
// its type declares: list-of-text fields go through textEntries, and the
// lists of records keep the entries a reader can use. Values that already
// have that shape come through unchanged, apart from trimmed text entries.
// The fields inside a product (price, category …) are typed where they are
// read, e.g. parseProductPrice.

/** The entries of a list of records a reader can use: objects, and text (a free-text entry). */
function recordEntries(value: unknown): unknown[] {
  return Array.isArray(value)
    ? value.filter((e) => typeof e === "string" || (e !== null && typeof e === "object" && !Array.isArray(e)))
    : [];
}

/**
 * products: text entries, and product objects with a text name, the field
 * every reader keys on. Exported for the readers that take the products
 * column from getKnowledge (the A2A agent.json, slice I-G).
 */
export function productEntries(value: unknown): ProductInfo[] {
  return recordEntries(value)
    .filter((e) => typeof e === "string" || typeof (e as { name?: unknown }).name === "string") as ProductInfo[];
}

/**
 * openingHours: an array (today's format), or free text such as
 * "Man–fre 10–17", which lokal_info, the producer page and the agent card
 * show as text (slice I-A). The declared type has no text variant, but those
 * readers check for it. Anything else is no opening hours.
 */
function openingHoursField(value: unknown): OpeningHour[] {
  if (typeof value === "string") return value.trim() ? (value as unknown as OpeningHour[]) : [];
  return recordEntries(value) as OpeningHour[];
}

/** A JSON object, or {} for anything else (text, a list, null). */
function plainObjectOrEmpty(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

// ─── Integration test 2026-10-17 (I-G): refused knowledge writes ──────────
// normalizeProducts threw a JavaScript TypeError on products stored as text
// (`products.map`), on a null product (`p.name`) and on a product whose name
// is not text (`.trim`), and PUT /agents/:id/knowledge answered 400 with that
// raw text. Those inputs, and only those, are now refused with a field error
// before anything is written; every value the write path accepted before is
// accepted and stored exactly as before.

/** A knowledge write refused because of one field: `field` is its path, e.g. "products[2].name". */
export class KnowledgeFieldError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = "KnowledgeFieldError";
  }
}

/** The products value a knowledge write cannot store, as a field error; null when it can. */
export function productsWriteError(products: unknown): KnowledgeFieldError | null {
  if (!Array.isArray(products)) {
    // A value with a length reached `.map`; any other value is passed on as before.
    if (!(products as { length?: unknown } | null | undefined)?.length) return null;
    return new KnowledgeFieldError("products", typeof products === "string"
      ? "products må være en liste med produkter, ikke tekst."
      : "products må være en liste med produkter.");
  }
  for (let i = 0; i < products.length; i++) {
    const p: unknown = products[i];
    if (p === null || p === undefined) {
      return new KnowledgeFieldError(`products[${i}]`, `products[${i}] må være et produkt, ikke null.`);
    }
    const name = typeof p === "object" ? (p as { name?: unknown }).name : undefined;
    if (name && typeof name !== "string") {
      return new KnowledgeFieldError(`products[${i}].name`, `products[${i}].name må være tekst.`);
    }
  }
  return null;
}

// ─── Claim rule: decision 11=A ───────────────────────────────────────────
// Daniel 2026-10-17 (daniel-responses/2026-10-17-live-del-a-gjort-og-
// beslutninger-1-11.md, decision 11), dev-request 2026-10-17-rfb-claim-
// verifisering-mot-kjent-kontakt. Before this rule the code went to whatever
// `email` the claimant typed, so anyone could become a farm's "owner", get
// the "Verifisert av eier" badge and change its contact fields.
//   1. The code goes ONLY to the farm's own e-mail (resolveFarmContactEmail).
//      The address the claimant types gets it only when it IS that address.
//   2. No farm e-mail, or the claimant says the listed one is wrong → the
//      claim waits in the admin queue (status 'pending_review'): no code, no
//      token, no badge, no write access until Daniel approves it.
//   3. The profile already has an owner (customerRuleSql) → always the admin
//      queue, also when the e-mail matches. The owner keeps token and access;
//      no claim row is deleted any more.
//   4. At most ONE code per profile per rolling 24 h, whoever asks. The same
//      claimant asking again while that code is valid gets the same claim
//      back (no new code); «Send koden på nytt» sends the same code once more
//      to the same address (dev-request 2026-11-01-rfb-kravflyt-tal-eiere-
//      fra-e-post, K1).
// Hardening A needs, now that guessing the code sent to the farm's inbox is
// the way in: a crypto code that lives 24 h (was Math.random(), 7 days), 5
// wrong tries expire the claim, verify is bound to the profile id, and a
// platform-wide hourly cap on code sends — one code per profile alone would
// still let the form mail hundreds of producers. The admin queue is bounded
// the same way, not by IP: a few open entries per profile and a platform-wide
// hourly cap on new entries, so the public form can neither grow agent_claims
// without limit nor bury real claims in Daniel's queue. The per-IP limit is
// rfbClaimRequestLimiter (middleware/security.ts).
export const CLAIM_CODE_VALID_HOURS = 24;
const CLAIM_TOKEN_VALID_MS = 30 * 24 * 60 * 60 * 1000;
/** RFC 5321's limit on an address; isSingleEmailAddress refuses longer. */
export const EMAIL_ADDRESS_MAX_LENGTH = 254;
// Defaults of claimLimits(); each is also the name of the env var that sets it.
/** Wrong codes per claim; the last one expires the claim. */
export const CLAIM_CODE_MAX_FAILED_ATTEMPTS = 5;
/** Rolling window in which one profile gets at most one code (rule 4). */
export const CLAIM_CODE_PROFILE_WINDOW_HOURS = 24;
/** Code sends across all profiles per rolling hour. */
export const CLAIM_CODE_SENDS_PER_HOUR_MAX = 10;
/** Open admin-queue entries per profile. */
export const CLAIM_REVIEW_OPEN_PER_PROFILE_MAX = 3;
/** New admin-queue entries across all profiles per rolling hour. */
export const CLAIM_REVIEW_INSERTS_PER_HOUR_MAX = 20;
/** Most entries GET /admin/agents/claim-review-queue returns (oldest first). */
export const CLAIM_REVIEW_QUEUE_LIST_MAX = 200;
/** K1: «Send koden på nytt» — the same code, to the same address, at most this
 *  many times per claim, no sooner than CLAIM_CODE_RESEND_MIN_MINUTES after the
 *  first send and only while the code is valid. Counted in the platform cap. */
export const CLAIM_CODE_MAX_RESENDS = 1;
export const CLAIM_CODE_RESEND_MIN_MINUTES = 10;
/** The magic_links id prefix of a claim-approval /eier login link (K5) — the
 *  same as OWNER_CLAIM_LINK_ID_PREFIX in routes/owner-portal.ts.
 *  verifyMagicLink ignores these rows. */
const CLAIM_APPROVAL_LINK_ID_PREFIX = "mlclaim_";

export interface ClaimLimits {
  maxFailedAttempts: number;
  profileWindowHours: number;
  codeSendsPerHourMax: number;
  reviewOpenPerProfileMax: number;
  reviewInsertsPerHourMax: number;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, dflt: number, min: number, max: number): number {
  const raw = String(env[name] ?? "").trim();
  if (!/^\d+$/.test(raw)) return dflt;
  return Math.min(max, Math.max(min, Number.parseInt(raw, 10)));
}

/**
 * The claim limits, read from env on every call (unset or junk → the
 * default). The two decision 11=A sets — one code per profile per 24 h and 5
 * wrong codes — are clamped so env can only make them stricter.
 */
export function claimLimits(env: NodeJS.ProcessEnv = process.env): ClaimLimits {
  return {
    maxFailedAttempts: intEnv(env, "CLAIM_CODE_MAX_FAILED_ATTEMPTS", CLAIM_CODE_MAX_FAILED_ATTEMPTS, 1, CLAIM_CODE_MAX_FAILED_ATTEMPTS),
    profileWindowHours: intEnv(env, "CLAIM_CODE_PROFILE_WINDOW_HOURS", CLAIM_CODE_PROFILE_WINDOW_HOURS, CLAIM_CODE_PROFILE_WINDOW_HOURS, 7 * 24),
    codeSendsPerHourMax: intEnv(env, "CLAIM_CODE_SENDS_PER_HOUR_MAX", CLAIM_CODE_SENDS_PER_HOUR_MAX, 1, 100),
    reviewOpenPerProfileMax: intEnv(env, "CLAIM_REVIEW_OPEN_PER_PROFILE_MAX", CLAIM_REVIEW_OPEN_PER_PROFILE_MAX, 1, 20),
    reviewInsertsPerHourMax: intEnv(env, "CLAIM_REVIEW_INSERTS_PER_HOUR_MAX", CLAIM_REVIEW_INSERTS_PER_HOUR_MAX, 1, 200),
  };
}

/** Why a claim waits in the admin queue (agent_claims.review_reason). */
export type ClaimReviewReason = "no_known_email" | "listed_email_wrong" | "has_owner" | "shared_address";

/** Slice 1b (shared address, "delt adresse"): at most this many candidate
 *  profiles per source are re-checked by isSharedKnownEmail. Two confirmed
 *  hits already decide it, so the cap only bounds the work. */
const SHARED_EMAIL_CANDIDATES_MAX = 25;
/** SQL counterpart of normalizeEmail's trim for the shared-address lookup:
 *  SQLite's TRIM() strips only spaces, JS trim() also strips tab, LF, CR and
 *  no-break space. A constant SQL expression, never user input. */
const EMAIL_TRIM_CHARS = "char(32, 9, 10, 13, 160)";

/** Which limit refused a request: a code send (rule 4 / the platform cap) or
 *  a new admin-queue entry (per profile / the platform cap). */
export type ClaimRateLimitScope = "profile" | "platform" | "review_profile" | "review_platform";

/** Which rule sent a code: rule 1 (the farm's own e-mail) or the domain
 *  rule's P1/P2 (the claimant's own address; claim-domain-rule.ts). */
export type ClaimCodeRoute = "farm_email" | "domain_match_independent" | "domain_code_sent";

/** What the claim domain rule (claim-domain-rule.ts) makes of a claim:
 *  the recommendation for a queue row, and whether P1 applies or P2 could
 *  (P2 still needs the HTTPS probe). */
export interface ClaimDomainAssessment {
  recommendation: ClaimRecommendation;
  route: "p1" | "p2_candidate" | null;
  /** The claimant's e-mail domain, normalized (null: invalid). */
  domain: string | null;
}

export type ClaimRequestResult =
  | { kind: "code_sent"; claimId: string; verificationCode: string; recipient: string; via: ClaimCodeRoute; expiresAt: string; resendAvailableAt: string | null }
  /** K1: the same claimant's code is still valid — that claim, nothing sent.
   *  `resendAvailableAt` is null once the one resend is used. */
  | { kind: "code_already_sent"; claimId: string; recipient: string; via: ClaimCodeRoute; expiresAt: string; resendAvailableAt: string | null }
  /** `created` is false when the claimant's own open entry is returned. */
  | { kind: "queued"; claimId: string; reason: ClaimReviewReason; created: boolean }
  /** For scope "profile" (rule 4): when a new code can be sent, and which rule
   *  sent the code that holds the slot. */
  | { kind: "rate_limited"; scope: ClaimRateLimitScope; retryAt?: string; via?: ClaimCodeRoute }
  /** The address is this profile's owner's own: log in by e-mail instead. */
  | { kind: "already_owner" };

/** Why «Send koden på nytt» is refused (K1). `not_allowed`: the address the
 *  code went to is no longer the one the rules would send to today (the
 *  profile got an owner, its address changed or is shared), so nothing is
 *  sent to it. */
/** Slice C1: the profile just before grantClaimOwnership, stored as JSON in
 *  agent_claims.pre_grant_state and restored by revokeClaimOwnership. */
export interface ClaimPreGrantState {
  v: 1;
  is_verified: number | null;
  claimed_at: string | null;
  claimed_via: string | null;
  has_knowledge: boolean;
  data_source: string | null;
}

/** How a revoke left the profile (revokeClaimOwnership). */
export type ClaimRevokeRestored = "snapshot" | "partial_no_snapshot" | "kept_other_owner";

/** The stored snapshot, or null when absent or not in the expected shape. */
export function parseClaimPreGrantState(raw: string | null | undefined): ClaimPreGrantState | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (!o || typeof o !== "object" || o.v !== 1) return null;
    const numOrNull = (x: unknown): number | null => (typeof x === "number" ? x : null);
    const strOrNull = (x: unknown): string | null => (typeof x === "string" ? x : null);
    return {
      v: 1,
      is_verified: numOrNull(o.is_verified),
      claimed_at: strOrNull(o.claimed_at),
      claimed_via: strOrNull(o.claimed_via),
      has_knowledge: o.has_knowledge === true,
      data_source: strOrNull(o.data_source),
    };
  } catch {
    return null;
  }
}

export type ClaimResendRefusal =
  | "not_found" | "verified" | "pending_review" | "closed" | "expired"
  | "already_resent" | "too_early" | "platform" | "not_allowed";

export type ClaimResendResult =
  | { kind: "resend"; claimId: string; verificationCode: string; recipient: string; via: ClaimCodeRoute; expiresAt: string }
  | { kind: "refused"; reason: ClaimResendRefusal; retryAt?: string };

/** What verifyClaim answers besides success: the claim's state, so the page
 *  knows whether to keep the code field (K1/K3). */
export type ClaimVerifyStatus =
  | "not_found" | "verified" | "pending_review" | "expired" | "rejected" | "superseded" | "invalid_code" | "revoked";

const NB_MONTHS = ["januar", "februar", "mars", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "desember"];

/**
 * A time for a Norwegian claim message, on the Oslo clock: «i dag kl. 14:05»,
 * «i morgen kl. 09:30», else «3. november kl. 14:05» (K1/K3). «I morgen» is
 * the next Oslo calendar date — not now + 24 h, which lands on the wrong day
 * around a DST change (a 23- or 25-hour day).
 */
export function formatClaimTime(at: Date, now: Date = new Date()): string {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Oslo", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const parts = (d: Date) => {
    const p = fmt.formatToParts(d);
    const get = (type: string): number => Number(p.find((x) => x.type === type)?.value ?? NaN);
    return { year: get("year"), month: get("month"), day: get("day"), time: `${String(get("hour")).padStart(2, "0")}:${String(get("minute")).padStart(2, "0")}` };
  };
  const dateKey = (y: number, m: number, d: number) => `${y}-${m}-${d}`;
  const a = parts(at);
  const n = parts(now);
  // Calendar arithmetic on the Oslo date itself (UTC only as a calendar).
  const next = new Date(Date.UTC(n.year, n.month - 1, n.day + 1));
  const key = dateKey(a.year, a.month, a.day);
  if (key === dateKey(n.year, n.month, n.day)) return `i dag kl. ${a.time}`;
  if (key === dateKey(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate())) return `i morgen kl. ${a.time}`;
  return `${a.day}. ${NB_MONTHS[a.month - 1]} kl. ${a.time}`;
}

/** An agent_claims time (ISO from JS, or SQLite's "YYYY-MM-DD HH:MM:SS" UTC)
 *  in ms; NaN when it does not parse. */
function claimTimeMs(value: unknown): number {
  const s = typeof value === "string" ? value.trim() : "";
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(" ", "T")}Z` : s);
}

/** Which rule sent a code, from the row's `recommendation` (set only by the
 *  domain rule's P1/P2; NULL = rule 1, the farm's own address). */
function claimCodeRouteOf(recommendation: unknown): ClaimCodeRoute {
  return recommendation === "domain_match_independent" || recommendation === "domain_code_sent" ? recommendation : "farm_email";
}

/** When «Send koden på nytt» opens for a code row, or null once it is used. */
function claimResendAvailableAt(row: { created_at: unknown; resend_count?: unknown }): string | null {
  if (Number(row.resend_count ?? 0) >= CLAIM_CODE_MAX_RESENDS) return null;
  const sentAt = claimTimeMs(row.created_at);
  return Number.isFinite(sentAt) ? new Date(sentAt + CLAIM_CODE_RESEND_MIN_MINUTES * 60_000).toISOString() : null;
}

export interface ClaimReviewEntry {
  /** "claim": a queued claim (pending_review). "badge_review" (slice 6): a
   *  verified owner whose «Verifisert» badge was withheld (P2 / free-mail
   *  rule 1); approving it only sets the badge. */
  kind: "claim" | "badge_review";
  /** Only on a badge_review entry: «Manuell vurdering av merket». */
  label?: string;
  claim_id: string;
  agent_id: string;
  agent_name: string | null;
  /** The profile's listed contact e-mail now (public). */
  listed_email: string | null;
  claimant_name: string;
  claimant_email: string;
  claimant_phone: string | null;
  reason: ClaimReviewReason | typeof BADGE_REVIEW_REASON;
  /** The claim domain rule's advice (claim-domain-rule.ts); null on rows
   *  queued before the rule existed. */
  recommendation: ClaimRecommendation | null;
  /** Set only when the claimant entered the right code sent to this farm address
   *  and the claim was queued because the profile got an owner meanwhile. */
  proven_email: string | null;
  /** 1 when the profile has an owner now (customer rule). */
  has_owner: number;
  source: string | null;
  created_at: string;
  /** The stored owner-claim auto-assessment (claim-assessment.ts, record-only),
   *  or null when none was made (flag off, or a row from before it). */
  assessment: ClaimAssessment | null;
}

/** A log-safe kind for an assessment error (code or name, never the message). */
function claimAssessmentErrorKind(err: unknown): string {
  if (err instanceof Error && err.message === "assessment timeout") return "timeout";
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  return err instanceof Error && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "error";
}

/** How a queued claim was approved: by Daniel from the admin queue, or
 *  automatically on a green claim assessment (eierkrav B2b-1). */
export type ClaimApprovalVia = "admin_approval" | "auto_assessment";

/** The stored claim_assessment JSON, parsed; null when absent or unreadable. */
export function parseStoredClaimAssessment(raw: string | null | undefined): ClaimAssessment | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as ClaimAssessment) : null;
  } catch {
    return null;
  }
}

/** One plausible address and nothing else (a listed field can hold two
 *  addresses or prose). A shape check, not RFC validation: delivery is what
 *  proves an address. Linear on any input: the length is checked first, and
 *  the domain labels exclude the dot, so each character has one place in the
 *  pattern (a domain class that also took '.' backtracked quadratically —
 *  "a@" + "."×200k held the event loop for ~24 s). */
export function isSingleEmailAddress(value: string): boolean {
  return value.length <= EMAIL_ADDRESS_MAX_LENGTH &&
    /^[^\s@,;:<>()]+@[^\s@,;:<>().]+(?:\.[^\s@,;:<>().]+)+$/.test(value);
}

/** Constant-time compare of the stored code with the one entered. */
function claimCodeMatches(stored: unknown, entered: unknown): boolean {
  const given = typeof entered === "number" ? String(entered) : entered;
  if (typeof stored !== "string" || typeof given !== "string") return false;
  const a = Buffer.from(stored);
  const b = Buffer.from(given.trim());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Which part of the owner-claim sibling rule found a sibling. */
export type ClaimSiblingMatchKind = "org_nr" | "phone" | "address";

/** The profile facts the owner-claim sibling rule reads (agents + agent_knowledge). */
export interface ClaimSiblingSourceRow {
  org_nr: string | null;
  tags: string | null;
  phone: string | null;
  address: string | null;
  postal_code: string | null;
}

/**
 * Owner-claim sibling rule (eierkrav; dev-request 2026-10-30-rfb-eierkrav-
 * automatisk-vurdering-og-ettklikk): other RFB profiles with the same org.nr
 * (column or `org_nr:` tag), the same normalized phone, or the same lowercased
 * street address + postal code. ONE definition, shared by the claim
 * assessment (gatherClaimAssessmentInput) and POST /admin/agents/claim-merge-
 * approve (knowledgeService.findClaimSiblingIds), so the two cannot drift.
 * Returns the profile's normalized org.nr (the assessment reports it) and the
 * sibling ids in discovery order (org.nr, phone, address). `matchKinds` holds,
 * per sibling id, the FIRST kind that found it (same order); additive, the
 * existing callers read only orgNr + siblingIds.
 */
export function claimSiblingsForRow(
  db: ReturnType<typeof getDb>,
  agentId: string,
  row: ClaimSiblingSourceRow,
): { orgNr: string | null; siblingIds: Set<string>; matchKinds: Map<string, ClaimSiblingMatchKind> } {
  let orgNr = normalizeOrgNr(row.org_nr);
  if (!orgNr && row.tags) {
    const m = String(row.tags).match(/org_nr:(\d{9})(?!\d)/);
    if (m) orgNr = m[1]!;
  }
  const phoneDigits = normalizePhoneDigits(row.phone);
  const addr = typeof row.address === "string" && /\d/.test(row.address) && row.address.trim().length >= 6
    ? row.address.trim().toLowerCase().replace(/\s+/g, " ") : null;

  // Siblings: other RFB profiles with the same org.nr, phone or street address + postal code.
  const siblingIds = new Set<string>();
  const matchKinds = new Map<string, ClaimSiblingMatchKind>();
  const found = (id: string, kind: ClaimSiblingMatchKind): void => {
    siblingIds.add(id);
    if (!matchKinds.has(id)) matchKinds.set(id, kind);
  };
  const rfb = "COALESCE(a.vertical_id, 'rfb') = 'rfb'";
  if (orgNr) {
    for (const r of db.prepare(`SELECT a.id FROM agents a WHERE a.id <> ? AND ${rfb} AND (a.org_nr = ? OR a.tags LIKE ?) LIMIT 20`)
      .all(agentId, orgNr, `%org_nr:${orgNr}%`) as Array<{ id: string }>) found(r.id, "org_nr");
  }
  if (phoneDigits) {
    for (const r of db.prepare(
      `SELECT k.agent_id AS id, k.phone FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
        WHERE k.agent_id <> ? AND ${rfb}
          AND REPLACE(REPLACE(REPLACE(REPLACE(k.phone, ' ', ''), '-', ''), '.', ''), char(160), '') LIKE ? LIMIT 50`
    ).all(agentId, `%${phoneDigits}`) as Array<{ id: string; phone: string }>) {
      if (normalizePhoneDigits(r.phone) === phoneDigits) found(r.id, "phone");
    }
  }
  if (addr) {
    for (const r of db.prepare(
      `SELECT k.agent_id AS id FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
        WHERE k.agent_id <> ? AND ${rfb} AND LOWER(TRIM(k.address)) = ? AND COALESCE(k.postal_code, '') = ? LIMIT 20`
    ).all(agentId, addr, String(row.postal_code ?? "")) as Array<{ id: string }>) found(r.id, "address");
  }
  return { orgNr, siblingIds, matchKinds };
}

/**
 * G7 discovery-dedup D3 (POST /admin/agents/register, behind
 * REGISTER_SIBLING_DEDUP_ENABLED): the sibling rule above applied to a
 * candidate that has no row yet (agentId "" — no agent has an empty id, so
 * nothing is excluded). First hit wins in kind order org_nr → phone →
 * address; within that kind the lexicographically smallest agent id is
 * returned, so the answer does not depend on SQLite row order. Reads only.
 */
export function findRegisterSiblingMatch(
  db: ReturnType<typeof getDb>,
  candidate: { org_nr?: unknown; phone?: unknown; address?: unknown; postal_code?: unknown },
): { existingId: string; match: ClaimSiblingMatchKind } | null {
  // D3-N1/N4: org_nr / postal_code / phone may arrive as JSON numbers
  // (123456789, 3570); a finite number is read as its decimal string, a
  // string as-is, anything else as absent.
  const str = (v: unknown): string | null =>
    typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null;
  const { matchKinds } = claimSiblingsForRow(db, "", {
    org_nr: str(candidate.org_nr),
    tags: null,
    phone: str(candidate.phone),
    address: str(candidate.address),
    postal_code: str(candidate.postal_code),
  });
  for (const kind of ["org_nr", "phone", "address"] as const) {
    const ids = [...matchKinds].filter(([, k]) => k === kind).map(([id]) => id).sort();
    if (ids.length) return { existingId: ids[0]!, match: kind };
  }
  return null;
}

/**
 * Slice A4-R: the contact fields hidden for each of `agentIds` (see
 * rfb-places-display.ts), in one query, for surfaces that do not read
 * getAgentInfo(). A profile with nothing hidden is not in the map. Switch off:
 * an empty map and no query.
 */
export function rfbPlacesHiddenFieldsOf(agentIds: readonly string[], db: any = getDb()): Map<string, ReadonlySet<PlacesDisplayField>> {
  const out = new Map<string, ReadonlySet<PlacesDisplayField>>();
  if (agentIds.length === 0 || !rfbPlacesDisplayEnabled()) return out;
  const rows = db
    .prepare(`SELECT agent_id, ${RFB_PLACES_COLUMNS} FROM agent_knowledge WHERE agent_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify([...new Set(agentIds)])) as Array<RfbPlacesRow & { agent_id: string }>;
  for (const row of rows) {
    const hidden = rfbPlacesHiddenFields(row);
    if (hidden.size > 0) out.set(row.agent_id, hidden);
  }
  return out;
}

/** A season row of a producer without a valid Debio status (a copy). */
export function publicSeason<T extends SeasonalProduct>(season: T, agentName: string): T {
  // A stored entry may be plain text (the product), not an object.
  if (typeof season === "string") return publicProductName(season, [agentName]) as unknown as T;
  const out = { ...season };
  if (typeof out.product === "string") out.product = publicProductName(out.product, [agentName]);
  if (typeof out.note === "string") out.note = dropOrganicSentences(out.note, [agentName]);
  return out;
}

class KnowledgeService {

  // ─── Get knowledge for an agent ──────────────────────────
  // Integration test 2026-10-17 (I-F): a JSON column that does not parse is
  // read as empty and logged (jsonColumn), so one bad row no longer throws out
  // of lokal_info, a whole lokal_search answer or llms-full.txt.
  // As stored: a public surface reads getPublicKnowledge() or getAgentInfo().
  getKnowledge(agentId: string): AgentKnowledge | null {
    return this.readableKnowledge(this.selectKnowledgeRow(agentId));
  }

  /**
   * getKnowledge() for a public surface: without an address, phone, website or
   * opening hours that only Google Places gives, or that are marked wrong
   * (slice A4-R, rfb-places-display.ts). Never write the result back.
   * `keepAddress`: the address as stored (the buyer's order, producerContact
   * in cart-service.ts). Switch off: the same as getKnowledge().
   */
  getPublicKnowledge(agentId: string, opts: { keepAddress?: boolean } = {}): AgentKnowledge | null {
    if (!rfbPlacesDisplayEnabled()) return this.getKnowledge(agentId);
    const row = this.selectKnowledgeRow(agentId, ", field_provenance, verification_review_reason");
    const knowledge = this.readableKnowledge(row);
    if (!knowledge) return null;
    const shown = shownRfbKnowledge(knowledge, row);
    return opts.keepAddress ? { ...shown, address: knowledge.address } : shown;
  }

  private readableKnowledge(row: any): AgentKnowledge | null {
    if (!row) return null;
    // HTML codes a scrape left in the stored about are decoded for every
    // reader (A2A card, llms-full.txt, page cards …). Read-side only, and not
    // in rowToKnowledge: upsertKnowledge merges from that one and writes the
    // result back, and a write that does not touch about must leave it as it is.
    const knowledge = this.rowToKnowledge(row, "lenient");
    knowledge.about = readableProse(knowledge.about);
    return knowledge;
  }

  private selectKnowledgeRow(agentId: string, moreColumns = ""): any {
    return getDb().prepare(`SELECT agent_id, address, postal_code, website, phone, email,
      opening_hours, products, about, specialties, certifications, payment_methods,
      delivery_options, google_rating, google_review_count, tripadvisor_rating,
      external_reviews, external_links, images, seasonality, delivery_radius, min_order_value,
      data_source, auto_sources, last_enriched_at,
      owner_updated_at, preferences, curated_fields${moreColumns} FROM agent_knowledge WHERE agent_id = ?`).get(agentId);
  }

  // ─── Get structured info response for buyer agents ────────
  // This is the main endpoint buyers use: "tell me about this seller"
  //
  // dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-
  // treffvakt (S4-A1a): A2A agent/info, GET /agents/:id/info, the MCP resource
  // lokal://producers/{id} and the knowledge PUT hand this object on as it
  // is, so it carries no Google rating. Google's Places terms call passing a
  // stored rating on "reshare" (protocols/juridisk-sjekk-google-ratinger-
  // 2026-10-17.md §4.2). Only the site's own pages ask for it with
  // withGoogleRating, and RATING_DISPLAY_MODE (structured-data-policy.ts)
  // decides whether they show it.
  //
  // Slice A4-R (same dev-request): the contact fields are getPublicKnowledge's.
  // `storedContact` gives them as stored, for the owner's own read (ownerView
  // implies it) and for admin; `orderAddress` only the address, for an order.
  getAgentInfo(agentId: string, opts: { withGoogleRating?: boolean; ownerView?: boolean; debioSwitchOff?: boolean; storedContact?: boolean; orderAddress?: boolean } = {}): AgentInfoResponse | null {
    const db = getDb();
    const agent = db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId) as any;
    if (!agent) return null;

    const knowledge = opts.ownerView || opts.storedContact
      ? this.getKnowledge(agentId)
      : this.getPublicKnowledge(agentId, { keepAddress: opts.orderAddress });
    const isClaimed = this.isAgentClaimed(agentId);

    const dataSource = knowledge?.dataSource || "auto";
    const lastUpdated = knowledge?.ownerUpdatedAt || knowledge?.lastEnrichedAt || agent.created_at;

    // PR-95: debio_verified is set by the daily finnoko.debio.no sync
    // service. Older databases pre-migration may not have the column —
    // treat absence/NULL as 0.
    // Økologi S1: a register-checked status counts only for «okologisk» with
    // a valid certificate while the register sync is fresh (≤ 7 days).
    // `debioSwitchOff`: the owner's auto.debio is off (profile page) — no
    // organic display at all, own claims included.
    const debioVerified = !opts.debioSwitchOff && debioStatusShown(agent, db);
    // Økologi S0: without a valid Debio status no organic claim reaches a
    // public reader — organic words out of certifications/specialties,
    // products[].organic read as false (organic-claims.ts). Read-side only;
    // the stored row is unchanged. `ownerView`: the owner's own /selger editor
    // (X-Claim-Token for this agent) reads the stored lists unchanged, so a
    // save from there never drops what the public view filters.
    const filterOrganic = !debioVerified && !opts.ownerView;
    // Free text (about, description, product names/notes, season notes): no
    // organic claim either, whoever wrote it. Sentences are dropped whole.
    const publicText = (text: string) => (filterOrganic ? dropOrganicSentences(text, [agent.name]) : text);
    const storedProducts = productEntries(knowledge?.products);

    return {
      agent: {
        id: agent.id,
        name: agent.name,
        role: agent.role,
        city: agent.city,
        trustScore: agent.trust_score,
        isVerified: agent.is_verified === 1,
        isClaimed,
        languages: textEntries(this.jsonColumn(agentId, "agents.languages", agent.languages, ["no"], "lenient")),
        schemaVersion: agent.schema_version || "urn:a2a:1.0",
        agentVersion: agent.agent_version || 1,
        debioVerified,
      },
      knowledge: {
        address: knowledge?.address,
        postalCode: knowledge?.postalCode,
        website: knowledge?.website,
        // wrong_contact_rate guardrail: this feeds the public buyer-facing
        // "tell me about this seller" endpoint — never return an invalid phone.
        phone: isDisplayablePhone(knowledge?.phone) ? knowledge?.phone : undefined,
        email: knowledge?.email,
        // I-F: each JSON field in the shape its type declares — see
        // openingHoursField and the helpers above the class.
        openingHours: openingHoursField(knowledge?.openingHours),
        products: filterOrganic ? publicOrganicProducts(storedProducts, [agent.name]) : storedProducts,
        // dev-request 2026-07-04-rfb-datakvalitet item 1 (description
        // sanitizer, render-guard-only slice): mirrors the isDisplayablePhone
        // guard above — this feeds the public buyer-facing "tell me about
        // this seller" endpoints (GET /agents/:id/info, MCP lokal_info),
        // so scraped nav/boilerplate junk (e.g. "Skip to content ... Meny")
        // must never be returned as if it were a real description/about text.
        about: publicText(this.guardedDescriptionField(agentId, agent.name, "knowledge.about", knowledge?.about)),
        description: publicText(this.guardedDescriptionField(agentId, agent.name, "agent.description", agent.description)),
        specialties: filterOrganic ? stripOrganicEntries(textEntries(knowledge?.specialties)) : textEntries(knowledge?.specialties),
        // PR-95: rewrite certifications to reflect debio_verified flag.
        certifications: opts.ownerView ? textEntries(knowledge?.certifications) : relabelCertifications(knowledge?.certifications, debioVerified),
        paymentMethods: textEntries(knowledge?.paymentMethods),
        deliveryOptions: textEntries(knowledge?.deliveryOptions),
        images: textEntries(knowledge?.images),
        seasonality: (recordEntries(knowledge?.seasonality) as SeasonalProduct[]).map((s) => (filterOrganic ? publicSeason(s, agent.name) : s)),
        deliveryRadius: knowledge?.deliveryRadius,
        minOrderValue: knowledge?.minOrderValue,
        ratings: this.buildRatings(knowledge),
        ...(opts.withGoogleRating
          ? { googleRating: knowledge?.googleRating, googleReviewCount: knowledge?.googleReviewCount }
          : {}),
      },
      meta: {
        dataSource,
        autoSources: textEntries(knowledge?.autoSources),
        lastUpdated,
        disclaimer: dataSource === "owner"
          ? "Denne informasjonen er verifisert av eieren."
          : "Denne informasjonen er basert på offentlig tilgjengelige kilder og kan være utdatert. Kontakt selger direkte for oppdatert informasjon.",
      },
    };
  }

  // Render-time junk guard for getAgentInfo's `about`/`description` fields
  // (dev-request 2026-07-04-rfb-datakvalitet item 1). Returns the raw text
  // unchanged when it passes the heuristic; returns "" and logs a low-noise
  // diagnostic when it doesn't — never a silent catch-and-null, same
  // convention as every other suppression path in this codebase.
  private guardedDescriptionField(agentId: string, agentName: string, fieldLabel: string, raw: string | null | undefined): string {
    const value = readableProse(raw) || "";
    if (value && isJunkDescription(value)) {
      console.log(`[description-guard] suppressed junk ${fieldLabel} (getAgentInfo) for ${agentId} (${agentName})`);
      return "";
    }
    // Strip an enrichment routine's own working note appended to real prose
    // (Daniel 2026-09-03) — the note goes, the producer's prose stays. A
    // note-ONLY value never reaches here: isJunkDescription above reports it.
    return normalizeProse(value);
  }

  // ─── Normalize products before storage ─────────────────
  // Extracts prices embedded in product names and moves them to the price field.
  // This handles data from sellers who paste AI-extracted product lists.
  private normalizeProducts(products: ProductInfo[]): ProductInfo[] {
    if (!products?.length) return products;
    // I-G: what the map below cannot read is refused with a field error
    // (productsWriteError) instead of a TypeError, before anything is written.
    const fieldError = productsWriteError(products);
    if (fieldError) throw fieldError;
    return products.map(p => {
      const name = (p.name || "").trim();
      if (!name) return p;
      // Skip if price field already has a numeric value
      if (p.price && /\d/.test(p.price)) return p;
      // Skip section headers and noise
      if (isProductHeader(name) || isProductNoise(name)) return p;

      const { cleanName, price } = parseProductPrice(p);
      if (price && cleanName !== name) {
        return { ...p, name: cleanName, price, priceUnit: p.priceUnit || "kr" };
      }
      return p;
    });
  }

  // ─── Set/update knowledge (used by enrichment + owner) ────
  upsertKnowledge(agentId: string, data: Partial<AgentKnowledge>, opts: UpsertKnowledgeOptions = {}): UpsertKnowledgeResult {
    const db = getDb();
    const skipped: SkippedKnowledgeField[] = [];
    // I-F: the merge base is read strictly. The merge below writes every
    // column back, so a lenient read would replace a column that does not
    // parse with its empty value. Such a row still fails the write, as
    // before — this change repairs no data.
    const existingRow = this.selectKnowledgeRow(agentId);
    const existing = existingRow ? this.rowToKnowledge(existingRow, "strict") : null;
    const now = new Date().toISOString();

    // Owner lock (OWNER_LOCK_ENFORCE_WRITES, default off — or forced for this
    // write by opts.enforceOwnerLock): drop owner-locked fields from a
    // non-owner write before anything below sees them.
    if (existingRow && !opts.ownerPath && (opts.enforceOwnerLock || ownerLockEnforcedForWrites())) {
      const locks = this.parseCuratedFields((existingRow as { curated_fields?: string | null }).curated_fields);
      const kept: Partial<AgentKnowledge> = { ...data };
      for (const [prop, key] of Object.entries(LOCKABLE_FIELD_KEYS)) {
        if ((data as Record<string, unknown>)[prop] === undefined) continue;
        if (locks[key]?.by === "owner") {
          delete (kept as Record<string, unknown>)[prop];
          skipped.push({ field: key, reason: "owner_locked" });
        }
      }
      data = kept;
    }

    // Write-time contact guard (dev-request 2026-07-28-rfb-kontaktekstraksjon-orgnr-som-telefon,
    // slice 1). Validate the INCOMING `data` before it participates in either
    // the INSERT or the UPDATE/merge branch below — so a rejected/cleaned
    // value never gets merged in ahead of `existing`'s good value. Only
    // guards NEW incoming data; `existing` is never touched here.
    if (data.phone) {
      const agentRow = db.prepare("SELECT org_nr FROM agents WHERE id = ?").get(agentId) as { org_nr?: string } | undefined;
      const validatedPhone = validatePhoneForWrite(data.phone, agentRow?.org_nr ?? null);
      if (validatedPhone === null) {
        console.log(`[contact-write-guard] agent ${agentId}: rejected phone write, field left blank`);
      }
      data = { ...data, phone: validatedPhone ?? undefined };
    }
    if (data.address) {
      // dev-request 2026-08-10-verifier-portkjede-og-provenansrydding (slice
      // D): strip a LEADING label/company-name-box run first (e.g. "Kontakt
      // Oceanfood AS ..."), then the existing trailing-label strip — the two
      // are independent (a value could in principle carry both) and neither
      // depends on the other's output shape.
      data = { ...data, address: stripTrailingContactLabel(stripLeadingContactLabel(data.address)) ?? undefined };
    }

    // HTML codes in an incoming about («G&#229;rd») are decoded before it is
    // stored. Only the incoming text: a stored one is never rewritten here.
    if (typeof data.about === "string") data = { ...data, about: storableProse(data.about) };

    // Normalize products: extract prices from name field before storage
    if (data.products?.length) {
      if (!opts.verbatimProducts) data = { ...data, products: this.normalizeProducts(data.products) };
      // Skive 2: owner_manual on the owner path; no owner claim from any other.
      if (!(opts.ownerPath && opts.preStampedProducts)) {
        data = { ...data, products: stampProductSources(data.products!, !!opts.ownerPath, now) };
      }
    }

    if (!existing) {
      db.prepare(`
        INSERT INTO agent_knowledge (
          agent_id, address, postal_code, website, phone, email,
          opening_hours, products, about, specialties, certifications,
          payment_methods, delivery_options, google_rating, google_review_count,
          tripadvisor_rating, external_reviews, external_links, images,
          seasonality, delivery_radius, min_order_value,
          data_source, auto_sources, last_enriched_at, preferences,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        agentId,
        data.address || null,
        data.postalCode || null,
        data.website || null,
        data.phone || null,
        data.email || null,
        JSON.stringify(data.openingHours || []),
        JSON.stringify(data.products || []),
        data.about || null,
        JSON.stringify(data.specialties || []),
        JSON.stringify(data.certifications || []),
        JSON.stringify(data.paymentMethods || []),
        JSON.stringify(data.deliveryOptions || []),
        data.googleRating || null,
        data.googleReviewCount || null,
        data.tripadvisorRating || null,
        JSON.stringify(data.externalReviews || []),
        JSON.stringify(data.externalLinks || []),
        JSON.stringify(data.images || []),
        JSON.stringify(data.seasonality || []),
        data.deliveryRadius || null,
        data.minOrderValue || null,
        data.dataSource || "auto",
        JSON.stringify(data.autoSources || []),
        now,
        JSON.stringify(data.preferences || {}),
        now, now,
      );
    } else {
      // Merge: owner data takes precedence over auto data
      const merged = this.mergeKnowledge(existing, data);
      const isOwnerUpdate = data.dataSource === "owner";

      db.prepare(`
        UPDATE agent_knowledge SET
          address = ?, postal_code = ?, website = ?, phone = ?, email = ?,
          opening_hours = ?, products = ?, about = ?, specialties = ?,
          certifications = ?, payment_methods = ?, delivery_options = ?,
          google_rating = ?, google_review_count = ?, tripadvisor_rating = ?,
          external_reviews = ?, external_links = ?, images = ?,
          seasonality = ?, delivery_radius = ?, min_order_value = ?,
          data_source = ?,
          auto_sources = ?,
          last_enriched_at = CASE WHEN ? = 'auto' THEN ? ELSE last_enriched_at END,
          owner_updated_at = CASE WHEN ? = 'owner' THEN ? ELSE owner_updated_at END,
          preferences = ?,
          updated_at = ?
        WHERE agent_id = ?
      `).run(
        merged.address || null,
        merged.postalCode || null,
        merged.website || null,
        merged.phone || null,
        merged.email || null,
        JSON.stringify(merged.openingHours || []),
        JSON.stringify(merged.products || []),
        merged.about || null,
        JSON.stringify(merged.specialties || []),
        JSON.stringify(merged.certifications || []),
        JSON.stringify(merged.paymentMethods || []),
        JSON.stringify(merged.deliveryOptions || []),
        merged.googleRating || null,
        merged.googleReviewCount || null,
        merged.tripadvisorRating || null,
        JSON.stringify(merged.externalReviews || []),
        JSON.stringify(merged.externalLinks || []),
        JSON.stringify(merged.images || []),
        JSON.stringify(merged.seasonality || []),
        merged.deliveryRadius || null,
        merged.minOrderValue || null,
        isOwnerUpdate ? (existing.dataSource === "auto" ? "hybrid" : "owner") : merged.dataSource,
        JSON.stringify(merged.autoSources || []),
        data.dataSource || "auto", now,
        data.dataSource || "auto", now,
        JSON.stringify(merged.preferences || {}),
        now,
        agentId,
      );
    }

    // Auto-increment agent_version on every knowledge change (A2A spec compliance)
    try {
      db.prepare(`UPDATE agents SET agent_version = COALESCE(agent_version, 0) + 1 WHERE id = ?`).run(agentId);
    } catch {
      // Column may not exist yet on older DBs — safe to skip
    }
    return { skipped };
  }

  // ─── Owner update (after claiming) ──────────────────────
  // The owner path: the only caller that may change owner-locked fields.
  ownerUpdate(agentId: string, data: Partial<AgentKnowledge>): void {
    this.upsertKnowledge(agentId, { ...data, dataSource: "owner" }, { ownerPath: true });
  }

  // ─── Bulk enrich from auto sources ─────────────────────
  bulkEnrich(enrichments: Array<{ agentId: string; data: Partial<AgentKnowledge> }>): number {
    const db = getDb();
    let count = 0;
    const transaction = db.transaction(() => {
      for (const { agentId, data } of enrichments) {
        try {
          this.upsertKnowledge(agentId, { ...data, dataSource: "auto" });
          count++;
        } catch (e) {
          console.error(`Failed to enrich agent ${agentId}:`, e);
        }
      }
    });
    transaction();
    return count;
  }

  // ─── Claim system ──────────────────────────────────────
  // Who may become a profile's owner: decision 11=A, see the block above the
  // class (CLAIM_CODE_* constants).

  isAgentClaimed(agentId: string): boolean {
    const db = getDb();
    const row = db.prepare(
      "SELECT COUNT(*) as c FROM agent_claims WHERE agent_id = ? AND status = 'verified'"
    ).get(agentId) as any;
    return row.c > 0;
  }

  /** Rule 3's "already has an owner": the shared customer rule (claimed_at
   *  set, or a verified claim) — one definition, services/customer-rule.ts. */
  private agentHasOwner(agentId: string): boolean {
    const row = getDb().prepare(`SELECT ${customerRuleSql("a")} AS owned FROM agents a WHERE a.id = ?`)
      .get(agentId) as { owned: number } | undefined;
    return !!row?.owned;
  }

  /**
   * The farm's own e-mail — the only address a claim code may go to (rule 1).
   * In this order:
   *   (a) the contact e-mail listed on the profile (agent_knowledge.email, the
   *       one shown publicly);
   *   (b) else an address the platform delivered e-mail to for this profile
   *       without a bounce: outreach_sent_log for the agent_id and no
   *       email_bounces row — the RFB twin of wasEpostDeliveredOutreachNoBounce()
   *       in gardssalg-claim.ts.
   * Never an address derived from a domain (Daniel 2026-08-06: never guess an
   * e-mail address). null → the claim goes to the admin queue. Returned
   * normalized (trim + lower case) like createMagicLink's lookup, so the
   * owner's e-mail login reaches the same inbox.
   */
  resolveFarmContactEmail(agentId: string): string | null {
    const db = getDb();
    const listed = db.prepare("SELECT email FROM agent_knowledge WHERE agent_id = ?").get(agentId) as
      { email: string | null } | undefined;
    const listedEmail = normalizeEmail(listed?.email);
    if (isSingleEmailAddress(listedEmail)) return listedEmail;
    try {
      const delivered = db.prepare(
        `SELECT LOWER(TRIM(o.recipient_email)) AS email
           FROM outreach_sent_log o
          WHERE o.agent_id = ? AND o.vertical_id = 'rfb' AND o.recipient_email IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM email_bounces b WHERE LOWER(TRIM(b.email)) = LOWER(TRIM(o.recipient_email))
                            AND (b.bounce_type IS NULL OR b.bounce_type <> 'unsubscribe'))
          ORDER BY o.sent_at DESC, o.id DESC`
      ).all(agentId) as Array<{ email: string }>;
      return delivered.map((r) => r.email).find(isSingleEmailAddress) ?? null;
    } catch (err) {
      // Fails closed: no farm address proven → admin queue, never a code.
      console.warn(`[claim] delivered-outreach lookup failed for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Slice 1b, shared address ("delt adresse"): is `address` (normalized like
   * the claim code's recipient) the known farm e-mail — exactly what
   * resolveFarmContactEmail returns — of MORE THAN ONE RFB profile? Then a
   * code sent there would prove only that mailbox, not which farm, so the
   * claim goes to the admin queue instead (requestClaim).
   * Two parameterized queries find the candidates — profiles listing the
   * address (agent_knowledge.email) and profiles RFB outreach was delivered
   * to at it (outreach_sent_log.recipient_email) — and each candidate is
   * confirmed with resolveFarmContactEmail itself, so "known e-mail" means
   * the same here as in rule 1. RFB only: agents.vertical_id 'rfb' (dental
   * and experiences live in their own databases). The outreach query fails
   * soft like resolveFarmContactEmail's own (no table → no candidates); a
   * failure of the listed-address query throws, and requestClaim's caller
   * answers 500 — never a code.
   */
  isSharedKnownEmail(address: string, knownHolderId?: string): boolean {
    const target = normalizeEmail(address);
    if (!isSingleEmailAddress(target)) return false;
    const candidates = this.knownEmailCandidates(target, knownHolderId);
    if (candidates.size < 2) return false;
    let hits = 0;
    for (const id of candidates) {
      if (this.resolveFarmContactEmail(id) === target && ++hits > 1) return true;
    }
    return false;
  }

  /**
   * The profiles OTHER than `excludeId` whose known farm e-mail
   * (resolveFarmContactEmail) is `address` — isSharedKnownEmail's own rule
   * and candidate set, read-only. POST /admin/test-claim-fixture uses it so
   * the claim-test fixture is never given an address its claims would meet
   * as `shared_address` (dev-request 2026-11-01-rfb-kravflyt-tal-eiere-fra-
   * e-post, AC6). [] for an address that is not one valid address.
   */
  knownEmailHoldersOtherThan(address: string, excludeId: string): string[] {
    const target = normalizeEmail(address);
    if (!isSingleEmailAddress(target)) return [];
    const holders: string[] = [];
    for (const id of this.knownEmailCandidates(target)) {
      if (id !== excludeId && this.resolveFarmContactEmail(id) === target) holders.push(id);
    }
    return holders;
  }

  /** isSharedKnownEmail's candidate profiles for a normalized address (each
   *  still to be confirmed with resolveFarmContactEmail). */
  private knownEmailCandidates(target: string, knownHolderId?: string): Set<string> {
    const db = getDb();
    // A deactivated or merged profile (is_active = 0) no longer shares the
    // address: it has no page and no owner to mix up, and a merged duplicate
    // would otherwise block the code for the survivor forever. The claimed
    // profile itself still counts, also when inactive.
    // The claimed profile itself, when its known e-mail is the address (rule 1):
    // a candidate regardless of the LIMIT below, so stale outreach rows cannot
    // crowd it out of the set.
    const candidates = new Set<string>(knownHolderId ? [knownHolderId] : []);
    const listed = db.prepare(
      `SELECT k.agent_id AS id
         FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
        WHERE LOWER(TRIM(k.email, ${EMAIL_TRIM_CHARS})) = ? AND COALESCE(a.vertical_id, 'rfb') = 'rfb' AND COALESCE(a.is_active, 1) = 1
        LIMIT ?`
    ).all(target, SHARED_EMAIL_CANDIDATES_MAX) as Array<{ id: string }>;
    for (const r of listed) candidates.add(r.id);
    try {
      const delivered = db.prepare(
        `SELECT DISTINCT o.agent_id AS id
           FROM outreach_sent_log o JOIN agents a ON a.id = o.agent_id
          WHERE LOWER(TRIM(o.recipient_email, ${EMAIL_TRIM_CHARS})) = ? AND o.vertical_id = 'rfb' AND COALESCE(a.vertical_id, 'rfb') = 'rfb' AND COALESCE(a.is_active, 1) = 1
          LIMIT ?`
      ).all(target, SHARED_EMAIL_CANDIDATES_MAX) as Array<{ id: string }>;
      for (const r of delivered) candidates.add(r.id);
    } catch (err) {
      console.warn(`[claim] shared-address outreach lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return candidates;
  }

  /**
   * The host of the profile's website when it comes from an INDEPENDENT
   * source — the only website the domain rule's P1 trusts (dev-request
   * 2026-10-27-rfb-eierkrav-domeneregel-og-cs-sjekkliste). agent_knowledge has
   * no per-field provenance for `website`, so independence is read from what
   * the row does record, and every doubt answers null (→ not P1):
   *   - agents.origin is not 'self_registered' (a self-registration's website
   *     and e-mail come from the same person who claims);
   *   - agent_knowledge.data_source = 'auto' and owner_updated_at IS NULL: no
   *     owner-path write ever touched the row (ownerUpdate, an API-key/claim-
   *     token PUT, or an admin PUT relaying the owner with dataSource "owner"
   *     all set 'owner'/'hybrid' and owner_updated_at);
   *   - no curated_fields.website lock (a customer-requested value is the
   *     owner's word, relayed by CS), and curated_fields parses;
   *   - field_provenance parses and website_ownership is not 'unverified'
   *     (the homepage crawl found the page does not name the producer);
   *   - the value parses to a public host that is not a hosting/social
   *     platform, umbrella body, aggregator or public-sector host
   *     (gard.wixsite.com, facebook.com/…, x.kommune.no, tine.no/…);
   *   - the value is the domain's front page ("/", or /no, /en, /wp …),
   *     never a deep page (isRootWebsite).
   * agents.url is not used: it is what a registration or discovery row was
   * created with, with no record of who supplied it.
   */
  independentWebsiteHost(agentId: string): string | null {
    const row = getDb().prepare(
      `SELECT a.origin, k.website, k.data_source, k.owner_updated_at, k.curated_fields, k.field_provenance
         FROM agents a JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.id = ?`
    ).get(agentId) as {
      origin: string | null; website: string | null; data_source: string | null; owner_updated_at: string | null;
      curated_fields: string | null; field_provenance: string | null;
    } | undefined;
    if (!row || row.origin === "self_registered") return null;
    if (row.data_source !== "auto" || row.owner_updated_at) return null;
    const parseObj = (raw: string | null): Record<string, unknown> | null => {
      if (raw === null || raw === undefined || raw === "") return {};
      try {
        const v = JSON.parse(raw);
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    };
    const curated = parseObj(row.curated_fields);
    if (!curated || curated.website !== undefined) return null;
    const prov = parseObj(row.field_provenance);
    if (!prov) return null;
    const wo = prov.website_ownership;
    if (wo && typeof wo === "object" && (wo as Record<string, unknown>).status === "unverified") return null;
    const host = websiteHost(row.website);
    if (!host || isHostedPlatformHost(host)) return null;
    // Only the domain's front page: a deep page is someone's page ABOUT the
    // farm (a municipality, a dairy, an umbrella body), not the farm's site.
    if (!isRootWebsite(row.website)) return null;
    return host;
  }

  /**
   * What the claim domain rule makes of a claim (claim-domain-rule.ts). Pure
   * reading, no network: P2 is only a candidate here — the HTTPS probe is
   * the caller's (requestClaimWithDomainRule).
   *   has_owner              the profile has an owner (P4);
   *   free_mail_needs_extra  the address's domain is free-mail or invalid (P3);
   *   domain_match_independent  the domain is the independent website's (P1);
   *   needs_review           the profile has an independent website on
   *                          another domain — no P2 then;
   *   otherwise a P2 candidate (no independent website).
   */
  assessClaimDomain(agentId: string, claimantEmail: string, hasOwner = this.agentHasOwner(agentId)): ClaimDomainAssessment {
    const domain = emailDomain(normalizeEmail(claimantEmail));
    if (hasOwner) return { recommendation: "has_owner", route: null, domain };
    if (!domain || isFreeMailDomain(domain)) return { recommendation: "free_mail_needs_extra", route: null, domain };
    const site = this.independentWebsiteHost(agentId);
    if (site) {
      return emailDomainMatchesWebsite(domain, site)
        ? { recommendation: "domain_match_independent", route: "p1", domain }
        : { recommendation: "needs_review", route: null, domain };
    }
    return { recommendation: "needs_review", route: "p2_candidate", domain };
  }

  /**
   * requestClaim behind the claim domain rule's kill switch
   * (CLAIM_DOMAIN_RULE_ENABLED, default off). Off: requestClaim as before —
   * no probe, only the queue row's `recommendation`. On: when the profile has
   * no known farm e-mail and no owner and the claim is a P2 candidate, the
   * HTTPS probe runs first (outside the DB transaction); a false, a throw or
   * a timeout leaves the claim on its way to the queue. requestClaim checks
   * everything else again inside its transaction.
   */
  async requestClaimWithDomainRule(
    agentId: string,
    opts: Parameters<KnowledgeService["requestClaim"]>[1],
    deps: { env?: NodeJS.ProcessEnv; httpsCheck?: DomainHttpsCheck; clientIp?: string; assessmentDeps?: Partial<ClaimAssessmentDeps> } = {},
  ): Promise<ClaimRequestResult> {
    const result = await this.requestClaimByDomainRule(agentId, opts, deps);
    // Owner-claim auto-assessment, slice A (record-only): started only after
    // the claim row is written, never awaited here, never able to throw here.
    this.startClaimAssessment(agentId, opts, result, deps);
    return result;
  }

  private async requestClaimByDomainRule(
    agentId: string,
    opts: Parameters<KnowledgeService["requestClaim"]>[1],
    deps: { env?: NodeJS.ProcessEnv; httpsCheck?: DomainHttpsCheck },
  ): Promise<ClaimRequestResult> {
    if (!claimDomainRuleEnabled(deps.env ?? process.env)) return this.requestClaim(agentId, opts);
    let httpsAnswered = false;
    const hasOwner = this.agentHasOwner(agentId);
    if (!hasOwner && !this.resolveFarmContactEmail(agentId)) {
      const pre = this.assessClaimDomain(agentId, opts.claimantEmail, hasOwner);
      // The claimant's own open P2 code also needs the probe's answer: without
      // it requestClaim would queue the claim instead of handing it back (K1).
      if (pre.route === "p2_candidate" && pre.domain && (this.claimCodeSlotFree(agentId) || this.claimantHasOpenCode(agentId, opts.claimantEmail))) {
        try {
          httpsAnswered = (await (deps.httpsCheck ?? getDomainHttpsCheck())(pre.domain)) === true;
        } catch (err) {
          console.warn(`[claim-domain-rule] HTTPS check failed for ${pre.domain}: ${err instanceof Error ? err.message : String(err)}`);
          httpsAnswered = false;
        }
      }
    }
    return this.requestClaim(agentId, { ...opts, domainRule: { httpsAnswered } });
  }

  // ─── Owner-claim auto-assessment, slice A (record-only) ──────────────────
  // dev-request 2026-10-30-rfb-eierkrav-automatisk-vurdering-og-ettklikk §A.
  // With CLAIM_AUTO_ASSESSMENT_ENABLED === "true" (default off), every NEW
  // claim row (a code sent, or a new queue entry) gets claim_assessment +
  // claim_assessment_at. Fire-and-forget on purpose: the network checks
  // (website, Brreg, RDAP, DNS) take up to a few seconds, and slice A must
  // not change the response, its timing, the status code, any e-mail or any
  // ownership — so the submission never waits for them and never sees their
  // errors. Failures are logged (console.warn, no PII) and leave the column NULL.

  private startClaimAssessment(
    agentId: string,
    opts: Parameters<KnowledgeService["requestClaim"]>[1],
    result: ClaimRequestResult,
    deps: { env?: NodeJS.ProcessEnv; clientIp?: string; assessmentDeps?: Partial<ClaimAssessmentDeps> },
  ): void {
    try {
      if (!claimAssessmentEnabled(deps.env ?? process.env)) return;
      const claimId = result.kind === "code_sent" ? result.claimId
        : result.kind === "queued" && result.created ? result.claimId : null;
      if (!claimId) return;
      const sameIp = recordClaimIp(deps.clientIp);
      const run = (async (): Promise<void> => {
        // Off the request path: not even the DB reads run before the response.
        await new Promise<void>((r) => setImmediate(r));
        try {
          const input = this.gatherClaimAssessmentInput(claimId, agentId, opts, sameIp);
          if (!input) return;
          const assessDeps = { ...getClaimAssessmentDeps(), ...(deps.assessmentDeps ?? {}) };
          let timer: ReturnType<typeof setTimeout> | undefined;
          const assessment = await Promise.race([
            assessClaim(input, assessDeps),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("assessment timeout")), CLAIM_ASSESSMENT_TOTAL_TIMEOUT_MS);
              (timer as any).unref?.();
            }),
          ]).finally(() => { if (timer) clearTimeout(timer); });
          getDb().prepare("UPDATE agent_claims SET claim_assessment = ?, claim_assessment_at = ? WHERE id = ?")
            .run(JSON.stringify(assessment), assessDeps.now().toISOString(), claimId);
        } catch (err) {
          // Only the claim id and an error kind: an error message may carry the claimant's domain or address.
          console.warn(`[claim-assessment] claim ${claimId} not assessed: ${claimAssessmentErrorKind(err)}`);
        }
      })();
      trackClaimAssessment(run, claimId);
    } catch (err) {
      console.warn(`[claim-assessment] not started: ${claimAssessmentErrorKind(err)}`);
    }
  }

  /** The owner-claim sibling rule (claimSiblingsForRow) for one profile, read
   *  fresh: the ids of the other RFB profiles it would report as siblings in
   *  the claim assessment. Empty when the profile does not exist. */
  findClaimSiblingIds(agentId: string): string[] {
    const db = getDb();
    const row = db.prepare(
      `SELECT a.org_nr, a.tags, k.phone, k.address, k.postal_code
         FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.id = ?`
    ).get(agentId) as ClaimSiblingSourceRow | undefined;
    if (!row) return [];
    return [...claimSiblingsForRow(db, agentId, row).siblingIds];
  }

  /** The DB facts assessClaim needs for a claim row, or null when the row is gone. */
  gatherClaimAssessmentInput(
    claimId: string,
    agentId: string,
    opts: { claimantName: string; claimantEmail: string; claimantPhone?: string },
    sameIp: number | null = null,
  ): ClaimAssessmentInput | null {
    const db = getDb();
    const claim = db.prepare("SELECT id, recommendation, review_reason FROM agent_claims WHERE id = ? AND agent_id = ?")
      .get(claimId, agentId) as { id: string; recommendation: string | null; review_reason: string | null } | undefined;
    if (!claim) return null;
    const row = db.prepare(
      `SELECT a.origin, a.org_nr, a.tags, k.phone, k.address, k.postal_code, k.website, k.field_provenance
         FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.id = ?`
    ).get(agentId) as {
      origin: string | null; org_nr: string | null; tags: string | null; phone: string | null; address: string | null;
      postal_code: string | null; website: string | null; field_provenance: string | null;
    } | undefined;
    if (!row) return null;
    const email = normalizeEmail(opts.claimantEmail);
    const domain = emailDomain(email);
    const reg = domain ? registrableDomain(domain.replace(/^www\./, "")) : null;

    const { orgNr, siblingIds } = claimSiblingsForRow(db, agentId, row);
    const host = websiteHost(row.website);
    const rfb = "COALESCE(a.vertical_id, 'rfb') = 'rfb'";
    const siblings = [...siblingIds].map((id) => ({ independentWebsiteHost: this.independentWebsiteHost(id) }));

    // Another farm (not this one, not a sibling) with a website or e-mail on the claimant's domain.
    let otherFarmHasDomain = false;
    if (reg && !isFreeMailDomain(reg)) {
      // No LIMIT before the exact (JS) filter: the LIKE prefilter only narrows
      // to rows naming the domain, and the scan stops at the first real match.
      const rows = db.prepare(
        `SELECT k.agent_id AS id, k.website, k.email FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id
          WHERE k.agent_id <> ? AND ${rfb} AND (LOWER(k.website) LIKE ? OR LOWER(k.email) LIKE ?)`
      ).iterate(agentId, `%${reg}%`, `%${reg}%`) as IterableIterator<{ id: string; website: string | null; email: string | null }>;
      const regOf = (h: string | null): string | null => (h ? registrableDomain(h.replace(/^www\./, "")) : null);
      for (const r of rows) {
        if (!siblingIds.has(r.id) && (regOf(websiteHost(r.website)) === reg || regOf(emailDomain(normalizeEmail(r.email))) === reg)) {
          otherFarmHasDomain = true;
          break;
        }
      }
    }

    // Enrichment provenance with a source_url (never the owner's or a self-registration's word, never inference).
    const enrichment: ClaimAssessmentInput["enrichment"] = { emails: [], phones: [] };
    let prov: Record<string, unknown> = {};
    try {
      const v = row.field_provenance ? JSON.parse(row.field_provenance) : {};
      if (v && typeof v === "object" && !Array.isArray(v)) prov = v as Record<string, unknown>;
    } catch { /* unreadable provenance → no enrichment evidence */ }
    const records = (raw: unknown): Array<{ value: string; sourceUrl: string }> => {
      const arr = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
      return arr.filter((r: any) => r && typeof r.value === "string" && typeof r.source_url === "string" && r.source_url.trim() &&
        typeof r.source_type === "string" && !isInferenceSource(r.source_type) &&
        !/^(owner|self|registration|admin|claim|customer)/i.test(r.source_type.trim()))
        .map((r: any) => ({ value: String(r.value), sourceUrl: String(r.source_url) }));
    };
    enrichment.emails = records(prov.email);
    enrichment.phones = records(prov.phone);

    const count = (where: string, ...params: unknown[]): number => (db.prepare(
      `SELECT COUNT(*) AS n FROM agent_claims WHERE ${where} AND datetime(created_at) >= datetime('now', '-24 hours')`
    ).get(...params) as { n: number }).n;
    const sameEmail = count("LOWER(TRIM(claimant_email)) = ?", email);
    const sameDomain = reg ? count("(LOWER(TRIM(claimant_email)) LIKE ? OR LOWER(TRIM(claimant_email)) LIKE ?)", `%@${reg}`, `%.${reg}`) : 0;

    const sharedAddress = claim.recommendation === "shared_address" || claim.review_reason === "shared_address" ||
      this.isSharedKnownEmail(email);

    return {
      claimantName: opts.claimantName,
      claimantEmail: email,
      claimantPhone: opts.claimantPhone ?? null,
      profile: {
        orgNr,
        orgNrIndependent: row.origin !== "self_registered",
        phone: row.phone,
        address: row.address,
        postalCode: row.postal_code,
        websiteHost: host && !isHostedPlatformHost(host) ? host : null,
        independentWebsiteHost: this.independentWebsiteHost(agentId),
        hasOwner: this.agentHasOwner(agentId),
      },
      siblings,
      sharedAddress,
      otherFarmHasDomain,
      enrichment,
      recentClaims: { sameEmail, sameDomain, sameIp },
    };
  }

  /** Would a code send on this profile pass rule 4 and the platform cap now?
   *  Only spares the HTTPS probe when it would be refused anyway; requestClaim
   *  decides. */
  private claimCodeSlotFree(agentId: string): boolean {
    const db = getDb();
    const limits = claimLimits();
    const since = (where: string, hours: number, ...params: unknown[]): number => (db.prepare(
      `SELECT COUNT(*) AS n FROM agent_claims
        WHERE ${where} AND datetime(created_at) >= datetime('now', '-' || ? || ' hours')`
    ).get(...params, hours) as { n: number }).n;
    return since("agent_id = ? AND code_sent_to IS NOT NULL", limits.profileWindowHours, agentId) < 1 &&
      this.codeSendsLastHour() < limits.codeSendsPerHourMax;
  }

  /** Does this claimant (address normalized) hold a valid open code on the
   *  profile — the claim requestClaim hands back (K1)? */
  private claimantHasOpenCode(agentId: string, claimantEmail: string): boolean {
    const row = getDb().prepare(
      `SELECT expires_at FROM agent_claims
        WHERE agent_id = ? AND LOWER(TRIM(claimant_email)) = ? AND status = 'code_sent' AND code_sent_to IS NOT NULL
        ORDER BY datetime(created_at) DESC LIMIT 1`
    ).get(agentId, normalizeEmail(claimantEmail)) as { expires_at: string } | undefined;
    return !!row && claimTimeMs(row.expires_at) > Date.now();
  }

  /** When rule 4 lets this profile have a new code (ms): its latest code send
   *  plus the window. NaN when it has none. */
  private claimSlotOpensAt(agentId: string, windowHours: number): number {
    const row = getDb().prepare(
      "SELECT MAX(datetime(created_at)) AS at FROM agent_claims WHERE agent_id = ? AND code_sent_to IS NOT NULL"
    ).get(agentId) as { at: string | null } | undefined;
    return claimTimeMs(row?.at) + windowHours * 3_600_000;
  }

  /** What to do after a code that can no longer be used (K3): ask for a new
   *  one — and, while rule 4 still holds the profile's slot, from when, so the
   *  owner is not sent straight into a 429. */
  private claimAskAgainSentence(agentId: string): string {
    const opensAt = this.claimSlotOpensAt(agentId, claimLimits().profileWindowHours);
    return opensAt > Date.now()
      ? `Du kan be om en ny kode fra butikksiden ${formatClaimTime(new Date(opensAt))}.`
      : "Be om en ny kode fra butikksiden.";
  }

  /** Code e-mails sent platform-wide in the last hour: new codes (rows with
   *  code_sent_to) plus resends (resent_at, K1) — the platform cap counts both.
   *  Both times go through datetime(), as in requestClaim's createdSince. */
  private codeSendsLastHour(): number {
    return (getDb().prepare(
      `SELECT (SELECT COUNT(*) FROM agent_claims
                WHERE code_sent_to IS NOT NULL AND datetime(created_at) >= datetime('now', '-1 hours'))
            + (SELECT COUNT(*) FROM agent_claims
                WHERE resent_at IS NOT NULL AND datetime(resent_at) >= datetime('now', '-1 hours')) AS n`
    ).get() as { n: number }).n;
  }

  /**
   * A claim request under decision 11=A:
   *   - "already_owner": the address is the owner's own (as before): that
   *     owner logs in by e-mail instead;
   *   - "queued": the claim waits in the admin queue (rule 2 or 3); one open
   *     entry per claimant and profile, a repeat returns it;
   *   - "code_already_sent" (K1): the same claimant's code on this profile is
   *     still valid — that claim is returned, nothing is sent or written;
   *   - "rate_limited": nothing is written — a code went to this profile in
   *     the window (rule 4, with `retryAt`) or the platform's hourly code cap
   *     is reached, or, for a new queue entry, the profile's open entries or
   *     the platform's hourly entries are at their cap (claimLimits);
   *   - "code_sent": a new code for `recipient`, the farm's own address. The
   *     caller sends it; if that fails it calls markClaimCodeUnsent().
   */
  requestClaim(agentId: string, opts: {
    claimantName: string;
    claimantEmail: string;
    claimantPhone?: string;
    source?: string;
    /** The claimant says the profile's listed address is wrong or outdated. */
    listedEmailWrong?: boolean;
    /** Set only with CLAIM_DOMAIN_RULE_ENABLED on (requestClaimWithDomainRule):
     *  P1/P2 may send the code to the claimant's own address. `httpsAnswered`
     *  is the HTTPS probe's answer for the claimant's domain (P2). */
    domainRule?: { httpsAnswered: boolean };
  }): ClaimRequestResult {
    const db = getDb();
    const claimantEmail = normalizeEmail(opts.claimantEmail);
    const limits = claimLimits();
    // Claims matching `where` created in the last `hours`. created_at is
    // ISO-8601 ("…T…Z") while datetime('now', …) is "… …", so both go through
    // datetime() — a bare string compare would count the whole UTC day (see
    // isClaimRateLimited in gardssalg-claim.ts). Each `where` is its own
    // prepared statement, so the per-profile ones use the agent_id index.
    const createdSince = (where: string, hours: number, ...params: unknown[]): number => (db.prepare(
      `SELECT COUNT(*) AS n FROM agent_claims
        WHERE ${where} AND datetime(created_at) >= datetime('now', '-' || ? || ' hours')`
    ).get(...params, hours) as { n: number }).n;
    return db.transaction((): ClaimRequestResult => {
      // Check if this specific email already has a verified claim on this agent
      const existingClaim = db.prepare(
        "SELECT COUNT(*) as c FROM agent_claims WHERE agent_id = ? AND LOWER(TRIM(claimant_email)) = ? AND status = 'verified'"
      ).get(agentId, claimantEmail) as any;
      if (existingClaim.c > 0) return { kind: "already_owner" };

      const farmEmail = this.resolveFarmContactEmail(agentId);
      const hasOwner = this.agentHasOwner(agentId);
      const now = new Date().toISOString();

      // The claim domain rule (claim-domain-rule.ts): only where the claim
      // would otherwise wait as no_known_email, and only with the flag on.
      const assessment = this.assessClaimDomain(agentId, claimantEmail, hasOwner);
      let domainRoute: "domain_match_independent" | "domain_code_sent" | null = null;
      if (opts.domainRule && !hasOwner && !farmEmail) {
        if (assessment.route === "p1") domainRoute = "domain_match_independent";
        else if (assessment.route === "p2_candidate" && opts.domainRule.httpsAnswered === true) domainRoute = "domain_code_sent";
      }

      // Slice 1b, shared address: before ANY code is sent (rule 1, P1, P2),
      // the address it would go to must not be the known e-mail of more than
      // one RFB profile — also when the claimant typed that address.
      const queueByRule = !domainRoute && (hasOwner || !farmEmail || !!opts.listedEmailWrong);
      const sharedAddress = !queueByRule && (domainRoute ? this.isSharedKnownEmail(claimantEmail) : this.isSharedKnownEmail(farmEmail!, agentId));

      if (queueByRule || sharedAddress) {
        const reason: ClaimReviewReason = sharedAddress ? "shared_address"
          : hasOwner ? "has_owner" : !farmEmail ? "no_known_email" : "listed_email_wrong";
        const recommendation: ClaimRecommendation = sharedAddress ? "shared_address" : assessment.recommendation;
        const open = db.prepare(
          "SELECT id, review_reason FROM agent_claims WHERE agent_id = ? AND LOWER(TRIM(claimant_email)) = ? AND status = 'pending_review' LIMIT 1"
        ).get(agentId, claimantEmail) as { id: string; review_reason: ClaimReviewReason } | undefined;
        if (open) return { kind: "queued", claimId: open.id, reason: open.review_reason, created: false };
        // Bounds that do not depend on the client's IP: open entries on this
        // profile, and new entries platform-wide in the last hour (every
        // entry has review_reason, also one queued at verify time).
        const openOnProfile = (db.prepare(
          "SELECT COUNT(*) AS n FROM agent_claims WHERE agent_id = ? AND status = 'pending_review'"
        ).get(agentId) as { n: number }).n;
        if (openOnProfile >= limits.reviewOpenPerProfileMax) return { kind: "rate_limited", scope: "review_profile" };
        if (createdSince("review_reason IS NOT NULL", 1) >= limits.reviewInsertsPerHourMax) {
          return { kind: "rate_limited", scope: "review_platform" };
        }
        const id = uuid();
        db.prepare(`
          INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, claimant_phone, verification_method, status, review_reason, source, created_at, recommendation)
          VALUES (?, ?, ?, ?, ?, 'manual', 'pending_review', ?, ?, ?, ?)
        `).run(id, agentId, opts.claimantName, claimantEmail, opts.claimantPhone || null, reason, opts.source || 'organic', now, recommendation);
        return { kind: "queued", claimId: id, reason, created: true };
      }

      // K1: the same claimant (same address, normalized) asking again while
      // their code is still valid — in another tab, or on the phone after the
      // PC — gets that claim back: no new code, no new row, nothing sent, so
      // rule 4 and the platform cap are untouched. A new code supersedes every
      // open one, so there is at most one such row per profile.
      const openCode = db.prepare(
        `SELECT id, code_sent_to, expires_at, created_at, recommendation, resend_count FROM agent_claims
          WHERE agent_id = ? AND LOWER(TRIM(claimant_email)) = ? AND status = 'code_sent' AND code_sent_to IS NOT NULL
          ORDER BY datetime(created_at) DESC LIMIT 1`
      ).get(agentId, claimantEmail) as
        { id: string; code_sent_to: string; expires_at: string; created_at: string; recommendation: string | null; resend_count: number | null } | undefined;
      if (openCode && claimTimeMs(openCode.expires_at) > Date.now()) {
        return {
          kind: "code_already_sent", claimId: openCode.id, recipient: openCode.code_sent_to, via: claimCodeRouteOf(openCode.recommendation),
          expiresAt: openCode.expires_at, resendAvailableAt: claimResendAvailableAt(openCode),
        };
      }

      // Rule 4 and the platform cap count code sends (code_sent_to set; the
      // platform cap also counts resends). Rule 4 tells when its slot opens.
      if (createdSince("agent_id = ? AND code_sent_to IS NOT NULL", limits.profileWindowHours, agentId) >= 1) {
        const last = db.prepare(
          `SELECT recommendation FROM agent_claims
            WHERE agent_id = ? AND code_sent_to IS NOT NULL ORDER BY datetime(created_at) DESC LIMIT 1`
        ).get(agentId) as { recommendation: string | null } | undefined;
        const opensAt = this.claimSlotOpensAt(agentId, limits.profileWindowHours);
        return {
          kind: "rate_limited", scope: "profile",
          retryAt: Number.isFinite(opensAt) ? new Date(opensAt).toISOString() : undefined,
          via: last ? claimCodeRouteOf(last.recommendation) : undefined,
        };
      }
      if (this.codeSendsLastHour() >= limits.codeSendsPerHourMax) return { kind: "rate_limited", scope: "platform" };

      // A new code replaces the previous one. Open codes used to be DELETEd
      // here; now they are marked. Rows from before this rule (no
      // code_sent_to) are left as they are — verifyClaim refuses them.
      db.prepare(
        "UPDATE agent_claims SET status = 'superseded' WHERE agent_id = ? AND status = 'code_sent' AND code_sent_to IS NOT NULL"
      ).run(agentId);

      // Rule 1: the farm's own address. P1/P2: the claimant's own address —
      // whoever enters the code proves that mailbox (recommendation records
      // which rule sent it; grantClaimOwnership reads it for P2).
      const recipient = domainRoute ? claimantEmail : farmEmail!;
      // Slice 6 (punkt 4 A): a rule-1 code to a known farm address on a
      // free-mail domain proves that mailbox, not the farm — recorded so
      // grantClaimOwnership withholds the badge (claimCodeRouteOf still maps
      // it to "farm_email", so the claimant's response and e-mail are as before).
      const recipientDomain = domainRoute ? null : emailDomain(recipient);
      const recommendation: ClaimRecommendation | null = domainRoute
        ?? (recipientDomain && isFreeMailDomain(recipientDomain) ? "farm_email_free_mail" : null);
      const id = uuid();
      const code = this.generateVerificationCode();
      const expiresAt = new Date(Date.now() + CLAIM_CODE_VALID_HOURS * 60 * 60 * 1000).toISOString();
      db.prepare(`
        INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, claimant_phone, verification_method, verification_code, status, source, expires_at, created_at, code_sent_to, failed_attempts, recommendation)
        VALUES (?, ?, ?, ?, ?, 'email', ?, 'code_sent', ?, ?, ?, ?, 0, ?)
      `).run(id, agentId, opts.claimantName, claimantEmail, opts.claimantPhone || null, code, opts.source || 'organic', expiresAt, now, recipient, recommendation);
      return {
        kind: "code_sent", claimId: id, verificationCode: code, recipient, via: domainRoute ?? "farm_email",
        expiresAt, resendAvailableAt: claimResendAvailableAt({ created_at: now, resend_count: 0 }),
      };
    })();
  }

  /**
   * K1 «Send koden på nytt»: the SAME code once more, to the SAME address it
   * went to, never to anything the visitor typed (decision 11=A). Only for an
   * open code on this profile (bound to :id like verifyClaim), while it is
   * valid, at most CLAIM_CODE_MAX_RESENDS times, no sooner than
   * CLAIM_CODE_RESEND_MIN_MINUTES after the first send, within the platform
   * cap (a resend counts in it), and only while that address is still the one
   * the rules would send a new code to (no owner meanwhile, the farm address
   * unchanged and not shared; a domain-rule address only with the flag on).
   * "resend": the count is raised; the caller sends the mail, and on failure
   * calls markClaimResendUnsent() to give the resend back.
   */
  resendClaimCode(claimId: string, agentId: string, env: NodeJS.ProcessEnv = process.env): ClaimResendResult {
    const db = getDb();
    return db.transaction((): ClaimResendResult => {
      const claim = db.prepare("SELECT * FROM agent_claims WHERE id = ?").get(claimId) as any;
      if (!claim || claim.agent_id !== agentId) return { kind: "refused", reason: "not_found" };
      if (claim.status === "verified") return { kind: "refused", reason: "verified" };
      if (claim.status === "pending_review") return { kind: "refused", reason: "pending_review" };
      // A code that can no longer be used: retryAt says when rule 4 lets the
      // profile have a new one, while that is still ahead (K3).
      const slotRetryAt = (): string | undefined => {
        const opens = this.claimSlotOpensAt(agentId, claimLimits(env).profileWindowHours);
        return opens > Date.now() ? new Date(opens).toISOString() : undefined;
      };
      if (claim.status !== "code_sent" || !claim.code_sent_to) return { kind: "refused", reason: "closed", retryAt: slotRetryAt() };
      if (!(claimTimeMs(claim.expires_at) > Date.now())) {
        db.prepare("UPDATE agent_claims SET status = 'expired' WHERE id = ? AND status = 'code_sent'").run(claimId);
        return { kind: "refused", reason: "expired", retryAt: slotRetryAt() };
      }
      if (Number(claim.resend_count ?? 0) >= CLAIM_CODE_MAX_RESENDS) return { kind: "refused", reason: "already_resent" };
      const opensAt = claimTimeMs(claim.created_at) + CLAIM_CODE_RESEND_MIN_MINUTES * 60_000;
      if (!(Date.now() >= opensAt)) {
        return { kind: "refused", reason: "too_early", retryAt: Number.isFinite(opensAt) ? new Date(opensAt).toISOString() : undefined };
      }
      if (this.codeSendsLastHour() >= claimLimits(env).codeSendsPerHourMax) return { kind: "refused", reason: "platform" };

      const via = claimCodeRouteOf(claim.recommendation);
      const recipient = String(claim.code_sent_to);
      const stillTheRecipient = !this.agentHasOwner(agentId) && (via === "farm_email"
        ? this.resolveFarmContactEmail(agentId) === recipient && !this.isSharedKnownEmail(recipient, agentId)
        : claimDomainRuleEnabled(env) && !this.resolveFarmContactEmail(agentId) &&
          normalizeEmail(claim.claimant_email) === recipient && !this.isSharedKnownEmail(recipient));
      if (!stillTheRecipient) return { kind: "refused", reason: "not_allowed" };

      const raised = db.prepare(
        `UPDATE agent_claims SET resend_count = COALESCE(resend_count, 0) + 1, resent_at = ?
          WHERE id = ? AND status = 'code_sent' AND COALESCE(resend_count, 0) < ?`
      ).run(new Date().toISOString(), claimId, CLAIM_CODE_MAX_RESENDS);
      if (raised.changes !== 1) return { kind: "refused", reason: "already_resent" };
      return { kind: "resend", claimId, verificationCode: String(claim.verification_code), recipient, via, expiresAt: claim.expires_at };
    })();
  }

  /** The resend e-mail was not sent: the resend is given back (it no longer
   *  counts in the platform cap and may be tried again). */
  markClaimResendUnsent(claimId: string): void {
    getDb().prepare(
      "UPDATE agent_claims SET resend_count = MAX(COALESCE(resend_count, 1) - 1, 0), resent_at = NULL WHERE id = ?"
    ).run(claimId);
  }

  /** The code e-mail was not sent: the claim is expired and gives its place
   *  in the per-profile and platform counts back (no code reached anyone). */
  markClaimCodeUnsent(claimId: string): void {
    getDb().prepare(
      "UPDATE agent_claims SET status = 'expired', code_sent_to = NULL WHERE id = ? AND status = 'code_sent'"
    ).run(claimId);
  }

  /**
   * Checks a claim code. Every refusal is Norwegian and says what the owner
   * does next (K3, dev-request 2026-11-01-rfb-kravflyt-tal-eiere-fra-e-post),
   * and `status` tells the page whether the code field still applies (only
   * "invalid_code" keeps it). A wrong code says how many tries are left.
   */
  verifyClaim(claimId: string, code: unknown, agentId: string): { success: boolean; claimToken?: string; error?: string; status?: ClaimVerifyStatus; queued?: boolean; attemptsLeft?: number } {
    const db = getDb();
    const claim = db.prepare("SELECT * FROM agent_claims WHERE id = ?").get(claimId) as any;
    // A code that can no longer be used: ask for a new one — from when, while
    // rule 4 still holds the profile's slot (no straight 429).
    const askAgain = (): string => this.claimAskAgainSentence(agentId);

    // A claim on another profile is answered exactly like an unknown one.
    if (!claim || claim.agent_id !== agentId) {
      return { success: false, status: "not_found", error: "Vi finner ikke dette kravet. Start på nytt fra butikksiden med «Dette er min butikk»." };
    }
    if (claim.status === "verified") {
      return { success: false, status: "verified", error: "Kravet er allerede bekreftet, og profilen er tatt over. Logg inn med e-post under «Allerede registrert?», så sender vi deg en innloggingslenke." };
    }
    if (claim.status === "pending_review") {
      return { success: false, status: "pending_review", error: "Kravet venter på manuell godkjenning." };
    }
    if (claim.status === "superseded") {
      return { success: false, status: "superseded", error: "Denne koden er erstattet av en nyere. Bruk koden i den nyeste e-posten fra oss: be om koden fra butikksiden med samme e-postadresse, så får du opp riktig kodefelt." };
    }
    if (claim.status === "rejected") {
      return { success: false, status: "rejected", error: "Kravet er avvist etter manuell gjennomgang. Mener du at det er feil, ta kontakt med oss." };
    }
    if (claim.status === "expired") {
      // Locked by the wrong-code limit earlier, or simply out of time.
      const locked = Number(claim.failed_attempts ?? 0) >= claimLimits().maxFailedAttempts;
      return { success: false, status: "expired", error: `${locked ? "For mange feil koder. Kravet er utløpt." : "Koden er utløpt."} ${askAgain()}` };
    }
    // Slice C1: an owner claim an admin revoked (POST /admin/agents/claim-revoke)
    // is closed for good — its old code must never grant the profile again.
    if (claim.status === "revoked") {
      return { success: false, status: "revoked", error: "Eierskapet fra dette kravet er trukket tilbake. Mener du at det er feil, ta kontakt med oss." };
    }
    // Only an open code can be verified; any other status (also one added
    // later) is refused here instead of falling through to the code check.
    if (claim.status !== "code_sent") {
      return { success: false, status: "expired", error: `Koden er ikke lenger gyldig. ${askAgain()}` };
    }
    // A code from before decision 11=A went to whatever address the claimant
    // typed, so it is not accepted (the row itself is left as it is).
    if (!claim.code_sent_to) {
      return { success: false, status: "expired", error: `Koden er ikke lenger gyldig. ${askAgain()}` };
    }

    // Check expiry
    if (new Date(claim.expires_at) < new Date()) {
      db.prepare("UPDATE agent_claims SET status = 'expired' WHERE id = ? AND status = 'code_sent'").run(claimId);
      return { success: false, status: "expired", error: `Koden er utløpt. ${askAgain()}` };
    }

    // Verify code — the last allowed wrong one (claimLimits, 5) expires the
    // claim, so even the right code no longer works after that. The count is
    // raised in SQL, never from the value read above.
    if (!claimCodeMatches(claim.verification_code, code)) {
      const limits = claimLimits();
      db.prepare(
        `UPDATE agent_claims
            SET failed_attempts = COALESCE(failed_attempts, 0) + 1,
                status = CASE WHEN COALESCE(failed_attempts, 0) + 1 >= ? THEN 'expired' ELSE status END
          WHERE id = ? AND status = 'code_sent'`
      ).run(limits.maxFailedAttempts, claimId);
      const after = db.prepare("SELECT status, failed_attempts FROM agent_claims WHERE id = ?").get(claimId) as
        { status: string; failed_attempts: number | null } | undefined;
      if (after?.status === "expired") {
        return { success: false, status: "expired", attemptsLeft: 0, error: `For mange feil koder. Kravet er utløpt. ${askAgain()}` };
      }
      const attemptsLeft = Math.max(limits.maxFailedAttempts - Number(after?.failed_attempts ?? 0), 0);
      return {
        success: false, status: "invalid_code", attemptsLeft,
        error: `Feil kode. Du har ${attemptsLeft} forsøk igjen. Sjekk at du bruker koden i den nyeste e-posten fra oss.`,
      };
    }

    // Rule 3 holds at verify time too: if the profile got an owner after the
    // code was sent (an admin approval), the claim goes to the admin queue.
    // `queued` marks the move, so the caller tells the admin once.
    if (this.agentHasOwner(agentId)) {
      db.prepare("UPDATE agent_claims SET status = 'pending_review', review_reason = 'has_owner' WHERE id = ?").run(claimId);
      return { success: false, status: "pending_review", queued: true, error: "Profilen har fått en eier i mellomtiden. Kravet er sendt til manuell godkjenning." };
    }

    const claimToken = db.transaction(() => this.grantClaimOwnership(claim, claim.code_sent_to, "claim"))();
    // Varer klare ved første innlogging: fire-and-forget, flag off = nothing; never affects the approval.
    scheduleTakeoverPrefetch(claim.agent_id);
    return { success: true, claimToken };
  }

  /**
   * Makes a claim the profile's owner: status 'verified', a new 30-day claim
   * token, and claimant_email = `ownerEmail` — the farm address the code went
   * to, or the address Daniel approved — so e-mail login (createMagicLink)
   * reaches that inbox. The address the claimant typed is kept for audit in
   * claimant_email_typed. Shared by verifyClaim and approveClaimReview, so the
   * badge gate and the owner stamp below are the same on both paths.
   */
  private grantClaimOwnership(claim: { id: string; agent_id: string }, ownerEmail: string, claimedVia: "claim" | ClaimApprovalVia): string {
    const db = getDb();
    const claimId = claim.id;
    // Success — generate claim token for future management (expires in 30 days)
    const claimToken = `claim_${crypto.randomBytes(32).toString("hex")}`;
    const now = new Date().toISOString();
    const tokenExpiry = new Date(Date.now() + CLAIM_TOKEN_VALID_MS).toISOString();

    // Slice C1 (dev-request 2026-10-30-rfb-eierkrav-automatisk-vurdering-og-
    // ettklikk): the profile as it is BEFORE this grant touches it, kept on the
    // claim so POST /admin/agents/claim-revoke can put it back
    // (revokeClaimOwnership). Written only; nothing below reads it, so the
    // grant's outcome is unchanged.
    const preAgent = db.prepare("SELECT is_verified, claimed_at, claimed_via FROM agents WHERE id = ?").get(claim.agent_id) as
      { is_verified: number | null; claimed_at: string | null; claimed_via: string | null } | undefined;
    const preKnowledge = db.prepare("SELECT data_source FROM agent_knowledge WHERE agent_id = ?").get(claim.agent_id) as
      { data_source: string | null } | undefined;
    const preGrantState: ClaimPreGrantState = {
      v: 1,
      is_verified: preAgent?.is_verified ?? null,
      claimed_at: preAgent?.claimed_at ?? null,
      claimed_via: preAgent?.claimed_via ?? null,
      has_knowledge: !!preKnowledge,
      data_source: preKnowledge?.data_source ?? null,
    };
    // Baseline rule: the snapshot is the profile before its FIRST current
    // owner, not the live state. When another verified claim already owns the
    // agent, the live state is that owner's post-grant state, so a revoke of
    // both (in any order) would end at "owned" with no verified claim. So:
    //   - no other verified claim → the live state above;
    //   - other verified claims, all with a snapshot → the earliest one's
    //     snapshot (by verified_at, then id), copied as is;
    //   - any other verified claim without a snapshot (granted before C1) →
    //     NULL: the baseline is unknown, so the last revoke restores only
    //     partly ("partial_no_snapshot") instead of to a wrong state.
    // revokeClaimOwnership restores only from the LAST verified claim, so
    // every claim that can be last carries the same baseline.
    const otherOwners = db.prepare(
      "SELECT pre_grant_state FROM agent_claims WHERE agent_id = ? AND status = 'verified' AND id != ? ORDER BY verified_at ASC, id ASC"
    ).all(claim.agent_id, claimId) as Array<{ pre_grant_state: string | null }>;
    const storedSnapshot: string | null = otherOwners.length === 0
      ? JSON.stringify(preGrantState)
      : otherOwners.every((o) => parseClaimPreGrantState(o.pre_grant_state) !== null)
        ? otherOwners[0]!.pre_grant_state
        : null;
    db.prepare("UPDATE agent_claims SET pre_grant_state = ? WHERE id = ?").run(storedSnapshot, claimId);

    // SET reads the row as it was, so claimant_email_typed gets the typed address.
    db.prepare(`
      UPDATE agent_claims SET status = 'verified', claim_token = ?, claim_token_expires_at = ?, verified_at = ?,
             claimant_email_typed = COALESCE(claimant_email_typed, claimant_email), claimant_email = ?
      WHERE id = ?
    `).run(claimToken, tokenExpiry, now, ownerEmail, claimId);

    // ─── dev-request 2026-08-03-mikhailo-quarantine-gates (Gate 2) ──────────
    // Mark agent as verified — EXCEPT when the agent's own registration is
    // the thing being "verified": a self_registered row (created via the
    // PUBLIC POST /register — anyone on the internet) was claimed through
    // this SAME code-based flow, so the claimant controls both ends (the
    // registration AND the "verification" email) and this UPDATE would hand
    // out a public trust badge on zero real evidence — exactly the Mikhailo
    // T incident (2026-07-30) this gate exists to close.
    //
    // The claim itself still fully succeeds above (status='verified',
    // claimToken issued, claimant CAN still manage the listing) — only the
    // public "Verifisert" badge is withheld for this origin.
    //
    // KNOWN, DELIBERATE LIMITATION: there is no automated Brreg/domain-
    // evidence escape hatch in this slice — a genuine small producer who
    // self-registers has no way to earn the badge today short of a human
    // (Daniel) manually flipping is_verified after reviewing the profile via
    // the self-registered-review-queue (routes/admin-agents.ts). No such
    // evidence-matching machinery exists for this generic marketplace-agents
    // table today (unlike e.g. the Brreg org-nr cross-check for discovery-
    // origin rows). This is a hard, unconditional gate, not a placeholder for
    // logic that secretly runs elsewhere.
    //
    // A discovery-origin (or any legacy/NULL-defaulted, pre-migration) row is
    // BYTE-IDENTICAL to pre-gate behaviour: the UPDATE below fires
    // unconditionally whenever origin !== 'self_registered'.
    //
    // Decision 11=A: an admin-approved claim (approveClaimReview) passes this
    // same gate — approving a claim does not give a self_registered row the badge.
    const claimedAgent = db.prepare("SELECT origin FROM agents WHERE id = ?").get(claim.agent_id) as
      { origin: string | null } | undefined;
    // Claim domain rule P2 (dev-request 2026-10-27-rfb-eierkrav-domeneregel-
    // og-cs-sjekkliste): the code proved a mailbox on a domain that answers
    // on HTTPS, nothing that ties that domain to this farm — so a P2 owner
    // never gets the badge, whatever the origin (a self_registered row would
    // not get it anyway). is_vetted is not touched here on any path.
    const viaRow = db.prepare("SELECT recommendation FROM agent_claims WHERE id = ?").get(claimId) as
      { recommendation: string | null } | undefined;
    const domainCodeOnly = claimedVia === "claim" && viaRow?.recommendation === "domain_code_sent";
    // Slice 6 (punkt 4 A, dev-request 2026-11-06-rfb-krav-for-portal-og-okter-
    // ved-eierskifte): the same for a rule-1 code that went to a known farm
    // address on a free-mail domain — ownership yes, badge only after an
    // admin has confirmed the farm. An admin approval is not touched.
    const freeMailFarmCode = claimedVia === "claim" && viaRow?.recommendation === "farm_email_free_mail";
    if (domainCodeOnly) {
      console.log(`[claim-verify:domain-rule] withheld is_verified badge for ${claim.agent_id}: P2 claim ${claimId} (domain answers on HTTPS, not tied to the profile)`);
    } else if (freeMailFarmCode) {
      console.log(`[claim-verify:free-mail-rule] withheld is_verified badge for ${claim.agent_id}: claim ${claimId} (rule 1 code went to a free-mail address)`);
    } else if (claimedAgent?.origin !== "self_registered") {
      db.prepare("UPDATE agents SET is_verified = 1 WHERE id = ?").run(claim.agent_id);
    } else {
      console.log(`[claim-verify:quarantine-gate] withheld is_verified badge for self_registered agent ${claim.agent_id} (claim ${claimId} still succeeded)`);
    }

    // ─── dev-request 2026-10-01-rfb-eierkrav-utelates-fra-outreach ──────────
    // Stamp agents.claimed_at/claimed_via so every reader of the owner lock
    // (outreach customer gate, contact-write guards, sweeps) sees the owner.
    // Fill-only: never overwrites an existing claimed_at/claimed_via (e.g. one
    // set by an earlier claim). Applies to self_registered rows too — the
    // ownership is real even though the public badge is withheld above.
    // agent_claims carries no user id, so claimed_by_user_id is left alone.
    // claimed_via is 'claim' for the code path, 'admin_approval' for a claim
    // Daniel approved from the admin queue (decision 11=A), 'auto_assessment'
    // for a green claim approved automatically (eierkrav B2b-1).
    db.prepare(`
      UPDATE agents
         SET claimed_at = ?, claimed_via = COALESCE(claimed_via, ?)
       WHERE id = ? AND claimed_at IS NULL
    `).run(now, claimedVia, claim.agent_id);

    // Update knowledge data_source
    const knowledge = this.getKnowledge(claim.agent_id);
    if (knowledge) {
      db.prepare("UPDATE agent_knowledge SET data_source = 'hybrid' WHERE agent_id = ? AND data_source = 'auto'")
        .run(claim.agent_id);
    }

    // Owner change (dev-request 2026-11-06-rfb-krav-for-portal-og-okter-ved-
    // eierskifte, spec point 2): login rows follow ownership. Every live
    // /eier session and open login link for this profile whose address is not
    // a verified owner now (the new owner, or an owner that stays) is revoked
    // — e.g. a previous owner by activation link or the old listed address.
    // Both callers run this method inside a transaction, so a failure here
    // rolls the whole grant back instead of leaving the old sessions live.
    revokeOwnerAccessExceptVerifiedOwners(db, claim.agent_id, `claim grant (${claimedVia})`);

    return claimToken;
  }

  // ─── Admin queue (decision 11=A, rules 2 and 3) ─────────────────────────
  // Read and decided through GET /admin/agents/claim-review-queue and POST
  // /admin/agents/claim-review-approve|-reject (routes/admin-agents.ts).

  /** Claims waiting for Daniel, oldest first: at most `limit` entries, and
   *  `total` waiting in all. Slice 6 (punkt 4 A): also every verified owner
   *  whose badge was withheld (kind "badge_review", reason "badge_withheld",
   *  label «Manuell vurdering av merket») — not a self_registered profile,
   *  whose badge an approval never sets (quarantine gate), and not one whose
   *  badge an admin has declined (badge_declined_at, rejectClaimReview). */
  listClaimReviewQueue(limit: number = CLAIM_REVIEW_QUEUE_LIST_MAX): { total: number; entries: ClaimReviewEntry[] } {
    const db = getDb();
    const badgeWhere = `${badgeWithheldClaimSql("c", "a")} AND COALESCE(a.origin, '') <> 'self_registered' AND c.badge_declined_at IS NULL`;
    const total = (db.prepare(
      `SELECT (SELECT COUNT(*) FROM agent_claims c JOIN agents a ON a.id = c.agent_id WHERE c.status = 'pending_review')
            + (SELECT COUNT(*) FROM agent_claims c JOIN agents a ON a.id = c.agent_id WHERE ${badgeWhere}) AS n`
    ).get() as { n: number }).n;
    const entries = db.prepare(`
      SELECT * FROM (
        SELECT 'claim' AS kind, c.id AS claim_id, c.agent_id, a.name AS agent_name, k.email AS listed_email,
               c.claimant_name, c.claimant_email, c.claimant_phone, c.review_reason AS reason,
               c.recommendation, c.code_sent_to AS proven_email, ${customerRuleSql("a")} AS has_owner,
               c.source, c.created_at, c.claim_assessment
          FROM agent_claims c
          JOIN agents a ON a.id = c.agent_id
          LEFT JOIN agent_knowledge k ON k.agent_id = c.agent_id
         WHERE c.status = 'pending_review'
        UNION ALL
        SELECT 'badge_review' AS kind, c.id AS claim_id, c.agent_id, a.name AS agent_name, k.email AS listed_email,
               c.claimant_name, c.claimant_email, c.claimant_phone, '${BADGE_REVIEW_REASON}' AS reason,
               c.recommendation, c.code_sent_to AS proven_email, ${customerRuleSql("a")} AS has_owner,
               c.source, c.created_at, c.claim_assessment
          FROM agent_claims c
          JOIN agents a ON a.id = c.agent_id
          LEFT JOIN agent_knowledge k ON k.agent_id = c.agent_id
         WHERE ${badgeWhere}
      )
       ORDER BY created_at ASC, claim_id ASC
       LIMIT ?
    `).all(limit) as Array<Omit<ClaimReviewEntry, "assessment"> & { claim_assessment: string | null }>;
    return {
      total,
      entries: entries.map(({ claim_assessment, ...e }) => ({
        ...e, ...(e.kind === "badge_review" ? { label: BADGE_REVIEW_LABEL } : {}),
        assessment: parseStoredClaimAssessment(claim_assessment),
      })),
    };
  }

  /**
   * Approves a queued claim: it becomes an owner (grantClaimOwnership — the
   * badge follows the quarantine gate, claimed_via = 'admin_approval') bound
   * to `approvedEmail`. When none is passed: the farm address the claimant
   * proved with the right code (proven_email — a claim queued at verify time
   * because the profile got an owner meanwhile), else the address the
   * claimant gave. An existing owner keeps its own claim and token. The
   * caller sends the login link to `email`.
   *
   * Eierkrav B2b-1: `via` 'auto_assessment' is the green auto-approval. It
   * stamps claimed_via and the claim's verification_method 'auto_assessment'
   * (instead of 'admin_approval' / 'manual'), and only inside the
   * transaction, re-checked there: the claim must still be pending_review and
   * the profile must still have no owner ("has_owner" otherwise). The default
   * ('admin_approval') is the admin path, unchanged.
   */
  approveClaimReview(claimId: string, approvedEmail?: string, via: ClaimApprovalVia = "admin_approval"):
    | { ok: true; agentId: string; email: string; isVerified: boolean; badgeOnly?: true }
    | { ok: false; error: "not_found" | "not_pending_review" | "invalid_email" | "has_owner" } {
    const db = getDb();
    const claim = db.prepare("SELECT id, agent_id, status, claimant_email, code_sent_to FROM agent_claims WHERE id = ?").get(claimId) as
      { id: string; agent_id: string; status: string; claimant_email: string; code_sent_to: string | null } | undefined;
    if (!claim || !db.prepare("SELECT 1 FROM agents WHERE id = ?").get(claim.agent_id)) return { ok: false, error: "not_found" };
    // Slice 6 (punkt 4 A): a verified owner whose badge was withheld (P2 or a
    // rule-1 code to a free-mail address; listed as kind "badge_review").
    // An admin approval only sets the badge — no new grant, token, owner
    // stamp or session change, no approval mail (badgeOnly). The quarantine
    // gate still holds: a self_registered profile never gets it. Only by an
    // admin (never the green auto-approval).
    if (claim.status === "verified" && via === "admin_approval") {
      const badge = db.transaction((): { isVerified: boolean } | null => {
        const row = db.prepare(
          `SELECT a.origin FROM agent_claims c JOIN agents a ON a.id = c.agent_id WHERE c.id = ? AND ${badgeWithheldClaimSql("c", "a")}`
        ).get(claimId) as { origin: string | null } | undefined;
        if (!row) return null;
        if (row.origin === "self_registered") {
          console.log(`[claim-review:badge] withheld is_verified badge for self_registered agent ${claim.agent_id} (claim ${claimId}): quarantine gate`);
          return { isVerified: false };
        }
        db.prepare("UPDATE agents SET is_verified = 1 WHERE id = ?").run(claim.agent_id);
        console.log(`[claim-review:badge] is_verified badge set for ${claim.agent_id} by admin review of claim ${claimId}`);
        return { isVerified: true };
      })();
      if (badge) return { ok: true, agentId: claim.agent_id, email: normalizeEmail(claim.claimant_email), isVerified: badge.isVerified, badgeOnly: true };
    }
    if (claim.status !== "pending_review") return { ok: false, error: "not_pending_review" };
    const email = normalizeEmail(approvedEmail ?? claim.code_sent_to ?? claim.claimant_email);
    if (!isSingleEmailAddress(email)) return { ok: false, error: "invalid_email" };
    const auto = via === "auto_assessment";
    const refused = db.transaction((): "not_pending_review" | "has_owner" | null => {
      if (auto) {
        const current = db.prepare("SELECT status FROM agent_claims WHERE id = ?").get(claimId) as { status: string } | undefined;
        if (current?.status !== "pending_review") return "not_pending_review";
        if (this.agentHasOwner(claim.agent_id)) return "has_owner";
      }
      db.prepare("UPDATE agent_claims SET verification_method = ? WHERE id = ?").run(auto ? "auto_assessment" : "manual", claimId);
      this.grantClaimOwnership(claim, email, via);
      return null;
    })();
    if (refused) return { ok: false, error: refused };
    // Varer klare ved første innlogging: fire-and-forget, flag off = nothing; never affects the approval.
    scheduleTakeoverPrefetch(claim.agent_id);
    const agent = db.prepare("SELECT is_verified FROM agents WHERE id = ?").get(claim.agent_id) as { is_verified: number } | undefined;
    return { ok: true, agentId: claim.agent_id, email, isVerified: agent?.is_verified === 1 };
  }

  /** Rejects a queued claim: status 'rejected' (with Daniel's note); the
   *  profile is not touched.
   *
   *  A "badge_review" entry (a verified owner whose «Verifisert» badge was
   *  withheld, listClaimReviewQueue) is declined instead: the claim stays
   *  'verified' and the owner keeps the profile, access and sessions; only
   *  badge_declined_at (+ the note in badge_decline_note) is stamped, so the
   *  entry leaves the queue (badgeOnly). is_verified is not touched, and an
   *  admin can still give the badge later (approveClaimReview; the stamp is
   *  then kept as history). A claim already declined is not_pending_review. */
  rejectClaimReview(claimId: string, note?: string):
    | { ok: true; agentId: string; badgeOnly?: true }
    | { ok: false; error: "not_found" | "not_pending_review" } {
    const db = getDb();
    const claim = db.prepare("SELECT agent_id, status FROM agent_claims WHERE id = ?").get(claimId) as
      { agent_id: string; status: string } | undefined;
    if (!claim) return { ok: false, error: "not_found" };
    if (claim.status === "verified") {
      const declined = db.prepare(
        `UPDATE agent_claims SET badge_declined_at = ?, badge_decline_note = ?
          WHERE id = ? AND badge_declined_at IS NULL
            AND id IN (SELECT c.id FROM agent_claims c JOIN agents a ON a.id = c.agent_id
                        WHERE c.id = ? AND ${badgeWithheldClaimSql("c", "a")} AND COALESCE(a.origin, '') <> 'self_registered')`
      ).run(new Date().toISOString(), note ?? null, claimId, claimId);
      if (declined.changes === 1) {
        console.log(`[claim-review:badge] badge declined for ${claim.agent_id} by admin review of claim ${claimId}; ownership kept`);
        return { ok: true, agentId: claim.agent_id, badgeOnly: true };
      }
    }
    if (claim.status !== "pending_review") return { ok: false, error: "not_pending_review" };
    db.prepare("UPDATE agent_claims SET status = 'rejected', notes = COALESCE(?, notes) WHERE id = ? AND status = 'pending_review'")
      .run(note ?? null, claimId);
    return { ok: true, agentId: claim.agent_id };
  }

  /**
   * Slice C1 (dev-request 2026-10-30-rfb-eierkrav-automatisk-vurdering-og-
   * ettklikk): undoes grantClaimOwnership for one verified claim, in one
   * transaction. The claim becomes 'revoked' (claim_token NULL, token expiry
   * now, revoked_at + note), so getClaimByToken, createMagicLink,
   * verifyMagicLink, resendClaimToken and the /eier claimant-address login
   * stop seeing it. Unexpired /eier and /selger login rows (magic_links) for
   * this agent and the claim's address are expired too — unless another
   * verified claim on the agent has the same address.
   *
   * The profile (agents.is_verified/claimed_at/claimed_via,
   * agent_knowledge.data_source) is restored from the pre-grant snapshot only
   * when no other verified claim on the agent remains; otherwise the other
   * owner keeps the stamps (ownerRemains true, restored "kept_other_owner").
   *   - snapshot: is_verified back to the snapshot value; claimed_at/
   *     claimed_via back to the snapshot (the grant only filled them when
   *     claimed_at was empty); data_source back to 'auto' only when the grant
   *     flipped it ('auto' → 'hybrid') and it is still 'hybrid' (an owner
   *     edit since then is kept). restored "snapshot".
   *   - no snapshot (granted before C1): claimed_at/claimed_via are cleared
   *     only when claimed_via is 'claim', 'admin_approval' or 'auto_assessment' (a grant's
   *     stamp); is_verified and data_source are left as they are, since what
   *     they were before cannot be known. restored "partial_no_snapshot".
   */
  revokeClaimOwnership(claimId: string, note?: string):
    | { ok: true; agentId: string; restored: ClaimRevokeRestored; ownerRemains: boolean; sessionsRevoked: number }
    | { ok: false; error: "not_found" | "not_verified" } {
    const db = getDb();
    return db.transaction(() => {
      const claim = db.prepare("SELECT id, agent_id, status, claimant_email, pre_grant_state FROM agent_claims WHERE id = ?").get(claimId) as
        { id: string; agent_id: string; status: string; claimant_email: string | null; pre_grant_state: string | null } | undefined;
      if (!claim) return { ok: false as const, error: "not_found" as const };
      if (claim.status !== "verified") return { ok: false as const, error: "not_verified" as const };
      const now = new Date().toISOString();

      const changed = db.prepare(`
        UPDATE agent_claims SET status = 'revoked', claim_token = NULL, claim_token_expires_at = ?, revoked_at = ?, revoke_note = ?,
               verification_code = NULL, expires_at = ?
         WHERE id = ? AND status = 'verified'
      `).run(now, now, note ?? null, now, claimId);
      if (changed.changes === 0) return { ok: false as const, error: "not_verified" as const };

      const others = db.prepare("SELECT claimant_email FROM agent_claims WHERE agent_id = ? AND status = 'verified' AND id != ?")
        .all(claim.agent_id, claimId) as Array<{ claimant_email: string | null }>;
      const ownerRemains = others.length > 0;

      // Login rows bound to this agent + this claim's address. Kept when
      // another verified claim on the agent has the same address.
      let sessionsRevoked = 0;
      const email = normalizeEmail(claim.claimant_email);
      if (email && !others.some((o) => normalizeEmail(o.claimant_email) === email)) {
        const past = new Date(Date.now() - 1000).toISOString();
        sessionsRevoked = db.prepare(`
          UPDATE magic_links SET expires_at = ?
           WHERE agent_id = ? AND LOWER(TRIM(email)) = ? AND datetime(expires_at) > datetime('now')
        `).run(past, claim.agent_id, email).changes;
      }

      if (ownerRemains) {
        return { ok: true as const, agentId: claim.agent_id, restored: "kept_other_owner" as const, ownerRemains, sessionsRevoked };
      }

      const snap = parseClaimPreGrantState(claim.pre_grant_state);
      if (!snap) {
        db.prepare(`
          UPDATE agents SET claimed_at = NULL, claimed_via = NULL
           WHERE id = ? AND claimed_via IN ('claim', 'admin_approval', 'auto_assessment')
        `).run(claim.agent_id);
        return { ok: true as const, agentId: claim.agent_id, restored: "partial_no_snapshot" as const, ownerRemains, sessionsRevoked };
      }

      db.prepare("UPDATE agents SET is_verified = ?, claimed_at = ?, claimed_via = ? WHERE id = ?")
        .run(snap.is_verified, snap.claimed_at, snap.claimed_via, claim.agent_id);
      if (snap.has_knowledge && snap.data_source === "auto") {
        db.prepare("UPDATE agent_knowledge SET data_source = 'auto' WHERE agent_id = ? AND data_source = 'hybrid'").run(claim.agent_id);
      }
      return { ok: true as const, agentId: claim.agent_id, restored: "snapshot" as const, ownerRemains, sessionsRevoked };
    })();
  }

  getClaimByToken(token: string): { agentId: string; claimantName: string; claimantEmail: string } | null {
    const db = getDb();
    const row = db.prepare(
      `SELECT agent_id, claimant_name, claimant_email, claim_token_expires_at
       FROM agent_claims WHERE claim_token = ? AND status = 'verified'`
    ).get(token) as any;
    if (!row) return null;

    // Reject expired tokens (null expires_at = legacy token, allow for now)
    if (row.claim_token_expires_at && new Date(row.claim_token_expires_at) < new Date()) {
      return null;
    }

    return { agentId: row.agent_id, claimantName: row.claimant_name, claimantEmail: row.claimant_email };
  }

  // ─── Resend claim token (lost login) ─────────────
  resendClaimToken(agentId: string, email: string): { success: boolean; claimToken?: string; error?: string } {
    const db = getDb();
    const claim = db.prepare(
      "SELECT * FROM agent_claims WHERE agent_id = ? AND status = 'verified' AND claimant_email = ?"
    ).get(agentId, email) as any;

    if (!claim) {
      return { success: false, error: "Ingen verifisert krav funnet for denne e-postadressen" };
    }

    const newToken = `claim_${crypto.randomBytes(32).toString("hex")}`;
    const tokenExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE agent_claims SET claim_token = ?, claim_token_expires_at = ? WHERE id = ?").run(newToken, tokenExpiry, claim.id);
    return { success: true, claimToken: newToken };
  }

  // ─── Magic Link Login ─────────────────────────────────

  createMagicLink(email: string): { success: boolean; token?: string; agentId?: string; agentName?: string; error?: string } {
    const db = getDb();

    // Find verified claim for this email
    const claim = db.prepare(
      `SELECT ac.agent_id, ac.claim_token, a.name as agent_name
       FROM agent_claims ac
       JOIN agents a ON a.id = ac.agent_id
       WHERE ac.claimant_email = ? AND ac.status = 'verified'
       ORDER BY ac.verified_at DESC LIMIT 1`
    ).get(email) as any;

    if (!claim) {
      return { success: false, error: "Ingen registrert agent funnet for denne e-postadressen" };
    }

    // Generate a secure magic link token (valid 15 min)
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const id = uuid();

    db.prepare(
      `INSERT INTO magic_links (id, email, token, agent_id, expires_at) VALUES (?, ?, ?, ?, ?)`
    ).run(id, email, token, claim.agent_id, expiresAt);

    return { success: true, token, agentId: claim.agent_id, agentName: claim.agent_name };
  }

  verifyMagicLink(token: string): { success: boolean; agentId?: string; claimToken?: string; claimantName?: string; email?: string; error?: string } {
    const db = getDb();

    const link = db.prepare(
      `SELECT ml.*, ac.claim_token, ac.claimant_name
       FROM magic_links ml
       JOIN agent_claims ac ON ac.agent_id = ml.agent_id AND ac.claimant_email = ml.email AND ac.status = 'verified'
       WHERE ml.token = ? AND ml.used = 0`
    ).get(token) as any;

    // A claim-approval link (owner-portal.ts createOwnerLoginLink,
    // "claim_approval") is only for /magic-link-verify, which burns it and
    // opens a fresh /eier session. Here it is no link at all: logging in to
    // /selger with it, and marking it used, would leave a used, unexpired row
    // that acted as an /eier session for the rest of its 15 minutes.
    if (!link || String(link.id || "").startsWith(CLAIM_APPROVAL_LINK_ID_PREFIX)) {
      return { success: false, error: "Ugyldig eller brukt lenke" };
    }

    if (new Date(link.expires_at) < new Date()) {
      return { success: false, error: "Lenken har utløpt. Be om en ny." };
    }

    // Mark as used
    db.prepare(`UPDATE magic_links SET used = 1 WHERE token = ?`).run(token);

    // Clean up old magic links (older than 1 hour)
    // datetime(expires_at): expires_at is ISO (toISOString) — compare as dates,
    // not as strings against SQLite's space-separated format (S1b punkt 5).
    db.prepare(`DELETE FROM magic_links WHERE datetime(expires_at) < datetime('now', '-1 hour')`).run();

    // Refresh the claim token — extend expiry by 30 days on each successful login
    const crypto = require("crypto");
    const newToken = `claim_${crypto.randomBytes(32).toString("hex")}`;
    const newExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      `UPDATE agent_claims SET claim_token = ?, claim_token_expires_at = ? WHERE agent_id = ? AND claimant_email = ? AND status = 'verified'`
    ).run(newToken, newExpiry, link.agent_id, link.email);

    return {
      success: true,
      agentId: link.agent_id,
      claimToken: newToken,
      claimantName: link.claimant_name,
      email: link.email,
    };
  }

  // ─── Stats ────────────────────────────────────────────

  getKnowledgeStats(): { total: number; enriched: number; claimed: number; autoOnly: number; ownerOrHybrid: number } {
    const db = getDb();
    const total = (db.prepare("SELECT COUNT(*) as c FROM agents").get() as any).c;
    const enriched = (db.prepare("SELECT COUNT(*) as c FROM agent_knowledge").get() as any).c;
    const claimed = (db.prepare("SELECT COUNT(*) as c FROM agent_claims WHERE status = 'verified'").get() as any).c;
    const autoOnly = (db.prepare("SELECT COUNT(*) as c FROM agent_knowledge WHERE data_source = 'auto'").get() as any).c;
    const ownerOrHybrid = (db.prepare("SELECT COUNT(*) as c FROM agent_knowledge WHERE data_source IN ('owner','hybrid')").get() as any).c;

    return { total, enriched, claimed, autoOnly, ownerOrHybrid };
  }

  // ─── Private helpers ─────────────────────────────────────

  // Six digits from the crypto RNG (was Math.random(), finding
  // rfb-claim-kode-kan-gjettes).
  private generateVerificationCode(): string {
    return crypto.randomInt(100000, 1000000).toString();
  }

  private mergeKnowledge(existing: AgentKnowledge, update: Partial<AgentKnowledge>): AgentKnowledge {
    // Owner data always wins over auto data
    return {
      agentId: existing.agentId,
      address: update.address ?? existing.address,
      postalCode: update.postalCode ?? existing.postalCode,
      website: update.website ?? existing.website,
      phone: update.phone ?? existing.phone,
      email: update.email ?? existing.email,
      // Phase 5.4 follow-up (orchestrator-pr-3): explicit `[]` clears the field; `undefined` preserves existing.
      // Previous logic (`update.X?.length ? ...`) silently no-op'd owner-requested clears.
      openingHours: Array.isArray(update.openingHours) ? update.openingHours : existing.openingHours,
      products: Array.isArray(update.products) ? update.products : existing.products,
      about: update.about ?? existing.about,
      specialties: Array.isArray(update.specialties) ? update.specialties : existing.specialties,
      certifications: Array.isArray(update.certifications) ? update.certifications : existing.certifications,
      paymentMethods: Array.isArray(update.paymentMethods) ? update.paymentMethods : existing.paymentMethods,
      deliveryOptions: Array.isArray(update.deliveryOptions) ? update.deliveryOptions : existing.deliveryOptions,
      googleRating: update.googleRating ?? existing.googleRating,
      googleReviewCount: update.googleReviewCount ?? existing.googleReviewCount,
      tripadvisorRating: update.tripadvisorRating ?? existing.tripadvisorRating,
      externalReviews: Array.isArray(update.externalReviews) ? update.externalReviews : existing.externalReviews,
      externalLinks: Array.isArray(update.externalLinks) ? update.externalLinks : existing.externalLinks,
      images: Array.isArray(update.images) ? update.images : existing.images,
      seasonality: Array.isArray(update.seasonality) ? update.seasonality : existing.seasonality,
      deliveryRadius: update.deliveryRadius ?? existing.deliveryRadius,
      minOrderValue: update.minOrderValue ?? existing.minOrderValue,
      dataSource: update.dataSource || existing.dataSource,
      // I-F: spreading a list stored as one string gave one source per letter,
      // and spreading a string or an array into preferences gave one key per
      // character or entry. Only text entries and plain objects are merged.
      autoSources: [...new Set([...textEntries(existing.autoSources), ...textEntries(update.autoSources)])],
      lastEnrichedAt: update.lastEnrichedAt ?? existing.lastEnrichedAt,
      ownerUpdatedAt: update.ownerUpdatedAt ?? existing.ownerUpdatedAt,
      preferences: { ...plainObjectOrEmpty(existing.preferences), ...plainObjectOrEmpty(update.preferences) },
    };
  }

  // S4-A1a: no `google` entry (getAgentInfo above), and with it no invented
  // `reviews: 0` when the count is unknown; the REST card read it from here.
  private buildRatings(knowledge: AgentKnowledge | null): AgentInfoResponse["knowledge"]["ratings"] {
    if (!knowledge) return undefined;
    const ratings: any = {};
    if (knowledge.tripadvisorRating) {
      ratings.tripadvisor = { score: knowledge.tripadvisorRating };
    }
    return Object.keys(ratings).length > 0 ? ratings : undefined;
  }

  /**
   * One JSON column of a read. Integration test 2026-10-17 (I-F): text that
   * does not parse threw out of every reader. A lenient read gives the
   * fallback instead and logs `[knowledge-guard]` with the agent id and the
   * column, never the value: it can hold contact details, and JSON.parse's
   * own message quotes it. A strict read throws, as every read did before.
   */
  private jsonColumn<T>(agentId: string, column: string, text: unknown, fallback: T, mode: "strict" | "lenient"): T {
    if (!text) return fallback;
    if (mode === "strict") return JSON.parse(text as string);
    try {
      return JSON.parse(text as string);
    } catch {
      console.error(`[knowledge-guard] agent ${agentId}: ${column} is not valid JSON, read as empty`);
      return fallback;
    }
  }

  /**
   * agent_knowledge.opening_hours, in both modes (slice T0d). The owner
   * portal stored the «Åpningstider» text as it was typed (e.g.
   * "Lørdag 10–14"), not as JSON, so the strict read of the write path threw
   * on every non-owner write for that profile, and lenient readers dropped
   * the owner's hours. Text that does not parse is read as the text variant
   * openingHoursField already knows — the same value JSON.stringify(text)
   * reads as. Only this column: every other column parses as jsonColumn says.
   */
  private openingHoursColumn(text: unknown): OpeningHour[] {
    if (!text) return [];
    try {
      return JSON.parse(text as string);
    } catch {
      return String(text) as unknown as OpeningHour[];
    }
  }

  private rowToKnowledge(row: any, mode: "strict" | "lenient"): AgentKnowledge {
    const json = <T>(column: string, fallback: T): T =>
      this.jsonColumn(row.agent_id, `agent_knowledge.${column}`, row[column], fallback, mode);
    return {
      agentId: row.agent_id,
      address: row.address,
      postalCode: row.postal_code,
      website: row.website,
      phone: row.phone,
      email: row.email,
      openingHours: this.openingHoursColumn(row.opening_hours),
      products: json("products", []),
      about: row.about,
      specialties: json("specialties", []),
      certifications: json("certifications", []),
      paymentMethods: json("payment_methods", []),
      deliveryOptions: json("delivery_options", []),
      googleRating: row.google_rating,
      googleReviewCount: row.google_review_count,
      tripadvisorRating: row.tripadvisor_rating,
      externalReviews: json("external_reviews", []),
      externalLinks: json("external_links", []),
      images: json("images", []),
      seasonality: json("seasonality", []),
      deliveryRadius: row.delivery_radius || undefined,
      minOrderValue: row.min_order_value || undefined,
      dataSource: row.data_source || "auto",
      autoSources: json("auto_sources", []),
      lastEnrichedAt: row.last_enriched_at,
      ownerUpdatedAt: row.owner_updated_at,
      preferences: json("preferences", {}),
      curatedFields: json("curated_fields", {}),
    };
  }

  /** Phase 4.9a — set or unset a curated-field lock.
   *  Used by rfb-customer-service when applying customer-requested changes. */
  setCuratedFieldLock(
    agentId: string,
    field: string,
    meta: CuratedFieldMeta | null,
  ): void {
    const db = getDb();
    const row = db.prepare("SELECT curated_fields FROM agent_knowledge WHERE agent_id = ?").get(agentId) as { curated_fields?: string } | undefined;
    if (!row) return;
    const current: Record<string, CuratedFieldMeta> = row.curated_fields
      ? JSON.parse(row.curated_fields)
      : {};
    if (meta === null) {
      delete current[field];
    } else {
      current[field] = meta;
    }
    db.prepare("UPDATE agent_knowledge SET curated_fields = ? WHERE agent_id = ?")
      .run(JSON.stringify(current), agentId);
  }

  /** curated_fields column text -> locks; unreadable text reads as "no locks" (as getCuratedFields). */
  private parseCuratedFields(raw: string | null | undefined): Record<string, CuratedFieldMeta> {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  /** Phase 4.9a — get current curated-field locks (used by enrichment-agent
   *  before PUT, and by orchestrator for KPI-reporting). */
  getCuratedFields(agentId: string): Record<string, CuratedFieldMeta> {
    const db = getDb();
    const row = db.prepare("SELECT curated_fields FROM agent_knowledge WHERE agent_id = ?").get(agentId) as { curated_fields?: string } | undefined;
    if (!row || !row.curated_fields) return {};
    try {
      return JSON.parse(row.curated_fields) as Record<string, CuratedFieldMeta>;
    } catch {
      return {};
    }
  }
}

// Singleton
export const knowledgeService = new KnowledgeService();
