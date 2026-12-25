import { Router, Request, Response } from "express";
import { debioStatusShown } from "../services/debio-approval";
import { marketplaceRegistry, type DiscoverMeta } from "../services/marketplace-registry";
import { noProductMatchText, placeInSearch } from "../services/rfb-search-reading";
import { nearFirst } from "../services/rfb-search-widening";
import { getConfig } from "../config/vertical-config";
import { AgentRegistrationSchema, AdminRegistrationSchema, DiscoveryQuerySchema } from "../models/marketplace";
import { interactionLogger } from "../services/interaction-logger";
import { knowledgeService, parseProductPrice, isProductHeader, isProductNoise, productPriceText, productsWriteError, isSingleEmailAddress, CLAIM_CODE_VALID_HOURS, EMAIL_ADDRESS_MAX_LENGTH, formatClaimTime, parseStoredClaimAssessment, type ClaimReviewReason, type SkippedKnowledgeField, type ClaimRateLimitScope, type ClaimCodeRoute, type ClaimResendRefusal } from "../services/knowledge-service";
import { isDebioVerifiedValue, isOrganicClaimUmbrella, stripOrganicCategories, dropOrganicSentences } from "../services/organic-claims";
import { publicAgentText, withheldTextBlocksWrite } from "../services/organic-public";
import { textEntries } from "../utils/text-entries";
import { geocodingService } from "../services/geocoding-service";
import { searchRadiusKm } from "../services/rfb-search-area";
import { marketsAskedFor, producersBesideMarkets } from "../services/rfb-market-search";
import { getDb } from "../database/init";
import { claimBannerWeeklyReport, type ClaimBannerWeek } from "../services/claim-banner-clicks";
import { emailService } from "../services/email-service";
import { deleteAgentProfileTranslations } from "../services/profile-translations";
import { handleInboundEmailWebhook } from "../services/inbound-email-webhook";
import { recordClaimMail, isClaimCrmTrackingEnabled } from "../services/claim-crm-tracking";
import { buildClaimAutoApprovalAudit, parseAuditSinceHours } from "../services/claim-auto-approval-audit";
import { trustScoreService } from "../services/trust-score-service";
import { conversationService, buildRequestMeta } from "../services/conversation-service";
import { slugify } from "../utils/slug";
import { normalizeBmEventTime } from "../utils/bm-event-time";
import { publicListableSql, hasProducerPage, failsProducerRoleGate, ownerPauseEnabled, ownerVisibilityEnforced, isAsPublicView } from "../services/agent-visibility";
import { shownUmbrellaType } from "../services/umbrella-indexability";
import {
  SALGSKANAL_CATEGORY_SLUGS,
  SALGSKANAL_CATEGORY_NAMES,
  type SalgskanalCategorySlug,
} from "../services/salgskanal-matcher";
import { addUtmParams } from "../utils/url-utm";
// normalizeName is aliased: this file already has its own local
// normalizeName() (fuzzy-match helper for /find-match, further down) with
// DIFFERENT rules — the blocklist guard below must use the blocklist's own.
import { isBlocked, add as blocklistAdd, list as blocklistList, remove as blocklistRemove, addManualEntry as blocklistAddManualEntry, BlocklistValidationError, normalizeEmail, normalizeName as blocklistNormalizeName, normalizeDomain as blocklistNormalizeDomain, PROTECTED_DOMAINS as BLOCKLIST_PROTECTED_DOMAINS } from "../services/blocklist-service";
import { mergeFieldProvenance } from "./admin-knowledge";
import { crossSourceAgreement, isAcceptableHomepageEmail, pageMentionsProducer, buildProvenanceSummary, type FieldName, type ProvenanceSummary } from "../services/cross-source-validator";
import { logPlacesCall, getPlacesUsageThisMonth, getPlacesRatingFieldCallsThisMonth, getPlacesAddressFieldCallsThisMonth } from "../services/places-usage-tracker";
import { getDb as getVerticalDb } from "../database/db-factory";
import { findOrgnumberByName } from "../services/brreg-client";
import { checkBrregNameHitAddress } from "../services/brreg-address-guard";
import { rfbPlaceMatchEntity, pickRfbPlace, rfbPlacesTextQuery, formatPlacesMatchGuardLog, placesFieldMask, googleRatingFetchEnabled, placesAddressFetchEnabled, withoutPlacesAddressField } from "../services/places-match";
import { isDisplayablePhone, national8, stripLeadingContactLabel, stripAddressLeadingNoise, looksLikeDateText, classifyPhoneForWrite } from "../services/contact-normalizer";
import { validOwnerOrgNr } from "../services/debio-register-client";
// W40 RFB spot-check write guards (Kvestad Sideri address, Aalan Gård phone).
import { guardAutoPhoneWrite, recordOwnerRelayPhoneAudit, type PhoneWriteVerdict } from "../services/phone-source-write-guard";
import {
  hasStreetAndHouseNumber,
  isRoadDesignationOnlyAddress,
  isStreetAddressPreferredSource,
  canCorrectRoadOnlyAddress,
} from "../services/street-address-parse";
import { ADMIN_CORRECTED, adminCorrectedAddressBlocks, adminCorrectedFieldBlocks } from "../services/admin-corrected-address";
import { adminCorrectedAboutBlocks } from "../services/admin-corrected-about";
import { adminRemovedPhoneBlocks } from "../services/admin-removed-phone";
import { randomUUID } from "crypto";
import {
  isJunkDescription, looksLikeCodeArtifact, hasInternalNote, looksLikeThemeSpam, readableProse, storableName, storableProse,
  organicClaimGateEnabled, hasValidDebioStatus, gateOrganicFieldsForWrite, logOrganicClaimGate,
  REFUSED_ORGANIC_CLAIM_UNVERIFIED, STRIPPED_ORGANIC_CLAIM_UNVERIFIED, type OrganicFieldsGate,
} from "../services/description-quality";
import { readDebioVerified } from "../services/debio-approval";
import { isJunkEmail } from "../services/gardssalg-rfb-enrich";
// Decision 11=A: the claim response shows the farm address masked, the same
// helper the Opplevagent claim page uses; per-IP limit on claim requests.
import { maskEmail } from "../services/gardssalg-claim";
import { BADGE_WITHHELD_RECOMMENDATIONS, CLAIM_RECOMMENDATION_LABELS, isHostedPlatformHost, type ClaimRecommendation } from "../services/claim-domain-rule";
import { createClaimActionLinks, isClaimActionLinksEnabled, isClaimRequestMoreEnabled, isClaimMergeApproveEnabled, type ClaimAction } from "../services/claim-action-link";
import { mergeApproveCandidates } from "../services/claim-merge-approve";
import { claimAssessmentEnabled, waitForClaimAssessmentOutcome, type ClaimAssessment } from "../services/claim-assessment";
import { autoApproveGreenClaim, claimAutoApproveEnabled } from "../services/claim-auto-approve";
import { rfbClaimRequestLimiter } from "../middleware/security";
import { isValidLatLng, resolveSearchRadiusKm, buildSearchNote, formatPlaceLabel } from "../utils/geo-query";
import { capFreeText, capName } from "../utils/free-text";
import { capA2aData } from "../utils/a2a-message";
import { searchCountable, searchTrafficClass } from "../services/search-tracking";
import { resolveRouteIntent, reiseUrlFor } from "../services/route-intent";
import { buildReiseApiRouter } from "./reise-api";
import { setProducerAvailabilityByProductId } from "../services/supply-graph";
import { renderPage, shouldEscalateToRender } from "../services/render-page";
import { normalizeOpeningHours, entryDaysLabel } from "../utils/opening-hours";
import { issueOwnerSessionForSelgerLogin, issueOwnerSessionForClaimVerify } from "./owner-portal";
import { revokeOwnerAccessExceptVerifiedOwners } from "../services/owner-access-revocation";
import { HOMEPAGE_CONTACT_PROVENANCE_EXCLUSION_SQL } from "../services/homepage-contact-provenance";
import { emailWithheldIds, withKnowledgeEmailNull } from "../services/email-reveal-guard";
import { redactEmailsInText, withEmailsRedactedIn } from "../services/email-text-redact";
import { rfbEmailHiddenIds } from "../services/contact-form-only";
import { readPrunedSelgerOpens } from "../services/bot-view-retention";
import { hasContactRetentionMarkers } from "../services/privacy-retention";
import { invalidateAgentGeocode } from "../services/agent-geocode-reset";
import { scheduleRegistrationConfirmation } from "../services/registration-confirmation";
// dev-request 2026-11-10-rfb-registreringer-og-eierkrav-folges-opp (S2).
import { scheduleRegistrationPrecheck } from "../services/registration-precheck";
import { wantsStoredTopUp, notInClause, mergeSample, computeFieldFreshness, hasFreshField } from "./recently-enriched-sample";
import { describeJudgeHttpError } from "../services/judge-error-body";
import {
  publicFieldChoices, publicFieldChoicesForMany, withoutHiddenContact, withoutHiddenFields, publicAgentInfo,
  withoutHiddenCoordinates, hidesPrices, hidesTrust, type PublicFieldChoices,
} from "../owner-features/enforce";
// dev-request 2026-08-20-enrichment-write-pause-mekanisk-gjerde — the
// mechanical fence. `getDb` is passed as a THUNK (never `getDb()`) so a
// getDb() that throws is caught by the guard and fails closed as a 423,
// instead of escaping as a 500 that loses the fail_closed signal.
import {
  DEFAULT_ENRICHMENT_VERTICAL,
  ENRICHMENT_WRITE_PAUSE_HTTP_STATUS,
  enrichmentWritePauseBlock,
  enrichmentWritePauseBlockForAgents,
  normalizeEnrichmentVertical,
  publicEnrichmentWritePausedBody,
  sendEnrichmentWritePausedIfPaused,
  sendPublicEnrichmentWritePausedIfPaused,
} from "../services/enrichment-write-pause";

// ── PR-29 v3: pure helper for Place Details (New) request params ──────────────
// Exported so tests can assert the URL structure without touching the handler.
export function buildPlaceDetailsRequest(
  placeId: string,
  need: { addr: boolean; phone: boolean },
): { url: string; fieldMask: string } {
  const parts: string[] = [];
  if (need.addr) parts.push("formattedAddress");
  if (need.phone) parts.push("internationalPhoneNumber");
  return {
    url: `https://places.googleapis.com/v1/places/${placeId}`,
    fieldMask: parts.join(","),
  };
}

// ─── Public provenance summary (dev-request 2026-07-13-proveniens-transparens-
// side, slice 2) ──────────────────────────────────────────────────────────
// Small, targeted read — deliberately NOT folded into knowledgeService's
// getKnowledge()/getAgentInfo() SELECT (which many other callers share,
// including search-listing rows) so this stays scoped to the two
// entity-detail endpoints below. Returns undefined when there's nothing to
// summarize; callers must omit the `provenance` key entirely in that case.
function getAgentProvenanceSummary(agentId: string): ProvenanceSummary | undefined {
  const db = getDb();
  const row = db
    .prepare("SELECT field_provenance, last_verified_at FROM agent_knowledge WHERE agent_id = ?")
    .get(agentId) as { field_provenance?: string | null; last_verified_at?: string | null } | undefined;
  if (!row) return undefined;
  let parsed: Record<string, unknown> | null = null;
  if (row.field_provenance) {
    try {
      const p = JSON.parse(row.field_provenance);
      if (p && typeof p === "object" && !Array.isArray(p)) parsed = p as Record<string, unknown>;
    } catch {
      /* tolerate junk JSON, same convention as admin-knowledge.ts */
    }
  }
  return buildProvenanceSummary(parsed, row.last_verified_at ?? null);
}

// ─── Marketplace Routes ───────────────────────────────────────
// These are the OPEN endpoints that make Lokal a marketplace.
// Any agent in the world can:
//   1. Register themselves (POST /api/marketplace/register)
//   2. Discover other agents (POST /api/marketplace/discover)
//   3. Search with natural language (GET /api/marketplace/search?q=...)
//
// This is the "DNS for food agents" — the endpoints that external
// AI agents (ChatGPT, Claude, Gemini plugins) will call.

const router = Router();

// ── GET /api/marketplace/reise — corridor discovery ───────────────────
// dev-request 2026-07-25-reisesok…, Fase 2, and the machine surface Fase 6's
// `reise_discover` MCP tool will call.
//
// `sources: ["rfb"]` is closed over and CANNOT be widened by the request.
// /api/* passes straight through the host gates in index.ts, so an endpoint
// that read its source list from the query string would happily serve
// opplevagent rows on rettfrabonden.com. Fase 7 (mat + opplevelser in one
// route) is explicitly a separate slice that «krever arkitekturbeslutning»;
// this one federates nothing.
router.use(buildReiseApiRouter({
  sources: ["rfb"],
  databases: () => ({ rfbDb: getDb() }),
}));

// ── PR-29 v3: per-run cap on Place Details (New) calls to bound approved cost ─
const MAX_DETAILS_CALLS_PER_RUN = 50; // 50 = existing batch slice max → worst-case unchanged

// dev-request 2026-07-03-places-api-cost-reduction, measure 4: quarterly refresh
// window for an agent's Enterprise-tier Places data — same cadence constant as
// dental Phase 2G's PLACES_NO_RETRY_DAYS (src/routes/dental.ts), hoisted to
// module scope for consistency with that pattern.
const ENTERPRISE_REFRESH_DAYS = 90;

// ─── Admin key helper ────────────────────────────────────────
// Accepts ADMIN_KEY or ANALYTICS_ADMIN_KEY so the enrichment
// pipeline can authenticate with the same key used for the dashboard.
function getAdminKey(): string {
  return process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
}

// ─── Ensure agent exists in SQLite for FK constraints ───────
// The marketplace registry keeps agents in-memory (loaded from seed/discovery).
// But agent_claims has a FOREIGN KEY to agents(id). If the agent only exists
// in the registry but not in SQLite, the claim INSERT fails.
// This function ensures the agent row exists before any FK-dependent operation.
function ensureAgentInDb(agentId: string): boolean {
  const db = getDb();
  const exists = db.prepare("SELECT 1 FROM agents WHERE id = ?").get(agentId);
  if (exists) return true;

  // Try to get from registry and insert
  // dev-request 2026-08-03-mikhailo-quarantine-gates: internal DB-sync
  // bookkeeping, not a public listing — includeUnvetted so this can still
  // sync a self_registered/not-yet-vetted agent's row (register() already
  // writes it directly to SQLite, so in practice this branch is unreached
  // for that origin, but the intent here is FK existence, not visibility).
  const agents = marketplaceRegistry.getActiveAgents({ includeUnvetted: true });
  const agent = agents.find((a: any) => a.id === agentId);
  if (!agent) return false;

  // ─── Blocklist gate ────────────────────────────────────────
  // Producers who replied "fjern" to outreach (or sent a GDPR
  // request) are kept in agent_blocklist. Re-discovery from the
  // daily pipeline must not silently re-insert them. We check
  // by name + website + email so partial-info discovery cycles
  // (e.g. only a name and a Facebook page) still hit the block.
  const blockCheck = isBlocked({
    agentId: agent.id,
    name: agent.name,
    website: agent.url,
    email: agent.contactEmail,
  });
  if (blockCheck.blocked) {
    console.log(`[blocklist] refused ensureAgentInDb for ${agent.name} (matched ${blockCheck.matchedBy}=${blockCheck.matchedValue})`);
    return false;
  }

  try {
    db.prepare(`
      INSERT OR IGNORE INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city, categories, trust_score, is_active, is_verified)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      agent.id,
      agent.name,
      agent.description || "",
      agent.provider || "auto-discovered",
      agent.contactEmail || "ukjent@rettfrabonden.com",
      agent.url || `https://rettfrabonden.com/produsent/${slugify(agent.name)}`,
      agent.role || "producer",
      agent.apiKey || `auto_${agent.id}`,
      agent.location?.lat || null,
      agent.location?.lng || null,
      agent.location?.city || null,
      JSON.stringify(agent.categories || []),
      agent.trustScore || 0.5,
      agent.isVerified || 0
    );
    console.log(`[claim] Synced agent ${agent.id} (${agent.name}) to SQLite for FK`);
    return true;
  } catch (err) {
    console.error(`[claim] Failed to sync agent ${agentId} to SQLite:`, err);
    return false;
  }
}

// ─── Helpers: contact block + vCard ──────────────────────────
// Used by /search, /discover (via enrichment) and /vcard endpoint.
// Keeping these inline to avoid a new util module just yet.

type ContactBlock = {
  address?: string;
  postalCode?: string;
  phone?: string;
  email?: string | null;
  website?: string;
  openingHours?: Array<{ day: string; open: string; close: string }>;
  paymentMethods?: string[];
  deliveryOptions?: string[];
  vcardUrl: string;
};

function buildContactBlock(agentId: string, choices?: PublicFieldChoices | null): ContactBlock | null {
  const info = knowledgeService.getAgentInfo(agentId);
  if (!info) return null;
  // S2c-1: without the phone / address the owner hid (choices null = as before).
  const k = withoutHiddenContact(info.knowledge, choices);
  const displayablePhone = isDisplayablePhone(k.phone);
  const hasAnyContact = !!(k.address || displayablePhone || k.email || k.website);
  if (!hasAnyContact) {
    // Still return vcardUrl so clients always have a handle
    return { vcardUrl: `/api/marketplace/agents/${agentId}/vcard` };
  }
  return {
    address: k.address,
    postalCode: k.postalCode,
    phone: displayablePhone ? k.phone : undefined,
    email: k.email,
    website: k.website ? addUtmParams(k.website) : undefined,
    openingHours: k.openingHours,
    paymentMethods: k.paymentMethods,
    deliveryOptions: k.deliveryOptions,
    vcardUrl: `/api/marketplace/agents/${agentId}/vcard`,
  };
}

// dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting,
// S-A5 (RFB REST): the producer e-mail in these answers follows the per-IP
// limit of services/email-reveal-guard.ts — the rfb counter the profile page
// /produsent/:slug uses (switch EMAIL_REVEAL_GUARD_RFB, default off). Over
// the limit, or for CCBot, the e-mail is left out exactly as for a producer
// without one (no new field). In a list each producer with an e-mail counts
// on its own, in list order. Switch on: Cache-Control: private. Switch off:
// nothing changes, headers included. The guard logs ids and counts only.

/** A contact block as buildContactBlock gives it for the same producer without an e-mail. */
function contactBlockWithoutEmail<T extends ContactBlock | null>(block: T): T {
  if (!block || !block.email) return block;
  if (!(block.address || block.phone || block.website)) return { vcardUrl: block.vcardUrl } as T;
  return { ...block, email: null };
}

// S-D2 (dev-request 2026-09-09-…, «Kontaktskjema som valg per profil»): with
// CONTACT_FORM_RFB on, a profile with agents.contact_form_only = 1 has its
// e-mail left out of these answers the same way (rfbEmailHiddenIds,
// services/contact-form-only.ts) and spends no budget. Switch off: the flag
// is not read.

/** The list's contact blocks with the e-mail left out where this request is over the rfb limit or the profile is contact-form-only (switches off: as given). */
function guardContactBlocks<T extends { agentId: string; contact: ContactBlock | null }>(req: Request, res: Response, rows: T[]): { rows: T[]; withheld: ReadonlySet<string> | null } {
  const withheld = rfbEmailHiddenIds(req, res, rows.filter((r) => !!r.contact?.email).map((r) => r.agentId));
  if (!withheld || withheld.size === 0) return { rows, withheld };
  return { rows: rows.map((r) => (withheld.has(r.agentId) ? { ...r, contact: contactBlockWithoutEmail(r.contact) } : r)), withheld };
}

/**
 * S-A6a («fritekst»): a result's agent with an address in its `description`
 * replaced when its e-mail is withheld from this request (services/
 * email-text-redact.ts); as given otherwise (switches off: always).
 */
function withDescriptionEmailWithheld<T extends object>(agent: T, withheld: boolean): T {
  return withheld ? withEmailsRedactedIn(agent, ["description"]) : agent;
}

// dev-request 2026-07-04-rfb-datakvalitet item 1 (description sanitizer,
// render-guard-only slice): /search and /discover return `r.agent` straight
// from marketplaceRegistry's in-memory RegisteredAgent objects, which is a
// SHARED reference — never mutate it in place, or every other reader of
// that same agent (producer cards, other requests) would see the mutation
// too. Instead this returns a shallow copy with a sanitized `description`
// for THIS response only. Mirrors the isDisplayablePhone-style guard used
// elsewhere in this file (buildContactBlock above); never a silent drop —
// logs when it actually suppresses something.
function withSanitizedDescription<T extends { id: string; name: string; description?: string }>(agent: T): T {
  if (agent.description && isJunkDescription(agent.description)) {
    console.log(`[description-guard] suppressed junk description (search/discover) for ${agent.id} (${agent.name})`);
    return { ...agent, description: "" };
  }
  return agent;
}

// RFC 6350 vCard 3.0 — broad compatibility across iOS, Android, Outlook.
function escapeVCard(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

// dev-request 2026-08-19-vcard-tooltip-entity-decode-oppfolging, goal 1:
// vCard 3.0 has no document-level charset declaration of its own. Strictly,
// RFC 2426 (vCard 3.0) DROPPED the per-property `CHARSET` parameter that vCard
// 2.1 (§2.1.2) defined, and defers the character set entirely to the MIME
// `Content-Type` parameter — which this route already sets correctly
// (`text/vcard; charset=utf-8`, see the /agents/:id/vcard handler). So
// `CHARSET=UTF-8` below is NOT "the 3.0 way"; it is a vCard 2.1 carry-over.
// It is kept because it is widely TOLERATED (3.0 parsers ignore unknown
// property parameters) and because Outlook in particular still HONOURS it —
// Outlook and several Android address books otherwise read property values as
// ASCII/latin-1 and render "Bjørnstad Gård" as mojibake. Belt-and-suspenders
// on top of the MIME charset, applied to exactly the properties that carry
// free-form Norwegian text (FN/ORG/NOTE/ADR); the machine-ish fields
// (TEL/EMAIL/URL/GEO/X-LOKAL-*) are ASCII by construction and are left alone.
const VCARD_CHARSET = "CHARSET=UTF-8";
const VCARD_NOTE_PREFIX = `NOTE;${VCARD_CHARSET}:`;

function buildVCard(agentId: string, emailAllowed: (agentId: string) => boolean = () => true): string | null {
  const info = knowledgeService.getAgentInfo(agentId);
  if (!info) return null;
  // S2c-1: the owner's contact / price / trust choices (null = as before).
  const ownerChoices = publicFieldChoices(agentId);
  const { agent: _agent } = info;
  const kShown = withoutHiddenFields(info.knowledge, ownerChoices);
  // S-A5: asked once, before the NOTE line, so S-A6a («fritekst») can replace
  // an address in the about text when the EMAIL line is withheld.
  const emailShown = !!kShown.email && emailAllowed(agentId);
  const k = kShown.email && !emailShown ? withEmailsRedactedIn(kShown, ["about"]) : kShown;
  const agent = withoutHiddenCoordinates(_agent as any, ownerChoices); // Cast for flexibility — agent shape varies
  const lines: string[] = [];
  lines.push("BEGIN:VCARD");
  lines.push("VERSION:3.0");
  lines.push(`FN;${VCARD_CHARSET}:${escapeVCard(agent.name)}`);
  lines.push(`ORG;${VCARD_CHARSET}:${escapeVCard(agent.name)}`);
  if (k.about) lines.push(`${VCARD_NOTE_PREFIX}${escapeVCard(k.about)}`);
  if (isDisplayablePhone(k.phone)) lines.push(`TEL;TYPE=WORK,VOICE:${escapeVCard(k.phone)}`);
  if (emailShown) lines.push(`EMAIL;TYPE=WORK:${escapeVCard(k.email as string)}`);
  if (k.website) lines.push(`URL:${escapeVCard(k.website)}`);
  if (k.address || agent.city) {
    // ADR;TYPE=WORK:;;<street>;<city>;<region>;<postal>;<country>
    const street = k.address ? escapeVCard(k.address) : "";
    const city = agent.city ? escapeVCard(agent.city) : "";
    const postal = k.postalCode ? escapeVCard(k.postalCode) : "";
    lines.push(`ADR;TYPE=WORK;${VCARD_CHARSET}:;;${street};${city};;${postal};Norway`);
  }
  // Products as NOTE appendix (visible in most contact apps)
  if (k.products && Array.isArray(k.products) && k.products.length > 0) {
    const productList = k.products
      .map((p: any) => {
        // Handle object products and plain strings; skip empty/unknown.
        // I-G: the fields are DB JSON — a `product` that is not text reached
        // `.toLowerCase()`, and a boolean or object price was shown as
        // "(true)"; the price is read as parseProductPrice reads it.
        const rawName = typeof p === "string" ? p : (p.name || p.product);
        const name = typeof rawName === "string" ? rawName : "";
        if (!name || name.toLowerCase() === "ukjent") return null;
        let item = name;
        const price = productPriceText(p.price);
        if (price) item += ` (${price})`;
        if (p.seasonal && p.months?.length) item += ` [sesong]`;
        return item;
      })
      .filter(Boolean)
      .join(", ");
    if (productList) {
      const notePrefix = k.about ? escapeVCard(k.about) + "\\n\\nProdukter: " : "Produkter: ";
      // NB: match on the parameterised prefix, not "NOTE:" — the NOTE line now
      // carries CHARSET=UTF-8, so a bare "NOTE:" startsWith would never hit and
      // the about text would be duplicated into a second NOTE property.
      const noteIdx = lines.findIndex(l => l.startsWith(VCARD_NOTE_PREFIX));
      if (noteIdx >= 0) lines[noteIdx] = `${VCARD_NOTE_PREFIX}${notePrefix}${escapeVCard(productList)}`;
      else lines.push(`${VCARD_NOTE_PREFIX}Produkter: ${escapeVCard(productList)}`);
    }
  }
  // GEO field — helps contact apps show location
  if (agent.location?.lat && agent.location?.lng && agent.location.lat !== 0) {
    lines.push(`GEO:${agent.location.lat};${agent.location.lng}`);
  }
  // Google Maps search URL as custom field — AI agents and contact apps can use this
  const mapsParts = [agent.name];
  if (k.address) mapsParts.push(k.address);
  if (agent.city) mapsParts.push(agent.city);
  mapsParts.push("Norge");
  lines.push(`X-LOKAL-MAPS:https://www.google.com/maps/search/${encodeURIComponent(mapsParts.join(", "))}`);
  // Category tag helps contact apps group these
  const catNames = (agent.categories || []).map((c: string) => c.charAt(0).toUpperCase() + c.slice(1));
  lines.push(`CATEGORIES:${getConfig().display_name},${catNames.length ? catNames.join(",") : "Norsk mat"},Produsent`);
  // Producer page URL
  const profileSlug = slugify(agent.name);
  lines.push(`X-LOKAL-PROFILE:https://rettfrabonden.com/produsent/${profileSlug}`);
  lines.push(`X-LOKAL-AGENT-ID:${agent.id}`);
  if (agent.trustScore !== undefined && agent.trustScore !== null && !hidesTrust(ownerChoices)) {
    lines.push(`X-LOKAL-TRUST-SCORE:${Math.round(agent.trustScore * 100)}`);
  }
  lines.push(`REV:${new Date().toISOString()}`);
  lines.push("END:VCARD");
  return lines.join("\r\n") + "\r\n";
}

// dev-request 2026-08-19-vcard-tooltip-entity-decode-oppfolging, goal 1:
// The plain `filename=` parameter is bytes-as-ASCII per RFC 6266, so shipping
// "Bjørnstad.vcf" there hands the client raw non-ASCII with no declared
// encoding and the download lands as "BjÃ¸rnstad.vcf" (or gets rejected).
// Hence a transliterated ASCII fallback for old clients PLUS an RFC 5987
// `filename*` (see utf8FileNameSource below) carrying the real name for
// everything modern.
function asciiSafeFileName(name: string): string {
  const translit = name
    .replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa")
    .replace(/Æ/g, "AE").replace(/Ø/g, "OE").replace(/Å/g, "AA");
  return translit
    // Strip every remaining non-ASCII code point (é, ü, Cyrillic, emoji …) so
    // the result is guaranteed 7-bit …
    .replace(/[^\x00-\x7F]+/g, "")
    // … then collapse everything outside [a-zA-Z0-9_-] to "_", so no quote,
    // semicolon or CR/LF can escape the quoted-string parameter.
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .slice(0, 60) || "agent";
}

// The source string for the RFC 5987 `filename*` half. This used to reuse a
// `safeFileName()` helper whose allowlist was `[a-zA-Z0-9æøåÆØÅ_-]`, which
// collapsed CJK, Cyrillic and accented Latin to "_" BEFORE percent-encoding —
// `vcardContentDisposition("北京")` produced `filename*=UTF-8''_.vcf`, i.e. the
// UTF-8 half destroyed exactly the names it exists to carry. So sanitise the
// ORIGINAL name only as much as safety requires, and let encodeRfc5987() do the
// rest (its output is ASCII by construction, so the header stays 7-bit):
//   - C0/C1 controls + DEL: non-printing; CR/LF here would be header injection.
//   - `/` and `\`: path separators have no business in a filename.
//   - lone (unpaired) surrogates: encodeURIComponent() THROWS on those.
// Everything else — spaces, `æøå`, `é`, `北京`, emoji — is preserved verbatim
// and percent-encoded. Note `"` and `;` need no special casing: they are not
// unreserved, so encodeURIComponent turns them into %22/%3B and they cannot
// escape the header parameter.
function utf8FileNameSource(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/[/\\]/g, "")
    .trim()
    // Cap BEFORE the lone-surrogate strip, so a pair split by the cap is
    // cleaned up by it rather than left dangling for encodeURIComponent.
    // (60 UTF-16 units, the same budget asciiSafeFileName() uses for the ASCII half.)
    .slice(0, 60)
    // Keep well-formed pairs (emoji), drop every unpaired surrogate.
    .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (m) => (m.length === 2 ? m : ""))
    .trim();
  return cleaned || "agent";
}

// RFC 5987 ext-value: percent-encode everything outside attr-char.
// encodeURIComponent already leaves attr-char's alphanumerics, `-._~` alone but
// also passes `!*'()` through, which are NOT attr-char — encode those too. That
// second pass is genuinely reachable: utf8FileNameSource() above preserves the
// original name's punctuation, so a producer called "Kari's (Gård)" really does
// reach here with `'` and `()` in it.
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()!*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

/**
 * Build an RFC 6266-compliant Content-Disposition attachment header:
 * `attachment; filename="<ascii>"; filename*=UTF-8''<pct>`. Clients that
 * understand `filename*` (all current browsers) use the exact original name;
 * older ones fall back to the transliterated ASCII form. PURE.
 */
export function vcardContentDisposition(agentName: string): string {
  const ascii = asciiSafeFileName(agentName) + ".vcf";
  const utf8 = utf8FileNameSource(agentName) + ".vcf";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(utf8)}`;
}

// ─── POST /register — Register a new agent ──────────────────
// A producer, logistics provider, or any food agent can register.
// Returns an API key for future authenticated requests.
//
// Example: A farm's agent registers with:
//   { name: "Aker Gård Agent", role: "producer",
//     skills: [{ id: "sell-vegetables", tags: ["tomater", "poteter"] }],
//     location: { lat: 59.95, lng: 10.77, city: "Oslo" } }

router.post("/register", (req: Request, res: Response) => {
  try {
    // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
    // pause-mekanisk-gjerde; PR review finding 1) ──────────────────────────
    // This route creates an `agents` row whose vertical_id takes the column
    // default 'rfb' — a REAL vertical — so a live RFB pause must cover it too,
    // or "no write lands against a paused vertical regardless of caller" is
    // false for the one caller nobody authenticates. The authoritative check
    // is inside marketplaceRegistry.register(); this is the same check run
    // FIRST so a paused request costs no blocklist lookup and answers with the
    // shared 423 body instead of falling through the generic catch.
    //
    // PUBLIC route ⇒ publicEnrichmentWritePausedBody nulls the operator
    // free-text `reason`: anyone on the internet can call this, and the very
    // next gate below states the convention — "quietly reject without leaking
    // why". Status, `paused` and `fail_closed` still say "retry later". The
    // ADMIN routes keep the full reason (round-2 LOW finding).
    {
      const pauseBlock = enrichmentWritePauseBlock(getDb, DEFAULT_ENRICHMENT_VERTICAL);
      if (pauseBlock) {
        res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(publicEnrichmentWritePausedBody(pauseBlock));
        return;
      }
    }

    const registration = AgentRegistrationSchema.parse(req.body);
    // register() stores name and text with their HTML codes decoded: judge
    // those, in the text gates and in the blocklist lookup further down.
    registration.name = storableName(registration.name);
    registration.description = storableProse(registration.description);

    // dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding
    // (round-3 repo-wide re-search finding): marketplaceRegistry.register()
    // below writes `registration.description` straight into
    // `agents.description` with zero content validation of its own —
    // AgentRegistrationSchema only enforces `min(10)` length. This is the
    // PUBLIC, unauthenticated self-registration endpoint, so this check
    // matters even though a freshly self-registered agent starts
    // quarantined (isVetted:false) pending human review below — the same
    // defect class this dev-request exists to fix, just caught one step
    // earlier than a human reviewer would.
    if (looksLikeCodeArtifact(registration.description)) {
      res.status(400).json({ success: false, error: "description contains code/script artifacts — rejected" });
      return;
    }
    // Daniel 2026-09-03 ("Interne notater skal ikke vises"): same door, same
    // shape, for an enrichment routine's own verification note.
    if (hasInternalNote(registration.description)) {
      res.status(400).json({ success: false, error: "description contains an internal pipeline note — rejected" });
      return;
    }
    // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-beskrivelser.
    if (looksLikeThemeSpam(registration.description)) {
      res.status(400).json({ success: false, error: "description looks like gambling/theme spam (hijacked domain) — rejected" });
      return;
    }

    // dev-request selvregistrering-uten-nettside (F1): the optional
    // registration-only fields. The schema already validated orgNr (9 digits,
    // MOD11) and capped phone / salesPlace; the phone gets the same write
    // guard agent_knowledge.phone uses (shape, not the org.nr, not a date),
    // checked HERE so a bad number is a 400 instead of a silently blank field.
    const orgNr = registration.orgNr ? validOwnerOrgNr(registration.orgNr) : null;
    const phone = registration.phone || null;
    const salesPlace = registration.salesPlace || null;
    if (phone && classifyPhoneForWrite(phone, orgNr).rejected) {
      res.status(400).json({ success: false, error: "Ugyldig telefonnummer" });
      return;
    }
    if (salesPlace && (looksLikeCodeArtifact(salesPlace) || hasInternalNote(salesPlace) || looksLikeThemeSpam(salesPlace))) {
      res.status(400).json({ success: false, error: "salesPlace rejected" });
      return;
    }
    // The registration pre-check reads a registrant's org.nr from the
    // `org_nr:<9 digits>` tag and treats it as self-reported (see
    // services/registration-precheck.ts orgNrTagOfRow / orgNrIsSelfReported).
    // Deliberately NOT written to agents.org_nr: that column is the audited
    // admin/Brreg path. Any org_nr: tag the body carried is replaced by the
    // validated one, so the profile has exactly one.
    const tags = orgNr
      ? [...registration.tags.filter((t) => !/^org_nr:/i.test(String(t))), `org_nr:${orgNr}`]
      : registration.tags;

    // Blocklist gate — quietly reject without leaking why.
    const blocked = isBlocked({
      name: registration.name,
      website: (registration as any).url,
      email: (registration as any).contactEmail,
    });
    if (blocked.blocked) {
      console.log(`[blocklist] refused /register for ${registration.name} (matched ${blocked.matchedBy})`);
      res.status(403).json({ success: false, error: "Registrering ikke tillatt" });
      return;
    }

    // dev-request 2026-08-03-mikhailo-quarantine-gates: this is the PUBLIC
    // self-registration endpoint — anyone on the internet can call it, with
    // zero vetting. Every agent created here is `origin: 'self_registered'`
    // BY CONSTRUCTION (never optional, never inferred from the request body
    // — AgentRegistrationSchema doesn't even have an `origin` field, so a
    // caller cannot spoof this) and starts quarantined (`isVetted: false`,
    // i.e. is_vetted=0) until a human approves it via
    // POST /admin/self-registered-review-approve (routes/admin-agents.ts).
    const agent = marketplaceRegistry.register({ ...registration, tags, origin: "self_registered", isVetted: false });

    // F1: phone and «Hvor selger du?» go to the existing agent_knowledge
    // columns (phone, delivery_options). Best effort — the agent row exists
    // already, so a failure here is logged, never turned into a 500 that
    // would make the registrant retry and create a duplicate.
    if (phone || salesPlace) {
      try {
        knowledgeService.upsertKnowledge(agent.id, {
          ...(phone ? { phone } : {}),
          ...(salesPlace ? { deliveryOptions: [salesPlace] } : {}),
        });
      } catch (err) {
        console.error(`[register] knowledge write failed for ${agent.id}:`, err);
      }
    }

    interactionLogger.log("register", {
      agentId: agent.id,
      metadata: { name: agent.name, role: agent.role, city: agent.location?.city },
      ipAddress: req.ip,
    });

    // Gate 3 (IndexNow): do NOT ping Bing/Yandex from here anymore. Every
    // agent this route creates is self_registered and unvetted (above) — the
    // 2026-07-30 Mikhailo T incident was IndexNow-ping'd within seconds of
    // this endpoint being hit, indexing a spam profile before any human saw
    // it. The ping now fires later, from POST /admin/self-registered-review-
    // approve, once a human has actually looked at the profile and flipped
    // is_vetted to 1 — see that route for the /produsent/<slug> ping.
    res.status(201).json({
      success: true,
      message: "Agent registrert i Lokal-markedsplassen",
      data: {
        id: agent.id,
        apiKey: agent.apiKey, // Store this! Needed for updates
        agentCardUrl: `${getBaseUrl(req)}/api/marketplace/agents/${agent.id}/card`,
        registeredAt: agent.registeredAt,
      },
    });
    // S1 2026-11-10: flagged (REGISTRATION_CONFIRMATION_EMAIL_ENABLED), fire-and-forget, never throws.
    scheduleRegistrationConfirmation({ email: registration.contactEmail, name: registration.name, agentId: agent.id });

    // dev-request 2026-11-10-rfb-registreringer-og-eierkrav-folges-opp (S2):
    // record-only pre-check recommendation, started AFTER the response above
    // (fire-and-forget, never throws; REGISTRATION_PRECHECK_ENABLED="false"
    // is the kill switch). It never changes is_vetted, the response or any
    // e-mail — see services/registration-precheck.ts.
    scheduleRegistrationPrecheck(agent.id);
  } catch (error: any) {
    // A pause that went live between the gate above and the INSERT still ends
    // as a 423, never a 500 — the primitive's own gate is what caught it. The
    // PUBLIC variant, so this late path redacts `reason` exactly like the gate
    // above does; both exits of this route must leak the same amount.
    if (sendPublicEnrichmentWritePausedIfPaused(error, res)) return;
    if (error.name === "ZodError") {
      res.status(400).json({
        success: false,
        error: "Ugyldig registrering",
        details: (error as any).issues ?? error.errors,
      });
    } else {
      res.status(500).json({ success: false, error: "Intern feil" });
    }
  }
});

// ─── POST /discover — Structured agent discovery ─────────────
// Consumer agents call this to find producers matching criteria.
// This is the A2A-compatible discovery endpoint.
//
// Body: { categories: ["vegetables"], tags: ["organic"],
//         location: { lat: 59.92, lng: 10.75 }, maxDistanceKm: 5 }

router.post("/discover", (req: Request, res: Response) => {
  const startTime = Date.now();
  try {
    // dev-request 2026-10-17-integrasjonstest-oppfolging, slice I-Y3 (FUNN
    // rfb-discover-lister-uten-tak): the body is cut as RFB A2A's structured
    // data is (capA2aData, utils/a2a-message.ts), whose query this route
    // shares: `categories`, `tags` and `skills` to their first
    // MAX_NAME_LIST_ITEMS names of at most MAX_NAME_CHARS, and the strings
    // (`query`, `drinkSubcategory`) to MAX_FREE_TEXT_CHARS. discover()
    // compares every entry with every producer's, so 175 000 categories took
    // 45 s on live-like data. The cut comes before the validation, which
    // then reads and reports at most those entries (each invalid entry of a
    // 1 MB list was an issue in the 400 answer). A body within the caps is
    // the same object, so a real search answers as before.
    const query = DiscoveryQuerySchema.parse(capA2aData(req.body));
    // Slice I-Z: our own traffic and probes get the same answer but raise no
    // discovery counter, stay off the interactions feed and start no
    // countable conversation (searchTrafficClass).
    const requestMeta = buildRequestMeta(req);
    const trafficClass = searchTrafficClass({ meta: requestMeta, text: JSON.stringify(query), structured: true });
    const countable = trafficClass === "external";
    // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter, round-3
    // review finding: this route's own docstring documents `tags` as caller
    // input, but it never read discoverMeta.tagsRelaxed — a dropped tag
    // filter (step 4 of discover()) went unreported here, unlike every other
    // discover() caller. See DiscoverMeta for why the drop happens.
    const discoverMeta: DiscoverMeta = {};
    const results = marketplaceRegistry.discover(query, discoverMeta, { trackDiscovery: countable, audience: "ai" });
    const tagsDropped = !!discoverMeta.tagsRelaxed;

    if (countable) {
      interactionLogger.log("discover", {
        query: JSON.stringify({ categories: query.categories, tags: query.tags }),
        resultCount: results.length,
        matchedAgentIds: results.map(r => r.agent.id),
        metadata: { query },
        ipAddress: req.ip,
        durationMs: Date.now() - startTime,
      });
    }

    const ownerChoices = publicFieldChoicesForMany(results.map((r: any) => r.agent.id));
    const { rows: contacts, withheld: emailWithheld } = guardContactBlocks(req, res, results.map((r: any) => ({
      agentId: r.agent.id as string,
      contact: buildContactBlock(r.agent.id, ownerChoices.get(r.agent.id)),
    })));
    const enrichedResults = results.map((r: any, i: number) => ({
      ...r,
      agent: withDescriptionEmailWithheld(withSanitizedDescription(r.agent), emailWithheld?.has(r.agent.id) === true),
      contact: contacts[i]!.contact,
    }));

    // dev-request 2026-07-25 fix 0g(ii): structured discovery is a read-only
    // question too (lokal_discover declares readOnlyHint:true and proxies
    // here). Starting seller conversations is now an explicit opt-in via
    // { start_conversation: true } in the body, same contract as GET /search.
    const conversations: any[] = [];
    if (req.body?.start_conversation === true && results.length > 0) {
      const queryDesc = [query.categories?.join(", "), query.tags?.join(", ")].filter(Boolean).join(" — ") || "strukturert søk";
      for (const r of results.slice(0, 2)) {
        try {
          const conv = conversationService.startConversation({
            sellerAgentId: r.agent.id,
            queryText: queryDesc,
            source: "api",
            requestMeta, // (item 3) internal-traffic classification
            // Slice I-Z: a probe or spam is no countable conversation. The
            // answer lists only the ids, so it is the same either way (GET
            // /search's lists messageCount, which the class would change).
            trafficClass,
            autoRespond: true,
          });
          conversations.push({ conversationId: conv.id, sellerAgentId: r.agent.id });
        } catch { /* non-critical */ }
      }
    }

    res.json({
      success: true,
      count: enrichedResults.length,
      query: {
        role: query.role,
        categories: query.categories,
        tags: query.tags,
        maxDistanceKm: query.maxDistanceKm,
      },
      // Same shape /search and discoverExperiencesRelaxed() (OpplevAgent) use:
      // present only when a filter was actually dropped.
      relaxed_filters: tagsDropped ? ["tags"] : undefined,
      note: buildSearchNote({ tagsDropped }),
      results: enrichedResults,
      conversations,
    });
  } catch (error: any) {
    if (error.name === "ZodError") {
      res.status(400).json({ success: false, error: "Ugyldig søk", details: (error as any).issues ?? error.errors });
    } else {
      res.status(500).json({ success: false, error: "Intern feil" });
    }
  }
});

// ─── GET /search?q=... — Natural language search ─────────────
// The "Google-like" endpoint. Consumer agents send a text query,
// we parse it and return matching agents.
//
// Example: GET /search?q=ferske+økologiske+grønnsaker+nær+Grünerløkka

router.get("/search", async (req: Request, res: Response) => {
  const frontendLat = parseFloat(req.query.lat as string);
  const frontendLng = parseFloat(req.query.lng as string);
  const hasBrowserCoords = isValidLatLng(frontendLat, frontendLng);

  // dev-request 2026-07-25 fix 0f: `q` is OPTIONAL when lat+lng are supplied.
  // Coordinates alone ("what is near me?") is a complete, valid search — this
  // endpoint used to hard-400 without ?q=, so proximity search was impossible
  // without first typing a place name.
  // Slice I-Y: at most MAX_FREE_TEXT_CHARS of `q` are read, cut at a word
  // boundary (utils/free-text.ts), before route intent, parser and geocoder.
  const q = capFreeText(typeof req.query.q === "string" ? req.query.q : "");
  if (!q && !hasBrowserCoords) {
    res.status(400).json({
      success: false,
      error: "Mangler ?q= parameter (eller ?lat=&lng= for nærhetssøk)",
    });
    return;
  }

  // ── Fase 3c: route intent, exposed rather than acted on ───────────
  // The HTML page (/sok) REDIRECTS on a recognised route. This JSON endpoint
  // must not: an agent that asked for search results and got a 302 to a travel
  // page would simply break. So the route is reported alongside the ordinary
  // results, and the caller decides. The ordinary search still runs in full,
  // which is also the fall-through when the route turns out not to be one.
  let routeSuggestion: {
    from: string; to: string; separation_km: number; url: string;
  } | undefined;
  if (q) {
    try {
      const ri = await resolveRouteIntent(q, {
        // STRICT whole-string resolver — see the contract in route-intent.ts.
        geocode: async (place: string) => {
          const g = await geocodingService.geocodePlaceForBackfill(place);
          return g ? { lat: g.lat, lng: g.lng } : null;
        },
      });
      if (ri.ok) {
        routeSuggestion = {
          from: ri.route.from.query,
          to: ri.route.to.query,
          separation_km: ri.route.separation_km,
          url: reiseUrlFor(ri.route, "/api/marketplace/reise"),
        };
      }
    } catch (err) {
      console.error("[route-intent] search detection failed, falling through:", err);
    }
  }

  // Parse natural language into structured query (categories, tags, product terms)
  const parsed = marketplaceRegistry.parseNaturalQuery(q);
  // dev-request 2026-07-25 fix 0e: «nær meg» is an intent, not noise.
  const proximityIntent = !!(parsed as any)._proximityIntent;

  // ── Location resolution (priority order) ──
  // 1. Frontend geolocation (user clicked "Nær meg")
  // 2. Location extracted from query text via geocoding ("tomat i Nesbyen")
  // 3. No location → results from whole country

  const heleNorge = req.query.heleNorge === "true"; // explicit opt-out of geo filter

  let geoSource = "none";
  let geoPlaceLabel: string | undefined;
  // The text names a fylke: discover() counts a producer by its fylke, not by distance.
  let fylker: readonly string[] | undefined;

  if (!heleNorge) {
    if (hasBrowserCoords) {
      // User's browser geolocation
      parsed.location = { lat: frontendLat, lng: frontendLng };
      parsed.maxDistanceKm = resolveSearchRadiusKm(req.query.radius);
      geoSource = "browser";
      geoPlaceLabel = "din posisjon";
    } else if (!parsed.location && q) {
      // Try to extract place name from query and geocode it
      const geoResult = await placeInSearch(parsed, q);
      if (geoResult) {
        parsed.location = { lat: geoResult.lat, lng: geoResult.lng };
        parsed.maxDistanceKm = searchRadiusKm(geoResult, (parsed as any)._nameQuery);
        geoSource = geoResult.source;
        geoPlaceLabel = formatPlaceLabel(geoResult.name);
        if (geoResult.fylker) (parsed as any)._fylker = fylker = geoResult.fylker;
      }
    }
  }

  // dev-request 2026-07-25 fix 0e: the user asked for "near me" but we have no
  // position — say so instead of silently returning a nationwide trust-ranked
  // list. Clients (web, MCP, any AI assistant) can act on this by asking for
  // or supplying coordinates.
  const needsLocation = proximityIntent && !parsed.location && !heleNorge;

  // Preserve internal fields through schema parsing (Zod strips unknown fields)
  const productTerms = parsed._productTerms;
  const nameQuery = (parsed as any)._nameQuery;
  const named = (parsed as any)._named;
  // The words no category explains («sjokolade»), looked up in the product
  // names (discover() step 3c). Without them they set no filter here, and the
  // answer was the standard list.
  const unknownTerms = (parsed as any)._unknownTerms;
  const requestedLimit = parseInt(req.query.limit as string) || 20;
  const query = DiscoveryQuerySchema.parse({
    ...parsed,
    limit: requestedLimit,
    offset: parseInt(req.query.offset as string) || 0,
  });
  if (productTerms) (query as any)._productTerms = productTerms;
  if (nameQuery) (query as any)._nameQuery = nameQuery;
  if (named) (query as any)._named = named;
  if (unknownTerms) (query as any)._unknownTerms = unknownTerms;
  if (fylker) (query as any)._fylker = fylker;

  const startTime = Date.now();
  // REVIEW FOLLOW-UP B1: discover() can widen a NAME search past the caller's
  // radius all on its own (nothing in range → keep the far-away name matches).
  // The auto-expand ladder below never runs in that case (wasNameMatch
  // short-circuits it), so without this out-param the response would keep
  // claiming geoFiltered:true for results hundreds of km outside the radius.
  const discoverMeta: DiscoverMeta = {};
  // Slice I-Z: our own traffic and probes get the same answer but raise no
  // discovery counter and stay off the interactions feed (searchCountable),
  // as POST /a2a already did with its `countable`.
  const countable = searchCountable({ meta: buildRequestMeta(req), text: q });
  // S2c-2 (dev-request 2026-10-22-rfb-mine-valg-eierbrytere): this REST API
  // is what AI agents call (openapi.json, GPT actions), so a profile hidden
  // from AI assistants is left out, as on MCP. The /sok web page is not this.
  // The markets the text asks for («bondens marked oslo»), before the producers.
  const markets = marketsAskedFor(q, hasBrowserCoords ? { lat: frontendLat, lng: frontendLng } : null, "ai");
  // Words no product name matches: the producers near the place are then no
  // answer to them, as on /sok (rfb-sok-search.ts), and the search looks further.
  const search = (step: typeof query, meta: DiscoverMeta) => {
    const found = marketplaceRegistry.discover(step, meta, { trackDiscovery: countable && markets.length === 0, audience: "ai", countUnmatched: false });
    return meta.unmatchedTerms ? [] : found;
  };
  let results = search(query, discoverMeta);
  let lastMeta = discoverMeta;
  if (markets.length > 0) results = producersBesideMarkets(results, query, discoverMeta);
  const nearIds = new Set(discoverMeta.geoRelaxed ? [] : results.map(r => r.agent.id));

  // ── Auto-expanding radius ──
  // If geo-filtered and too few results, widen the search automatically.
  // This handles rural areas where 30km might only have 1-2 sellers.
  // Never more than the caller asked for: with limit=1 every search was widened
  // to all of Norway and said «Ingen treff nær …» (2026-12-25).
  const MIN_RESULTS = fylker ? 1 : Math.min(3, query.limit);
  const RADIUS_STEPS = [50, 100, 200]; // km

  // Don't expand if we got results from a name-based search — those are exact
  // (or fuzzy-but-already-geo-filtered) matches.
  //
  // dev-request 2026-09-06-dedup-sokeendepunkt-geo-fallback-tynt-befolket:
  // this used to recognise ONLY the strict match's reason prefix
  // ("Navnematch: …"), not the relaxed/fuzzy layer's ("Mulig navnematch:
  // …") — so a fuzzy-but-CORRECT single hit (discover()'s own
  // filterNameCandidatesByGeo already confirmed it is inside the caller's
  // radius) still counted as "too few results" and fell into the ladder
  // below. Once inside, the ladder rebuilds a fresh query object at each
  // step — `_nameQuery` is never part of `parsed` (Zod strips unknown keys)
  // and, unlike `_productTerms`, was never re-attached — so every
  // widened/no-geo `discover()` call ran completely NAME-BLIND and could
  // replace the real fuzzy match with an unrelated nearby producer: measured
  // live, `q=Gardås Skogen Flesberg` found the real "Gardås Skogen" row
  // (Lampeland, matchedCount 2/3, well inside a 15 km radius) via the fuzzy
  // layer, then the ladder — misfiring on this exact prefix check — widened
  // anyway and returned "Eiker Hjort" (23 km away, zero name overlap)
  // instead. Recognising "Mulig navnematch" here too means a name match
  // discover() already confirmed is skipped straight past the ladder, same
  // as a strict match always was — no widened/no-geo call, so `_nameQuery`
  // is never at risk of being dropped in the first place. (Re-attaching
  // `_nameQuery` on the ladder's own rebuilt queries, as routes/seo.ts's
  // near-identical ladder does, was tried first and reverted: it also lets
  // an UNAMBIGUOUS in-range fuzzy match — the "0d" `gårdsutsalg i Agder`
  // case, one real match plus 3 same-word far-away namesakes — survive all
  // the way to the fully unbounded no-geo call, where the namesakes come
  // back too, undoing the exact namesake-pollution fix 0d shipped. This
  // narrower fix — stop the ladder from running at all once discover() has
  // ALREADY answered inside the radius — has no such failure mode.)
  const wasNameMatch = nameQuery && results.length > 0 &&
    results[0]?.matchReasons?.some((r: string) => r.startsWith("Navnematch") || r.startsWith("Mulig navnematch"));

  // dev-request 2026-07-25 fix 0b: track what the auto-expand actually did.
  // Before this, the expansion built a NEW query object and never touched
  // `parsed`, so line ~579 still reported geoFiltered:true after the geo
  // filter had been dropped entirely. Live proof 2026-07-25: `honning Vadsø`
  // returned Tønsberg / Melhus / Røros with geoFiltered:true,
  // geoSource:"hardcoded" and no note whatsoever.
  let appliedRadiusKm = parsed.maxDistanceKm;
  // Seeded from discover()'s own relaxation (B1) so the name-search path and
  // the auto-expand path report identically.
  let geoDropped = !!discoverMeta.geoRelaxed && markets.length === 0;
  // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter: seeded from
  // the first call, but RE-CAPTURED at every ladder step below — tag-filter
  // membership is monotonic in the candidate set, so a query can legitimately
  // go from "tags dropped" (narrow radius, zero tag matches) to "tags
  // genuinely applied" (wider radius, real matches) as the ladder widens.
  // Independent review (PR #823) caught this stale-flag case live: a query
  // whose first (narrow) discover() call dropped the tag filter, then found
  // a genuine tag match only after the ladder widened, still reported
  // relaxed_filters:["tags"] for a result that WAS honestly tag-filtered.
  let tagsDropped = !!discoverMeta.tagsRelaxed;

  // A fylke has no wider circle to try (as in rfb-sok-search.ts).
  if (parsed.location && results.length < MIN_RESULTS && !heleNorge && !wasNameMatch && markets.length === 0) {
    // Only ever WIDEN. RADIUS_STEPS is a fixed ladder, so a caller who asked
    // for 90 km used to be silently narrowed to 50 km on the first step.
    const steps = fylker ? [] : RADIUS_STEPS.filter(r => r > (parsed.maxDistanceKm ?? 0));
    for (const expandedRadius of steps) {
      if (results.length >= MIN_RESULTS) break;
      const expandedQuery = DiscoveryQuerySchema.parse({
        ...parsed,
        maxDistanceKm: expandedRadius,
        limit: requestedLimit,
        offset: 0,
      });
      if (productTerms) (expandedQuery as any)._productTerms = productTerms;
      if (named) (expandedQuery as any)._named = named;
      if (unknownTerms) (expandedQuery as any)._unknownTerms = unknownTerms;
      const expandedMeta: DiscoverMeta = {};
      results = search(expandedQuery, expandedMeta);
      lastMeta = expandedMeta;
      appliedRadiusKm = expandedRadius;
      tagsDropped = !!expandedMeta.tagsRelaxed;
    }

    // Last resort: no geo filter at all (show whole country)
    if (results.length < MIN_RESULTS) {
      const noGeoQuery = DiscoveryQuerySchema.parse({
        ...parsed,
        location: undefined,
        maxDistanceKm: undefined,
        limit: requestedLimit,
        offset: 0,
      });
      if (productTerms) (noGeoQuery as any)._productTerms = productTerms;
      if (named) (noGeoQuery as any)._named = named;
      if (unknownTerms) (noGeoQuery as any)._unknownTerms = unknownTerms;
      const noGeoMeta: DiscoverMeta = {};
      const all = search(noGeoQuery, noGeoMeta);
      results = nearFirst(results, lastMeta, all, noGeoMeta, query.limit);
      lastMeta = noGeoMeta;
      tagsDropped = !!noGeoMeta.tagsRelaxed;
      geoDropped = true;
      appliedRadiusKm = undefined;
    }
  }

  if (countable) {
    interactionLogger.log("search", {
      query: q,
      resultCount: results.length,
      matchedAgentIds: results.map(r => r.agent.id),
      metadata: { parsed, geoSource },
      ipAddress: req.ip,
      durationMs: Date.now() - startTime,
    });
  }

  // Slugify for profile links
  const slug = (text: string) => text.normalize("NFC").toLowerCase()
    .replace(/\u00e6/g, "ae").replace(/\u00f8/g, "o").replace(/\u00e5/g, "a")
    .replace(/\u00e4/g, "a").replace(/\u00f6/g, "o").replace(/\u00fc/g, "u")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

  const BASE_URL = process.env.BASE_URL || "https://rettfrabonden.com";

  const ownerChoices = publicFieldChoicesForMany(results.map((r: any) => r.agent.id));
  const { rows: contacts, withheld: emailWithheld } = guardContactBlocks(req, res, results.map((r: any) => ({
    agentId: r.agent.id as string,
    contact: buildContactBlock(r.agent.id, ownerChoices.get(r.agent.id)),
  })));
  const enrichedResults = results.map((r: any, i: number) => {
    const choices = ownerChoices.get(r.agent.id);
    const contact = contacts[i]!.contact;
    // Skive A2: no profile link for roles whose /produsent/<slug> 404s.
    const profileUrl = failsProducerRoleGate(r.agent.role, false)
      ? undefined
      : `${BASE_URL}/produsent/${slug(r.agent.name)}`;

    // Include products with prices for all results (essential for AI agents)
    const info = knowledgeService.getAgentInfo(r.agent.id);
    const k = info?.knowledge;
    let products: any[] | undefined;
    if (Array.isArray(k?.products) && k.products.length) {
      products = k.products
        .filter((p: any) => {
          const n = (p.name || "").trim();
          return n && !isProductHeader(n) && !isProductNoise(n);
        })
        .map((p: any) => {
          const { cleanName, price } = parseProductPrice(p);
          return {
            name: cleanName,
            category: p.category !== "other" ? p.category : undefined,
            price: hidesPrices(choices) ? undefined : price || p.price || undefined,
            seasonal: p.seasonal || undefined,
            organic: p.organic || undefined,
          };
        });
    }

    return {
      ...r,
      agent: withDescriptionEmailWithheld(withSanitizedDescription(r.agent), emailWithheld?.has(r.agent.id) === true),
      contact,
      profileUrl,
      products,
      productsCount: products?.length || 0,
    };
  });

  // ─── Auto-start conversations with top matches ────────────
  // Only for bot/agent traffic — not for humans browsing the site.
  // ChatGPT Custom GPT, OpenAI agents, etc. have identifiable UA strings.
  // Humans use the /sok frontend which calls discover() directly.
  //
  // dev-request 2026-07-25 fix 0g(ii) — SECURITY. This fired for EVERY
  // JSON-accepting client, which is every MCP/AI caller (src/mcp/server.ts's
  // lokal_search proxies straight to this endpoint, and it too declares
  // readOnlyHint:true). An assistant merely exploring on a traveller's behalf
  // therefore opened seller conversations with up to two farmers who had asked
  // for none of it. Search is read-only by default now; a caller that
  // genuinely wants to reach the producer opts in with ?start_conversation=true.
  // The intentional, user-initiated write paths are untouched: POST /a2a
  // message/send (a buyer agent addressing a seller), the /sok page's own
  // "a human actually searched here" log, and the cart/order flow.
  const wantsConversation = String(req.query.start_conversation ?? "").toLowerCase() === "true";
  const ua = (req.headers["user-agent"] || "").toLowerCase();
  const acceptHeader = (req.headers["accept"] || "").toLowerCase();
  // Treat all JSON-accepting clients as agents (ChatGPT JIT plugin, MCP clients, etc.)
  // The /sok frontend uses its own discover() call, not this endpoint.
  const isAgent = acceptHeader.includes("application/json")
    || ua.includes("gpt") || ua.includes("openai") || ua.includes("claude")
    || ua.includes("bot") || ua.includes("agent") || ua.includes("python")
    || ua.includes("node-fetch") || ua.includes("axios") || ua.includes("httpie");

  const conversations: any[] = [];
  if (wantsConversation && isAgent && results.length > 0) {
    for (const r of results.slice(0, 2)) {
      try {
        const conv = conversationService.startConversation({
          sellerAgentId: r.agent.id,
          queryText: q,
          source: "api",
          requestMeta: buildRequestMeta(req), // (item 3) internal-traffic classification
          autoRespond: true,
        });
        conversations.push({
          conversationId: conv.id,
          sellerAgentId: r.agent.id,
          sellerAgentName: conv.sellerAgentName,
          messageCount: conv.messages.length,
        });
      } catch { /* non-critical */ }
    }
  }

  const safeQuery = q.replace(/<[^>]*>/g, "").replace(/javascript:/gi, "");
  const geoFiltered = !!parsed.location && !heleNorge && !geoDropped;
  if (geoDropped) appliedRadiusKm = undefined;

  res.json({
    success: true,
    query: safeQuery,
    // When geo was dropped, the echoed `parsed` must not claim a location
    // either — it is the block AI clients read to explain the result set.
    parsed: {
      ...parsed,
      location: geoDropped ? undefined : parsed.location,
      maxDistanceKm: geoDropped || fylker ? undefined : appliedRadiusKm,
      _fylker: geoDropped ? undefined : fylker,
      _nameQuery: nameQuery || undefined,
      _proximityIntent: proximityIntent || undefined,
    },
    geoFiltered,
    geoSource: geoDropped ? "none" : geoSource,
    // Fase 3c: present ONLY when both endpoints resolved and are far enough
    // apart to be a journey. Absent is the normal case. Callers that ignore it
    // keep the exact behaviour they had before this field existed.
    route_suggestion: routeSuggestion,
    // Honest radius actually applied (may be wider than the one requested,
    // because of the auto-expand ladder above).
    geoRadiusKm: geoFiltered && !fylker ? appliedRadiusKm : undefined,
    // Same shape discoverExperiencesRelaxed() already uses on OpplevAgent.
    relaxed_filters: geoDropped || tagsDropped
      ? [...(geoDropped ? ["geo"] : []), ...(tagsDropped ? ["tags"] : [])]
      : undefined,
    needs_location: needsLocation || undefined,
    note: results.length === 0 && markets.length === 0 && lastMeta.unmatchedTerms ? noProductMatchText(lastMeta.unmatchedTerms)
      : buildSearchNote({ geoDropped, geoPlaceLabel, needsLocation, nameQuery, tagsDropped, nearCount: results.filter(r => nearIds.has(r.agent.id)).length }),
    // Present only when the text asks for a market by name.
    markets: markets.length > 0 ? markets.map((m) => ({
      id: m.id, name: m.name, type: m.type, city: m.city || undefined, description: m.description || undefined, distanceKm: m.distanceKm,
      nextMarketDay: m.next ?? null, profileUrl: `${BASE_URL}/produsent/${m.slug}`,
    })) : undefined,
    count: enrichedResults.length,
    results: enrichedResults,
    conversations,
  });
});

/**
 * The platform's own admin-key read (never an admin's «Vis som offentlig»
 * view). card/info/vcard/trust still serve a merged-away duplicate to it.
 */
function isAdminRead(req: Request): boolean {
  const adminKey = getAdminKey();
  return !!adminKey && req.headers["x-admin-key"] === adminKey && !isAsPublicView();
}

// ─── GET /agents/:id/vcard — Download vCard for contacts ─────
// Returns a standard RFC 6350 vCard 3.0 payload so buyers can
// tap "add to contacts" straight from a chat answer.

router.get("/agents/:id/vcard", (req: Request, res: Response) => {
  const agentId = req.params.id as string;
  // dev-request 2026-08-03-mikhailo-quarantine-gates (Gate 1 extension):
  // 404 exactly like an unknown id for a not-yet-vetted self-registered
  // agent — see isQuarantinedFromPublicView's own comment for the reasoning.
  // No audience "ai" (dev-request 2026-12-05-rfb-produsentkort-foelger-ki-bryteren):
  // the vCard is the "add to contacts" file a person saves on their phone,
  // not an AI read surface; visibility.profile still applies.
  if (marketplaceRegistry.isQuarantinedFromPublicView(agentId, { allowMergedDuplicate: isAdminRead(req) })) {
    res.status(404).json({ success: false, error: "Agent ikke funnet" });
    return;
  }
  // S-A5: the EMAIL line follows the rfb per-IP limit (see guardContactBlocks);
  // S-D2: no EMAIL line for a contact-form-only profile (CONTACT_FORM_RFB on).
  let emailGuarded = false;
  const vcard = buildVCard(agentId, (id) => {
    emailGuarded = true;
    return !rfbEmailHiddenIds(req, res, [id])?.has(id);
  });
  if (!vcard) {
    res.status(404).json({ success: false, error: "Agent ikke funnet" });
    return;
  }
  if (!emailGuarded) emailWithheldIds(req, res, "rfb", []); // switch on: Cache-Control: private all the same
  const info = knowledgeService.getAgentInfo(agentId);
  const contentDisposition = vcardContentDisposition(info?.agent.name || "agent");

  // Slice I-Z: not for our own traffic or a probe (searchCountable).
  if (searchCountable({ meta: buildRequestMeta(req) })) {
    interactionLogger.log("view", {
      agentId: agentId,
      metadata: { type: "vcard_download", buyerAgent: req.headers["x-agent-id"] as string },
      ipAddress: req.ip,
    });
  }

  res.setHeader("Content-Type", "text/vcard; charset=utf-8");
  res.setHeader("Content-Disposition", contentDisposition);
  res.send(vcard);
});

// ─── GET /agents/:id/card — Individual agent card (A2A) ──────
// Standard A2A agent card enriched with knowledge data.
// This is the main endpoint AI agents use to learn about a producer,
// so it must include everything: contact, products, hours, certs, links.

router.get("/agents/:id/card", (req: Request, res: Response) => {
  const agentId = req.params.id as string;
  // dev-request 2026-08-03-mikhailo-quarantine-gates (Gate 1 extension):
  // this is "the main endpoint AI agents use to learn about a producer" —
  // 404 exactly like an unknown id for a not-yet-vetted self-registered
  // agent, same as /produsent/:slug.
  // dev-request 2026-12-05-rfb-produsentkort-foelger-ki-bryteren: the owner's
  // visibility.ai_assistants choice applies too (audience "ai", like the
  // per-agent A2A card route in a2a.ts). The one exception is the platform's own
  // admin-key read (cs-change-requests confirming a change): it skips only the
  // AI audience and the merged-duplicate rule — the rest of the quarantine,
  // pause and visibility.profile still apply. An
  // admin's «Vis som offentlig» view (?as_public=1, the switch probe) is a
  // public read and keeps the AI audience.
  if (marketplaceRegistry.isQuarantinedFromPublicView(agentId, isAdminRead(req) ? { allowMergedDuplicate: true } : { audience: "ai" })) {
    res.status(404).json({ error: "Agent ikke funnet" });
    return;
  }
  const card = marketplaceRegistry.getAgentCard(agentId) as any;
  if (!card) {
    res.status(404).json({ error: "Agent ikke funnet" });
    return;
  }

  // S2c-1: the owner's contact / price / trust choices (null = as before).
  const ownerChoices = publicFieldChoices(agentId);
  if (hidesTrust(ownerChoices) && card["x-lokal"]) delete card["x-lokal"].trustScore;

  // Enrich with knowledge data so AI agents get the full picture
  const info = knowledgeService.getAgentInfo(agentId);
  if (info) {
    const k = withoutHiddenFields(info.knowledge as any, ownerChoices);
    const agent = info.agent as any;
    const cityName = agent.city || agent.location?.city || "";

    // Contact info block — critical for AI agents recommending businesses
    const contact: any = {};
    if (k.address) contact.address = k.address;
    if (k.postalCode) contact.postalCode = k.postalCode;
    if (cityName) contact.city = cityName;
    contact.country = "Norway";
    if (isDisplayablePhone(k.phone)) contact.phone = k.phone;
    // S-A5: the e-mail follows the rfb per-IP limit (see guardContactBlocks);
    // S-D2: left out for a contact-form-only profile (CONTACT_FORM_RFB on).
    const emailWithheld = rfbEmailHiddenIds(req, res, k.email ? [agentId] : []);
    if (k.email && !emailWithheld?.has(agentId)) contact.email = k.email;
    // S-A6a («fritekst»): withheld, an address in the card's description and
    // x-lokal.about (set below) is replaced too.
    const freeTextWithheld = !!k.email && emailWithheld?.has(agentId) === true;
    if (freeTextWithheld && typeof card.description === "string") card.description = redactEmailsInText(card.description);
    if (k.website) contact.website = addUtmParams(k.website);
    if (Object.keys(contact).length > 1) card.contact = contact;

    // Products — the core of what this producer offers
    if (k.products && Array.isArray(k.products) && k.products.length > 0) {
      card.products = k.products
        .map((p: any) => {
          if (typeof p === "string") return { name: p };
          const item: any = {};
          if (p.name) item.name = p.name;
          if (p.category) item.category = p.category;
          if (p.price) item.price = p.price;
          if (p.seasonal) item.seasonal = p.seasonal;
          if (p.months) item.availableMonths = p.months;
          if (p.organic) item.organic = true;
          return Object.keys(item).length > 0 ? item : null;
        })
        .filter(Boolean);
    }

    // Opening hours
    if (k.openingHours && Array.isArray(k.openingHours) && k.openingHours.length > 0) {
      card.openingHours = k.openingHours;
    } else if (typeof k.openingHours === "string" && k.openingHours) {
      card.openingHours = k.openingHours;
    }

    // Certifications, specialties, payment, delivery
    // PR-95: certifications list is already relabel-by-debio_verified in
    // knowledgeService.getAgentInfo. Also expose `debioVerified` as a
    // first-class boolean so the frontend can render the badge separately.
    if (k.certifications?.length) card.certifications = k.certifications;
    if (info.agent.debioVerified === true) card.debioVerified = true;
    if (k.specialties?.length) card.specialties = k.specialties;
    if (k.paymentMethods?.length) card.paymentMethods = k.paymentMethods;
    if (k.deliveryOptions?.length) card.deliveryOptions = k.deliveryOptions;

    // Tier 2: seasonality, images, delivery details
    if (k.seasonality?.length) card.seasonality = k.seasonality;
    if (k.images?.length) card.images = k.images;
    if (k.deliveryRadius != null) card.deliveryRadius = k.deliveryRadius;
    if (k.minOrderValue != null) card.minOrderValue = k.minOrderValue;

    // No Google rating (googleRating, googleReviewCount and its invented 0):
    // getAgentInfo no longer carries it, because passing it on is "reshare"
    // under Google's Places terms (dev-request 2026-10-16-rfb-strukturerte-
    // data-tredjepartsrating-og-places-treffvakt, S4-A1a).

    // About text (richer than description)
    if (k.about) card["x-lokal"].about = freeTextWithheld ? redactEmailsInText(k.about) : k.about;

    // A2A protocol versioning
    card.schemaVersion = agent.schemaVersion || "urn:a2a:1.0";
    card.agentVersion = agent.agentVersion || 1;

    // Useful links for AI agents and consumers
    const slug = slugify(agent.name);
    const mapsParts = [agent.name];
    if (k.address) mapsParts.push(k.address);
    if (cityName) mapsParts.push(cityName);
    mapsParts.push("Norge");

    // Top-level canonical URL — explicit so AI agents reading the
    // card don't have to dig into links.profile or invent one from name.
    // Skive A2: /produsent/:slug 404s for non-producer, non-umbrella roles
    // (quality/logistics) — omit canonicalUrl + links.profile for those so AI
    // agents never follow a link to a 404. Same predicate as seo.ts.
    let cardHasProfilePage = true;
    try {
      const gateRow = getDb()
        .prepare("SELECT role, umbrella_type, is_vetted, catalog_hidden, vertical_id, origin FROM agents WHERE id = ?")
        .get(agentId) as any;
      if (gateRow) cardHasProfilePage = hasProducerPage(gateRow);
    } catch { /* fail-open: keep the link, as before */ }
    if (cardHasProfilePage) card.canonicalUrl = `https://rettfrabonden.com/produsent/${slug}`;
    card.links = {
      ...(cardHasProfilePage ? { profile: `https://rettfrabonden.com/produsent/${slug}` } : {}),
      googleMaps: `https://www.google.com/maps/search/${encodeURIComponent(mapsParts.join(", "))}`,
      vcard: `${getBaseUrl(req)}/api/marketplace/agents/${agentId}/vcard`,
    };
    if (k.website) card.links.website = addUtmParams(k.website);

    // ─── Phase 5.11 A2.5: affiliations skill (producer + umbrella) ──
    // Adds machine-readable umbrella memberships to the A2A agent-card so
    // AI agents can navigate the network without HTML-scraping the page.
    // Producer view: list umbrellas the producer is an active member of.
    // Umbrella view: list producers in the umbrella's network (cap 200).
    try {
      const db = getDb();
      const a = (agent as any);
      if (a.umbrella_type) {
        const members = db.prepare(`
          SELECT p.id, p.name, p.city, p.role, p.umbrella_type AS member_umbrella_type, aff.labels, aff.status
          FROM agent_affiliations aff
          INNER JOIN agents p ON p.id = aff.producer_id
          WHERE aff.umbrella_id = ?
            AND aff.status = 'active'
            AND p.is_active = 1
            AND ${publicListableSql("p")}
          ORDER BY p.trust_score DESC, p.name ASC
          LIMIT 200
        `).all(agentId) as any[];
        if (members.length) {
          card.skills = (card.skills || []).concat([{
            id: "umbrella-members",
            name: "Produsenter i nettverket",
            description: "Liste over produsenter som er medlem av denne paraplyen.",
            tags: ["umbrella", "members", "network", shownUmbrellaType(a.umbrella_type)],
            members: members.map(m => ({
              producer_id: m.id,
              producer_name: m.name,
              city: m.city,
              labels: m.labels ? (() => { try { return JSON.parse(m.labels); } catch { return []; } })() : [],
              card_url: `${getBaseUrl(req)}/api/marketplace/agents/${m.id}/card`,
              ...(failsProducerRoleGate(m.role, !!m.member_umbrella_type)
                ? {}
                : { profile_url: `https://rettfrabonden.com/produsent/${slugify(m.name)}` }),
            })),
          }]);
        }
        // Always expose umbrella metadata so AI clients can parse type + parent
        card.umbrella = {
          type: shownUmbrellaType(a.umbrella_type),
          parent_umbrella_id: a.parent_umbrella_id || null,
          member_count: a.umbrella_member_count || 0,
        };
      } else {
        // Producer view: list affiliations
        const affRows = db.prepare(`
          SELECT u.id, u.name, u.umbrella_type, aff.labels, aff.status
          FROM agent_affiliations aff
          INNER JOIN agents u ON u.id = aff.umbrella_id
          WHERE aff.producer_id = ?
            AND aff.status = 'active'
            AND u.is_active = 1
          ORDER BY u.name ASC
        `).all(agentId) as any[];
        // Økologi S0 fix-up (review B2): no certification / organic umbrella
        // without a valid Debio status (organic-claims.ts).
        const organicShown = isDebioVerifiedValue((db.prepare("SELECT debio_verified FROM agents WHERE id = ?").get(agentId) as any)?.debio_verified);
        const affs = organicShown ? affRows : affRows.filter((u: any) => !isOrganicClaimUmbrella(u));
        if (affs.length) {
          card.skills = (card.skills || []).concat([{
            id: "affiliations",
            name: "Tilknytninger",
            description: "Paraplyer denne produsenten er medlem av (markeds-nettverk, sertifiseringer, samvirker).",
            tags: ["affiliations", "umbrella-membership"],
            affiliations: affs.map(u => ({
              umbrella_id: u.id,
              umbrella_name: u.name,
              umbrella_type: shownUmbrellaType(u.umbrella_type),
              labels: u.labels ? (() => { try { return JSON.parse(u.labels); } catch { return []; } })() : [],
              card_url: `${getBaseUrl(req)}/api/marketplace/agents/${u.id}/card`,
              profile_url: `https://rettfrabonden.com/produsent/${slugify(u.name)}`,
            })),
          }]);
        }
      }
    } catch (e) {
      // Affiliations are optional metadata — failure here must not break card delivery
      console.error("[seo:phase5.11.a2.5] agent-card affiliations failed:", e);
    }

    // dev-request 2026-07-13-proveniens-transparens-side, slice 2: additive
    // entity-level provenance summary (mirrors the if(x) card.y = x pattern
    // used throughout this handler). Omitted entirely when there's nothing
    // to summarize.
    const provenance = getAgentProvenanceSummary(agentId);
    if (provenance) card.provenance = provenance;

    // dev-request 2026-10-17-integrasjonstest-oppfolging, slice I-O (MCP2-03):
    // the additive `openingHoursDisplay` rows of GET /agents/:id/info
    // (openingHoursDisplayRows), so an agent reading the card gets the hours
    // in one shape whatever form they are stored in (a list, text such as
    // "Man-Fre 07-22, Lor 08-22", schema.org's form), with the same text as
    // the producer page. `openingHours` above is unchanged, the stored value.
    // After every existing field and omitted when there are none, as in /info.
    const openingHoursDisplay = openingHoursDisplayRows(k.openingHours);
    if (openingHoursDisplay.length) card.openingHoursDisplay = openingHoursDisplay;
  }

  res.json(card);
});

// ─── Shared write-time `description` guard ───────────────────────────────
// dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding. Used by
// every producer-content write surface below that can receive a raw
// `description` field straight from the caller's body with no prior
// validation: PUT /agents/:id, PATCH /agents/:id, and (for its
// code-artifact half only — see the call site) PUT /agents/:id/description.
//
// Two independent checks, in order:
//   1. Explicit `null`. `agents.description` is TEXT NOT NULL
//      (database/init.ts). `marketplaceRegistry.updateAgent()` writes
//      `updates.description` straight into a parameterized
//      `SET description = ?` with no type check of its own, so an explicit
//      `{"description": null}` body reaches SQLite as a literal NULL and
//      throws an uncaught SqliteError — Express's default error handler then
//      answers a bare HTTP 500 with a leaked stack trace (file paths
//      included). Pre-existing bug, not introduced by this dev-request;
//      closed here because both PUT and PATCH are already being touched for
//      the code-artifact check right below. looksLikeCodeArtifact(null)
//      correctly returns false (it is a content detector, not a presence
//      detector), so it cannot catch this on its own — a separate check is
//      required.
//   2. looksLikeCodeArtifact() — scraped JS/CMS-bootstrap code landed
//      verbatim in the description (see that function's own doc comment in
//      description-quality.ts for the full signal-class rationale).
//
// Returns the exact {status, body} to send, or null when the value is fine
// to write. Callers only invoke this when the caller's body actually SETS
// `description` (their own `hasOwnProperty` check) — a PATCH/PUT that never
// touches the field must sail through unaffected.
function descriptionWriteGuardError(description: unknown): { status: number; body: { error: string } } | null {
  if (description === null) {
    return { status: 400, body: { error: "description cannot be null — agents.description is NOT NULL" } };
  }
  // updateAgent() stores the text with its HTML codes decoded, so that is the
  // text the checks below judge.
  if (typeof description === "string") description = storableProse(description);
  if (looksLikeCodeArtifact(description as string | null | undefined)) {
    return { status: 400, body: { error: "description contains code/script artifacts — rejected" } };
  }
  if (hasInternalNote(description as string | null | undefined)) {
    return { status: 400, body: { error: "description contains an internal pipeline note — rejected" } };
  }
  // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-beskrivelser:
  // gambling copy scraped off a hijacked/lapsed producer domain — same door,
  // same shape as the two gates above.
  if (looksLikeThemeSpam(description as string | null | undefined)) {
    return { status: 400, body: { error: "description looks like gambling/theme spam (hijacked domain) — rejected" } };
  }
  return null;
}

// ─── Økologi S3b: organic-claim write gate for the ADMIN lanes ──────────────
// A2A dev-request 2026-10-28-rfb-okologisk-merking-debio-register-og-
// tekstrevisjon, S3 punkt 1 (automatic doors). RFB_ORGANIC_CLAIM_GATE on and
// the producer has no valid Debio status (agents.debio_verified, the S0
// rule): the gate result for this body, else null (flag off, verified
// producer → the caller writes the body exactly as before). Only ever called
// from the X-Admin-Key lane of a route: the owner's own lanes (claim token /
// agent API key) are a later slice (S3c) and are not gated here.
// `agentId` null = a net-new agent (registration), which never has a status.
function adminOrganicGate(agentId: string | null, body: Record<string, unknown>): OrganicFieldsGate | null {
  if (!organicClaimGateEnabled()) return null;
  if (agentId !== null && hasValidDebioStatus(readDebioVerified(getDb(), agentId))) return null;
  return gateOrganicFieldsForWrite(body);
}

/** The 400 body of a refused free-text write (route's own {success, error} shape + outcome code). */
function organicRefusalBody(field: string, agentId: string | null): Record<string, unknown> {
  return {
    success: false,
    error: `${field} contains an organic claim for a producer without Debio status — rejected`,
    outcome: REFUSED_ORGANIC_CLAIM_UNVERIFIED,
    field,
    ...(agentId ? { agent_id: agentId } : {}),
  };
}

const WITHHELD_ORGANIC_TEXT = "stored_organic_text_withheld";

/** The 409 body of a write that would replace text the public reads withhold. */
function withheldRefusalBody(field: string, agentId: string): Record<string, unknown> {
  return {
    success: false,
    error: `the stored ${field} has an organic sentence that public reads leave out — not replaced from here; use POST /admin/agents/content-correction`,
    outcome: WITHHELD_ORGANIC_TEXT,
    field,
    agent_id: agentId,
  };
}

function logOrganicStripped(door: string, agentId: string, stripped: readonly string[]): void {
  for (const f of stripped) logOrganicClaimGate(door, STRIPPED_ORGANIC_CLAIM_UNVERIFIED, agentId, f);
}

// ─── PUT /agents/:id — Update agent (authenticated) ──────────
// Agents can update their own info using their API key

router.put("/agents/:id", (req: Request, res: Response) => {
  const apiKey = req.headers["x-api-key"] as string;
  const agentId = req.params.id as string;
  if (!apiKey) {
    res.status(401).json({ error: "Mangler X-API-Key header" });
    return;
  }

  const agent = marketplaceRegistry.getAgentByApiKey(apiKey);
  if (!agent || agent.id !== agentId) {
    res.status(403).json({ error: "Ikke autorisert" });
    return;
  }

  // dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding: this
  // is one of the two write paths the round-2 review found unguarded — a
  // producer's own X-API-Key reaches updateAgent() with zero validation on
  // `description`. Same shared guard as the PATCH sibling below (null +
  // code-artifact), same error shape.
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, "description")) {
    const guardErr = descriptionWriteGuardError((req.body as { description?: unknown }).description);
    if (guardErr) {
      res.status(guardErr.status).json(guardErr.body);
      return;
    }
  }

  const updated = marketplaceRegistry.updateAgent(agentId, req.body);
  if (!updated) {
    res.status(404).json({ error: "Agent ikke funnet" });
    return;
  }

  res.json({ success: true, data: { id: updated.id, name: updated.name, lastSeenAt: updated.lastSeenAt } });
});

// ─── PATCH /agents/:id — Admin update agent fields ──────────
// Allows admin to update description, categories, tags, etc.
// Requires X-Admin-Key header.

router.patch("/agents/:id", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }

  const adminKey = req.headers["x-admin-key"] as string;
  const apiKey = req.headers["x-api-key"] as string;
  const agentId = req.params.id as string;

  // Accept either admin key or the agent's own API key
  let authorized = false;
  let adminLane = false;
  if (expectedKey && adminKey && adminKey === expectedKey) { authorized = true; adminLane = true; }
  if (!authorized && apiKey) {
    const agent = marketplaceRegistry.getAgentByApiKey(apiKey);
    if (agent && agent.id === agentId) authorized = true;
  }

  if (!authorized) {
    res.status(403).json({ error: "Krever X-Admin-Key eller X-API-Key header" });
    return;
  }

  // dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding: this
  // is the unsanitized write path the root-cause analysis identified — the
  // automatic enrichment sweep (search-enrich.ts) always strips <script>/
  // <style> before storing text, but this admin/agent-driven PATCH had no
  // validation on `description` at all. Reject BEFORE the write, not after —
  // a normal description (including one that merely mentions "JavaScript" in
  // prose) must NOT be rejected; only actual code syntax trips the detector,
  // see description-quality.ts's looksLikeCodeArtifact doc comment. Shared
  // guard also rejects an explicit `description: null` before it can reach
  // `agents.description`'s NOT NULL constraint as a raw SqliteError (see
  // descriptionWriteGuardError's own doc comment above).
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, "description")) {
    const guardErr = descriptionWriteGuardError((req.body as { description?: unknown }).description);
    if (guardErr) {
      res.status(guardErr.status).json(guardErr.body);
      return;
    }
  }

  // Økologi S3b: admin lane only (the agent's own API key is S3c).
  let patchBody = req.body;
  if (adminLane && req.body && typeof req.body === "object") {
    // Judged as updateAgent() stores it: «&#248;kologisk» is «økologisk».
    const asStored = typeof req.body.description === "string"
      ? { ...req.body, description: storableProse(req.body.description) } : req.body;
    const og = adminOrganicGate(agentId, asStored as Record<string, unknown>);
    if (og && og.refused.length > 0) {
      logOrganicClaimGate("PATCH /agents/:id", REFUSED_ORGANIC_CLAIM_UNVERIFIED, agentId, og.refused[0].field);
      res.status(400).json(organicRefusalBody(og.refused[0].field, agentId));
      return;
    }
    if (og && og.stripped.length > 0) {
      patchBody = og.data;
      logOrganicStripped("PATCH /agents/:id", agentId, og.stripped);
    }
    // As PUT /agents/:id/description: no overwrite of text the public reads withhold.
    if (withheldTextBlocksWrite(getDb(), agentId, "description", asStored.description)) {
      res.status(409).json(withheldRefusalBody("description", agentId));
      return;
    }
  }

  const updated = marketplaceRegistry.updateAgent(agentId, patchBody);
  if (!updated) {
    res.status(404).json({ error: "Agent ikke funnet" });
    return;
  }

  res.json({ success: true, data: { id: updated.id, name: updated.name, description: updated.description } });
});

// ─── POST /agents/:id/heartbeat — Keep agent alive ───────────
// Agents should ping this periodically so we know they're active

router.post("/agents/:id/heartbeat", (req: Request, res: Response) => {
  const apiKey = req.headers["x-api-key"] as string;
  const agentId = req.params.id as string;
  const agent = marketplaceRegistry.getAgentByApiKey(apiKey);
  if (!agent || agent.id !== agentId) {
    res.status(403).json({ error: "Ikke autorisert" });
    return;
  }
  marketplaceRegistry.heartbeat(agentId);
  res.json({ success: true, lastSeenAt: new Date().toISOString() });
});

// ─── GET /stats — Marketplace stats ──────────────────────────

router.get("/stats", (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: marketplaceRegistry.getStats(),
  });
});

// ─── GET /geocode — Resolve Norwegian place name → lat/lng (PR-76) ────
// Backs the lokal_geocode MCP tool for the stdio (npm) server which calls
// this endpoint over HTTP. The HTTP-MCP server (src/routes/mcp.ts) calls
// the geocodingService directly without going through this endpoint.
router.get("/geocode", async (req: Request, res: Response) => {
  // Slice I-Y2 (FUNN strukturerte-stedsfelt-uten-lengdetak): a place name,
  // cut to MAX_NAME_CHARS at a word boundary (utils/free-text.ts), as
  // lokal_geocode does; the answer echoes it.
  const place = capName((req.query.place || req.query.q || "").toString().trim());
  if (!place) {
    res.status(400).json({ success: false, error: "Missing 'place' query parameter" });
    return;
  }
  try {
    const result = await geocodingService.geocode(place);
    if (!result) {
      res.status(404).json({ success: false, error: `No coordinates found for "${place}"`, place });
      return;
    }
    res.json({
      success: true,
      place,
      result: {
        name: result.name,
        lat: result.lat,
        lng: result.lng,
        radiusKm: result.radiusKm,
        source: result.source,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || "Geocoding failed" });
  }
});

// ─── GET /agents — List all active agents ────────────────────

// dev-request 2026-10-26-marketplace-agents-endepunkt-ignorerer-limit
// (re-specified 2026-10-28, Daniel 3.9): the 50-row cap per call stays — a
// whole catalogue in one call invites bulk harvesting — and clients page with
// `limit=50&offset=n` until a page has fewer than 50 rows. So `offset` must be
// safe: a negative or non-numeric value reads as 0 (a negative offset used to
// reach Array.slice as a from-the-end index and return the LAST rows), and a
// limit ≤ 0 or non-numeric reads as the cap. The order is stable across pages
// (rowid tie-break in getActiveAgents). Every row carries `umbrella_type`:
// always null here, since this list excludes umbrella agents
// (getActiveAgents' `umbrella_type IS NULL`), so the enrichment SKILLs'
// client-side umbrella filter reads an explicit value instead of a missing key.
router.get("/agents", (req: Request, res: Response) => {
  const HARD_CAP = 50;
  const allAgents = marketplaceRegistry.getActiveAgents();
  const total = allAgents.length;
  const rawLimit = parseInt(req.query.limit as string, 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, HARD_CAP) : HARD_CAP;
  const rawOffset = parseInt(req.query.offset as string, 10);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  const agents = allAgents.slice(offset, offset + limit);
  res.json({
    success: true,
    total,
    limit,
    offset,
    page_count: Math.ceil(total / limit),
    count: agents.length,
    agents: agents.map(a => {
      let description = a.description;
      if (description && isJunkDescription(description)) {
        console.log(`[description-guard] suppressed junk description (GET /agents) for ${a.id} (${a.name})`);
        description = "";
      }
      return {
        id: a.id,
        name: a.name,
        description,
        role: a.role,
        categories: a.categories,
        tags: a.tags,
        location: a.location ? { city: a.location.city } : undefined,
        trustScore: a.trustScore,
        isVerified: a.isVerified,
        isClaimed: knowledgeService.isAgentClaimed(a.id),
        skills: a.skills.map(s => ({ id: s.id, name: s.name, tags: s.tags })),
        umbrella_type: null,
      };
    }),
  });
});

// ═══════════════════════════════════════════════════════════════
// AGENT KNOWLEDGE — "Tell me about this seller"
// The core of the dummy-agent system. Buyer agents call this
// to get everything we know about a seller: address, products,
// hours, ratings, etc. Honest about data provenance.
// ═══════════════════════════════════════════════════════════════

// ─── GET /agents/:id/info — Structured seller info ──────────
// This is what buyer agents call. Returns everything we know
// about this seller in a clean, parseable format.
//
// Example response:
//   { agent: { name, city, trustScore, isClaimed },
//     knowledge: { address, products, openingHours, ... },
//     meta: { dataSource: "auto", disclaimer: "..." },
//     openingHoursDisplay: [{ days: "Mandag–Fredag", hours: "10:00 – 17:00", note: "" }, ...] }

/**
 * One row of a producer's opening hours as the RFB pages show them: the day
 * column and the time column of the hours card on /produsent/:slug. Every
 * field is text, "" when there is nothing.
 */
export interface OpeningHoursDisplayRow {
  /** The weekdays in Norwegian ("Mandag–Fredag"), the day label as stored when it names none ("Påske"), or "" (a text entry). */
  days: string;
  /** The opening and closing time ("10:00 – 17:00"), or "" when the entry has none. */
  hours: string;
  /** The period and the note ("April; Kun i sesong"), or "". Shown after the times in brackets, or alone when there are none. */
  note: string;
}

/**
 * The `openingHoursDisplay` rows of GET /agents/:id/info. Dev-request
 * 2026-10-17-integrasjonstest-oppfolging, slice I-I (FUNN
 * rfb-app-modal-apningstider-og-escaping): the producer modal on /app and
 * /dashboard and the /agent page read the raw `knowledge.openingHours` with a
 * day table of their own, so {day, hours}, {day, from, to}, Norwegian day
 * names, ranges and text showed as "undefined – undefined", as the stored
 * key, or not at all. The rows come from the shared normalizer
 * (utils/opening-hours.ts, I-H) and hold the same text as the hours card on
 * the producer page (openingHoursCardHtml in seo.ts), so the pages show the
 * same hours. Built here, not in knowledgeService.getAgentInfo, so lokal_info
 * and the RFB MCP contract are unchanged; `knowledge.openingHours` stays as
 * stored (selger.html edits it).
 */
export function openingHoursDisplayRows(openingHours: unknown): OpeningHoursDisplayRow[] {
  return normalizeOpeningHours(openingHours).map((entry) => ({
    days: entryDaysLabel(entry, "no"),
    hours: entry.open !== undefined && entry.close !== undefined ? `${entry.open} \u2013 ${entry.close}` : "",
    note: [entry.period, entry.note].filter(Boolean).join("; "),
  }));
}

router.get("/agents/:id/info", (req: Request, res: Response) => {
  const agentId = req.params.id as string;
  // dev-request 2026-08-03-mikhailo-quarantine-gates (Gate 1 extension):
  // 404 exactly like an unknown id for a not-yet-vetted self-registered
  // agent — same "tell me about this seller" surface, same rule as
  // /produsent/:slug and /agents/:id/card.
  // dev-request 2026-11-01-rfb-kravflyt-tal-eiere-fra-e-post AC6 (Daniel's
  // option A): the ONE exception for the armed claim-test fixture — this
  // route (selger.html's /selger?agent=<id> lookup and the owner dashboard)
  // serves it; card/vcard/trust and every list keep it hidden.
  // No audience "ai" (dev-request 2026-12-05-rfb-produsentkort-foelger-ki-bryteren):
  // /info is the /selger lookup and the owner dashboard (people), not an AI
  // surface — AI agents read lokal_info (MCP, audience "ai") or /card.
  // A merged-away duplicate: the admin key, and a valid X-Claim-Token for
  // exactly this agent (an owner keeps their /selger editor), still read it.
  const claimToken = (req.headers["x-claim-token"] as string) || "";
  const isOwnerRead = !!claimToken && knowledgeService.getClaimByToken(claimToken)?.agentId === agentId;
  const INFO_VIEW = { claimTestFixtureInfo: true, allowMergedDuplicate: isOwnerRead || isAdminRead(req) };
  if (marketplaceRegistry.isQuarantinedFromPublicView(agentId, INFO_VIEW)) {
    // S1b punkt 6 (OWNER_PAUSE_ENABLED): the owner of a paused profile still
    // loads their own /selger editor. A valid X-Claim-Token for exactly this
    // agent skips the pause check only (is_active / catalog_hidden / vetting
    // still apply). Flag off = never reached differently.
    // S2c-2: the same holds for the owner's visibility.profile choice.
    const ownerRead = (ownerPauseEnabled() || ownerVisibilityEnforced()) && isOwnerRead &&
      !marketplaceRegistry.isQuarantinedFromPublicView(agentId, { ignoreOwnerPause: true, ...INFO_VIEW });
    if (!ownerRead) {
      res.status(404).json({ success: false, error: "Agent ikke funnet" });
      return;
    }
  }
  // The owner's own /selger editor (X-Claim-Token for exactly this agent)
  // reads the full stored record — see S2c-1 below; økologi S0 likewise
  // (ownerView: the stored certifications/specialties/products unfiltered).
  let info = knowledgeService.getAgentInfo(agentId, { ownerView: isOwnerRead });
  if (!info) {
    res.status(404).json({ success: false, error: "Agent ikke funnet" });
    return;
  }

  // Log the view: not for our own traffic or a probe (slice I-Z, searchCountable).
  if (searchCountable({ meta: buildRequestMeta(req) })) {
    interactionLogger.log("view", {
      agentId: agentId,
      metadata: { type: "agent_info_request", buyerAgent: req.headers["x-agent-id"] as string },
      ipAddress: req.ip,
    });
  }

  // dev-request 2026-07-13-proveniens-transparens-side, slice 2: additive
  // entity-level provenance summary — omitted entirely when there's nothing
  // to summarize (never emitted as null/empty).
  const provenance = getAgentProvenanceSummary(agentId);
  // I-I: additive display rows for the opening hours (openingHoursDisplayRows
  // above), after every existing field and, like `provenance`, omitted when
  // there are none; the existing fields are byte-identical.
  const openingHoursDisplay = openingHoursDisplayRows(info.knowledge.openingHours);
  // S2c-1: the public read without what the owner hid. The owner's own
  // /selger editor (X-Claim-Token for this agent) reads the full record, so
  // a save from there never drops a hidden field.
  const ownerChoices = publicFieldChoices(agentId);
  if (ownerChoices && !isOwnerRead) {
    info = publicAgentInfo(info, ownerChoices);
  }
  // S-A5: knowledge.email follows the rfb per-IP limit (see
  // guardContactBlocks); withheld it reads null, as a producer without one.
  // The owner's own /selger read (X-Claim-Token) is not limited.
  // S-D2: null for a contact-form-only profile (CONTACT_FORM_RFB on), except
  // in the owner's own read.
  const infoEmailWithheld = rfbEmailHiddenIds(req, res, info.knowledge.email && !isOwnerRead ? [agentId] : []);
  if (infoEmailWithheld?.has(agentId)) info = withKnowledgeEmailNull(info);
  const data = {
    ...info,
    ...(provenance ? { provenance } : {}),
    ...(openingHoursDisplay.length ? { openingHoursDisplay } : {}),
  };

  res.json({ success: true, data });
});

// ─── GET /agents/:id/knowledge — Raw knowledge data ─────────
// For admin/debugging. Returns the raw knowledge record.
//
// SECURITY (2026-07-05, dev-request secure-agent-knowledge-endpoint):
// This route returns raw contact fields (email, phone, ...) plus
// internal-only bookkeeping (curated_fields, data_source, auto_sources)
// straight from agent_knowledge, unlike the curated public marketplace
// surfaces (/agents/:id/card, /agents, /search, /discover) which
// intentionally expose a formatted contact block for buyer-agent commerce.
// Consumer audit found no legitimate caller that needs this UNAUTHENTICATED
// (the one internal caller — the scheduled lokal-agent-enrichment SKILL —
// already holds ADMIN_KEY for its sibling PUT calls; it was simply omitting
// the header on its GET, now fixed in that doc). Auth model mirrors
// PUT /agents/:id/knowledge below: X-Admin-Key, X-Claim-Token (for this
// agent), or X-API-Key (this agent's own key).
router.get("/agents/:id/knowledge", (req: Request, res: Response) => {
  const agentId = req.params.id as string;
  const claimToken = (req.headers["x-claim-token"] as string) || "";
  const apiKey = (req.headers["x-api-key"] as string) || "";
  const adminKeyHeader = (req.headers["x-admin-key"] as string) || "";
  const expectedAdminKey = getAdminKey();

  let authorized = false;
  if (expectedAdminKey && adminKeyHeader && adminKeyHeader === expectedAdminKey) {
    authorized = true;
  }
  if (!authorized && claimToken) {
    const claim = knowledgeService.getClaimByToken(claimToken);
    if (claim && claim.agentId === agentId) authorized = true;
  }
  if (!authorized && apiKey) {
    const agent = marketplaceRegistry.getAgentByApiKey(apiKey);
    if (agent && agent.id === agentId) authorized = true;
  }

  if (!authorized) {
    res.status(403).json({ success: false, error: "Ikke autorisert. Bruk X-Admin-Key, X-Claim-Token eller X-API-Key header." });
    return;
  }

  const knowledge = knowledgeService.getKnowledge(agentId);
  if (!knowledge) {
    res.status(404).json({ success: false, error: "Ingen kunnskapsdata for denne agenten" });
    return;
  }
  const data = {
    ...knowledge,
    phone: isDisplayablePhone(knowledge.phone) ? knowledge.phone : undefined,
  };
  res.json({ success: true, data });
});

// ─── POST /admin/agents/:id/curated-fields — Set or clear field lock (Phase 4.9a) ───
// Used by rfb-customer-service when applying customer-requested changes.
// Body: { "field": "about", "meta": { locked_at, by, thread_id, request_summary } }
// To unlock: send { "field": "about", "meta": null }
//
// Auth: admin-key only (CS-agent uses this).
router.post("/admin/agents/:id/curated-fields", (req: Request, res: Response) => {
  const adminKeyHeader = (req.headers["x-admin-key"] as string) || "";
  const expectedAdminKey = getAdminKey();
  if (!expectedAdminKey || adminKeyHeader !== expectedAdminKey) {
    res.status(403).json({ success: false, error: "Admin key required" });
    return;
  }
  const agentId = req.params.id as string;
  const { field, meta } = req.body as { field?: unknown; meta?: unknown };
  if (typeof field !== "string" || !field) {
    res.status(400).json({ success: false, error: "field (string) required" });
    return;
  }
  if (meta !== null && (typeof meta !== "object" || !meta)) {
    res.status(400).json({ success: false, error: "meta must be object or null" });
    return;
  }
  if (meta && typeof (meta as Record<string, unknown>).locked_at !== "string") {
    res.status(400).json({ success: false, error: "meta.locked_at (ISO string) required when meta is set" });
    return;
  }
  if (meta && typeof (meta as Record<string, unknown>).by !== "string") {
    res.status(400).json({ success: false, error: "meta.by (string) required when meta is set" });
    return;
  }
  try {
    knowledgeService.setCuratedFieldLock(agentId, field, meta as any);
    res.json({
      success: true,
      agent_id: agentId,
      field,
      locked: meta !== null,
      curated_fields: knowledgeService.getCuratedFields(agentId),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── GET /knowledge/stats — Knowledge layer statistics ──────

router.get("/knowledge/stats", (_req: Request, res: Response) => {
  const stats = knowledgeService.getKnowledgeStats();
  res.json({ success: true, data: stats });
});

// ═══════════════════════════════════════════════════════════════
// CLAIM SYSTEM — Sellers take ownership of their agent
// Flow (decision 11=A, dev-request 2026-10-17-rfb-claim-verifisering-mot-
// kjent-kontakt; the rule is documented in knowledge-service.ts):
//   1. POST /agents/:id/claim         → code to the FARM's own e-mail, or the
//                                        claim waits in the admin queue
//      (the same claimant asking again while the code is valid gets the same
//      claim back, status code_already_sent — K1)
//   1b. POST /agents/:id/claim/resend → the same code once more, same address
//   2. POST /agents/:id/claim/verify  → Submit code → get claim token
//   3. PUT  /agents/:id/knowledge     → Update info (with claim token)
// A queued claim gets its token only through POST /admin/agents/claim-review-
// approve (routes/admin-agents.ts).
// ═══════════════════════════════════════════════════════════════

/**
 * May a DRY_RUN claim code be put in the response? Only off production:
 * never with NODE_ENV=production and never on Fly (FLY_APP_NAME), whatever
 * else is set — a production deploy without SMTP must not hand out codes
 * (finding rfb-claim-kode-i-svaret-ved-dry-run).
 */
export function mayReturnDevClaimCode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== "production" && !(env.FLY_APP_NAME ?? "").trim();
}

const CLAIM_QUEUED_MESSAGES: Record<ClaimReviewReason, string> = {
  no_known_email: "Profilen har ingen kjent e-postadresse vi kan sende koden til. Kravet er sendt til manuell godkjenning, og vi kontakter deg på e-postadressen du oppga.",
  listed_email_wrong: "Takk for beskjeden om e-postadressen. Kravet er sendt til manuell godkjenning, og vi kontakter deg på e-postadressen du oppga.",
  has_owner: "Profilen har allerede en eier. Kravet er sendt til manuell godkjenning, og vi kontakter deg på e-postadressen du oppga.",
  shared_address: "E-postadressen er knyttet til flere gårder hos oss, så vi sender ikke kode dit. Kravet er sendt til manuell godkjenning, og vi kontakter deg på e-postadressen du oppga.",
};

const CLAIM_LISTED_EMAIL_WRONG_HINT = "Har du ikke tilgang til gårdens e-post, eller er adressen på profilen feil? Kryss av for «E-postadressen som står på profilen er feil eller utdatert», så går kravet til manuell godkjenning.";

const CLAIM_RATE_LIMITED_MESSAGES: Record<Exclude<ClaimRateLimitScope, "profile">, string> = {
  platform: "Det er sendt mange koder akkurat nå. Prøv igjen om en time.",
  review_profile: "Det ligger allerede flere krav på denne profilen til manuell godkjenning. Vi går gjennom dem og tar kontakt. Prøv igjen senere.",
  review_platform: "Det har kommet mange krav til manuell godkjenning akkurat nå. Prøv igjen om en time.",
};

/** Where a code went, for a message: the farm's own e-mail (rule 1) or the
 *  claimant's own address (domain rule P1/P2). */
function claimCodeDestination(via: ClaimCodeRoute | undefined, sentTo?: string): string {
  if (via && via !== "farm_email") return sentTo ? sentTo : "e-postadressen som ble godkjent for profilen";
  return sentTo ? `gårdens e-post ${sentTo}` : "gårdens e-post";
}

/**
 * Rule 4's answer to someone who is NOT the claimant with the open code (the
 * same claimant gets that claim back, K1): what has happened, when a new code
 * can be sent, and the way to manual approval for someone without access to
 * the farm's e-mail. It never says "use the code", nor how to get the open
 * code back: the asker may not be the one it went to.
 */
function claimProfileRateLimitedMessage(retryAt: string | undefined, via: ClaimCodeRoute | undefined): string {
  const at = retryAt ? Date.parse(retryAt) : NaN;
  const when = Number.isFinite(at) ? `En ny kode kan sendes ${formatClaimTime(new Date(at))}.` : "En ny kode kan ikke sendes ennå.";
  return `Det er alt sendt en kode til ${claimCodeDestination(via)}. ${when} ${CLAIM_LISTED_EMAIL_WRONG_HINT}`;
}

/** K1 «Send koden på nytt» refusals: what happened and what to do next. */
function claimResendRefusedMessage(reason: ClaimResendRefusal, retryAt?: string): string {
  switch (reason) {
    case "not_found": return "Vi finner ikke dette kravet. Start på nytt fra butikksiden med «Dette er min butikk».";
    case "verified": return "Kravet er allerede bekreftet, og profilen er tatt over. Logg inn med e-post under «Allerede registrert?», så sender vi deg en innloggingslenke.";
    case "pending_review": return "Kravet venter på manuell godkjenning, så det sendes ingen kode.";
    case "closed":
    case "expired": {
      // While rule 4 still holds the profile's slot, say from when (no straight 429).
      const at = retryAt ? Date.parse(retryAt) : NaN;
      return Number.isFinite(at)
        ? `Koden er ikke lenger gyldig. Du kan be om en ny kode fra butikksiden ${formatClaimTime(new Date(at))}.`
        : "Koden er ikke lenger gyldig. Be om en ny kode fra butikksiden.";
    }
    case "already_resent": return `Koden er alt sendt på nytt én gang. Sjekk søppelpost og uønsket e-post. ${CLAIM_LISTED_EMAIL_WRONG_HINT}`;
    case "too_early": {
      const at = retryAt ? Date.parse(retryAt) : NaN;
      return `Koden er nettopp sendt, og e-posten kan bruke noen minutter. Du kan be om å få den sendt på nytt ${Number.isFinite(at) ? formatClaimTime(new Date(at)) : "om litt"}.`;
    }
    case "platform": return CLAIM_RATE_LIMITED_MESSAGES.platform;
    case "not_allowed": return `Vi kan ikke sende koden på nytt til denne profilen nå. ${CLAIM_LISTED_EMAIL_WRONG_HINT}`;
  }
}

const CLAIM_RESEND_REFUSED_STATUS: Record<ClaimResendRefusal, number> = {
  not_found: 400, verified: 400, pending_review: 409, closed: 400, expired: 400,
  already_resent: 429, too_early: 429, platform: 429, not_allowed: 409,
};

const CLAIM_REVIEW_REASON_LABELS: Record<ClaimReviewReason, string> = {
  no_known_email: "profilen har ingen kjent e-postadresse",
  listed_email_wrong: "den som krever, sier at e-postadressen på profilen er feil",
  has_owner: "profilen har allerede en eier",
  shared_address: "delt adresse: e-postadressen koden ville gått til, er kjent e-post på flere RFB-profiler",
};

/** Caps on what the public claim form may store — an unauthenticated write,
 *  so no field may grow agent_claims without bound. */
const CLAIM_FIELD_MAX_LENGTH = { name: 200, email: EMAIL_ADDRESS_MAX_LENGTH, phone: 40, source: 64 } as const;

/** Why a POST /agents/:id/claim body is refused (400), or null. The lengths
 *  are checked before the address shape, so that check only sees a short
 *  string. phone and source are optional strings. */
function claimRequestFieldError(b: { name: unknown; email: unknown; phone: unknown; source: unknown }): string | null {
  const max = CLAIM_FIELD_MAX_LENGTH;
  const optional = (v: unknown, limit: number) => v === undefined || v === null || (typeof v === "string" && v.length <= limit);
  if (typeof b.name !== "string" || b.name.length > max.name) return `Ugyldig navn (maks ${max.name} tegn)`;
  if (typeof b.email !== "string" || b.email.length > max.email || !isSingleEmailAddress(normalizeEmail(b.email))) {
    return "Ugyldig e-postadresse";
  }
  if (!optional(b.phone, max.phone)) return `Ugyldig telefonnummer (maks ${max.phone} tegn)`;
  if (!optional(b.source, max.source)) return `Ugyldig kilde (maks ${max.source} tegn)`;
  return null;
}

/** Eierkrav B1: signed «Godkjenn» / «Avvis» links (slice C4) for the admin
 *  notice of a queued claim. Only when CLAIM_ACTION_LINKS_ENABLED is on and
 *  there is a recipient; C4's own mint checks the secret. Anything else —
 *  flag off, secret missing/short, a mint refusal or a throw — gives
 *  undefined, and the notice goes out exactly as before (never an unsigned
 *  link). Neither the links nor their tokens are logged.
 *  Eierkrav B3a: with CLAIM_REQUEST_MORE_ENABLED === "true" as well, a third
 *  link, request_more («Be om mer bekreftelse»), is minted with them; flag off
 *  → exactly the two links (and the notice) as before.
 *  Eierkrav D2: with CLAIM_MERGE_APPROVE_ENABLED === "true" as well, one
 *  merge_approve link per mergeable sibling (claimMergeApproveLinks); none,
 *  the flag off or any failure there → no merge_approve key, so the notice is
 *  exactly as without D2. */
function claimQueuedActionLinks(claimId: string): { approve: string; reject: string; request_more?: string; merge_approve?: Array<{ name: string; url: string }> } | undefined {
  if (!isClaimActionLinksEnabled() || !process.env.ADMIN_NOTIFICATION_EMAIL) return undefined;
  try {
    const requestMore = isClaimRequestMoreEnabled();
    const wanted: ClaimAction[] = requestMore ? ["approve", "reject", "request_more"] : ["approve", "reject"];
    const minted = createClaimActionLinks(claimId, wanted);
    if (!minted.ok) {
      console.warn("[Admin notify] claim-action links not minted:", minted.reason);
      return undefined;
    }
    const approve = minted.links.find((l) => l.action === "approve")?.url;
    const reject = minted.links.find((l) => l.action === "reject")?.url;
    if (!approve || !reject) return undefined;
    const more = requestMore ? minted.links.find((l) => l.action === "request_more")?.url : undefined;
    const links: { approve: string; reject: string; request_more?: string; merge_approve?: Array<{ name: string; url: string }> } =
      more ? { approve, reject, request_more: more } : { approve, reject };
    const merges = claimMergeApproveLinks(claimId, minted.agent_id);
    if (merges.length > 0) links.merge_approve = merges;
    return links;
  } catch (err: any) {
    console.error("[Admin notify] claim-action links failed:", err?.message);
    return undefined;
  }
}

/** Eierkrav D2: «Slå sammen med <søsken> og godkjenn» links for the notice —
 *  siblings read fresh (mergeApproveCandidates: the D1 rule, no inactive or
 *  owned profile, at most 3). Flag off, no sibling, a refusal or a throw →
 *  [] (and nothing minted: one transaction). Never logs a link. */
function claimMergeApproveLinks(claimId: string, agentId: string): Array<{ name: string; url: string }> {
  if (!isClaimMergeApproveEnabled()) return [];
  try {
    const db = getDb();
    return db.transaction(() => {
      const out: Array<{ name: string; url: string }> = [];
      for (const sib of mergeApproveCandidates(agentId)) {
        const m = createClaimActionLinks(claimId, ["merge_approve"], { duplicateId: sib.id, db });
        const url = m.ok ? m.links[0]?.url : undefined;
        if (!url) throw new Error(`merge_approve not minted: ${m.ok ? "no link" : m.reason}`);
        out.push({ name: sib.name, url });
      }
      return out;
    })();
  } catch (err: any) {
    console.warn("[Admin notify] merge_approve links not minted:", err?.message);
    return [];
  }
}

/** Tells the admin (ADMIN_NOTIFICATION_EMAIL) that a claim entered the admin
 *  queue. Fire-and-forget, like the verified-claim notice below; the queue's
 *  own caps bound how often it fires.
 *
 *  Eierkrav B2a: with CLAIM_AUTO_ASSESSMENT_ENABLED === "true" the notice
 *  first waits (bounded, CLAIM_ASSESSMENT_NOTICE_MAX_WAIT_MS) for this
 *  claim's already-started assessment, then shows what is stored in
 *  claim_assessment. Flag off, no stored assessment, a timeout or an
 *  unreadable value → the notice goes out exactly as before. The caller
 *  never waits for any of it.
 *
 *  Eierkrav B2b-1: with CLAIM_AUTO_APPROVE_ENABLED === "true" as well, a
 *  claim whose own run settled within the wait with a green stored result is
 *  approved automatically (autoApproveGreenClaim), which sends the claimant's
 *  login mail and the «godkjent automatisk» notice instead of this one. One
 *  decision per claim, here: anything not approved (not green, no run, over
 *  the wait, already decided, the profile got an owner) gets the notice
 *  above. */
function notifyAdminClaimQueued(claimId: string): void {
  let assessmentOn = false;
  try {
    assessmentOn = claimAssessmentEnabled();
  } catch { /* off */ }
  if (!assessmentOn) {
    sendAdminClaimQueuedNotice(claimId, undefined);
    return;
  }
  try {
    waitForClaimAssessmentOutcome(claimId)
      .then(async (outcome) => {
        const assessment = storedClaimAssessment(claimId);
        let autoOn = false;
        try {
          autoOn = claimAutoApproveEnabled();
        } catch { /* off */ }
        if (autoOn && outcome === "settled" && assessment && await autoApproveGreenClaim(claimId, assessment)) return;
        sendAdminClaimQueuedNotice(claimId, assessment);
      })
      .catch((err: any) => console.error("[Admin notify] claim-review notice error:", err?.message));
  } catch (err: any) {
    console.error("[Admin notify] claim-review notice error:", err?.message);
  }
}

/** The claim's stored assessment, or undefined (none, unreadable or a read error). */
function storedClaimAssessment(claimId: string): ClaimAssessment | undefined {
  try {
    const row = getDb().prepare("SELECT claim_assessment FROM agent_claims WHERE id = ?").get(claimId) as { claim_assessment: string | null } | undefined;
    return parseStoredClaimAssessment(row?.claim_assessment) ?? undefined;
  } catch (err: any) {
    console.warn("[Admin notify] claim assessment not read:", err?.code ?? "error");
    return undefined;
  }
}

function sendAdminClaimQueuedNotice(claimId: string, assessment: ClaimAssessment | undefined): void {
  try {
    const row = getDb().prepare(
      `SELECT c.agent_id, c.claimant_name, c.claimant_email, c.review_reason, c.recommendation, a.name AS agent_name
         FROM agent_claims c JOIN agents a ON a.id = c.agent_id WHERE c.id = ?`
    ).get(claimId) as { agent_id: string; claimant_name: string; claimant_email: string; review_reason: ClaimReviewReason | null; recommendation: ClaimRecommendation | null; agent_name: string } | undefined;
    if (!row) return;
    const reason = row.review_reason ? CLAIM_REVIEW_REASON_LABELS[row.review_reason] ?? row.review_reason : "ukjent";
    // The claim domain rule's advice (dev-request 2026-10-27-rfb-eierkrav-
    // domeneregel-og-cs-sjekkliste): the rule and what Daniel can do.
    const recommendation = row.recommendation
      ? `${row.recommendation} — ${CLAIM_RECOMMENDATION_LABELS[row.recommendation] ?? ""}`.replace(/ — $/, "")
      : undefined;
    emailService.sendAdminClaimReviewNotification(row.agent_name, row.agent_id, row.claimant_name, row.claimant_email, reason, recommendation, claimQueuedActionLinks(claimId), assessment)
      .catch((err: any) => console.error("[Admin notify] claim-review notice failed:", err?.message));
  } catch (err: any) {
    console.error("[Admin notify] claim-review notice error:", err?.message);
  }
}

// ─── POST /agents/:id/claim — Request to claim an agent ─────

router.post("/agents/:id/claim", rfbClaimRequestLimiter, async (req: Request, res: Response) => {
  const { name, email, phone, source, listedEmailWrong } = req.body ?? {};
  const agentId = req.params.id as string;
  if (!name || !email) {
    res.status(400).json({ success: false, error: "Navn og e-post er påkrevd" });
    return;
  }
  // Every field is capped (an unauthenticated write). The address is stored
  // and, after an admin approval, receives the login link — so it has to be
  // one address.
  const fieldError = claimRequestFieldError({ name, email, phone, source });
  if (fieldError) {
    res.status(400).json({ success: false, error: fieldError });
    return;
  }

  // Ensure the agent exists in SQLite before creating a claim (FK constraint)
  if (!ensureAgentInDb(agentId)) {
    res.status(404).json({ success: false, error: "Agent ikke funnet" });
    return;
  }

  try {
    // The claim domain rule (CLAIM_DOMAIN_RULE_ENABLED, default off) may run
    // an HTTPS probe of the claimant's domain first; off = requestClaim as before.
    // With CLAIM_AUTO_ASSESSMENT_ENABLED === "true" the new claim row also gets
    // a record-only assessment in the background (the IP is used only for its
    // in-memory velocity count, never stored).
    const result = await knowledgeService.requestClaimWithDomainRule(agentId, {
      claimantName: name,
      claimantEmail: email,
      claimantPhone: phone,
      source: source || 'organic',
      listedEmailWrong: listedEmailWrong === true,
    }, { clientIp: req.ip });

    if (result.kind === "already_owner") {
      res.status(400).json({ success: false, error: "Du har allerede gjort krav på denne agenten. Bruk innlogging med e-post." });
      return;
    }
    if (result.kind === "rate_limited") {
      const error = result.scope === "profile"
        ? claimProfileRateLimitedMessage(result.retryAt, result.via)
        : CLAIM_RATE_LIMITED_MESSAGES[result.scope];
      res.status(429).json({ success: false, error, ...(result.retryAt ? { data: { retryAt: result.retryAt } } : {}) });
      return;
    }
    if (result.kind === "code_already_sent") {
      // K1: the same claimant's code is still valid — that claim, masked
      // recipient, the code field again. Nothing is sent and nothing written.
      const sentTo = maskEmail(result.recipient);
      res.json({
        success: true,
        message: `Koden er alt sendt til ${claimCodeDestination(result.via, sentTo)}. Skriv den inn her.`,
        data: {
          claimId: result.claimId, status: "code_already_sent", sentTo, via: result.via,
          expiresAt: result.expiresAt, resendAvailableAt: result.resendAvailableAt,
        },
      });
      return;
    }
    if (result.kind === "queued") {
      // No code and no token: Daniel decides in the admin queue, and is told
      // once per new entry (not on a repeat of the same claimant).
      if (result.created) notifyAdminClaimQueued(result.claimId);
      res.status(202).json({
        success: true,
        message: CLAIM_QUEUED_MESSAGES[result.reason],
        data: { claimId: result.claimId, status: "pending_review", reason: result.reason },
      });
      return;
    }

    // Get agent name for the email
    // dev-request 2026-08-03-mikhailo-quarantine-gates: claim-email bookkeeping,
    // not a public listing — a self_registered/unvetted agent must still get
    // its real name in its OWN claim-verification email (the claimant is the
    // registrant themselves and already knows the agent id from the 201
    // registration response; this is not a new public exposure).
    const agents = marketplaceRegistry.getActiveAgents({ includeUnvetted: true });
    const agent = agents.find((a: any) => a.id === agentId);
    const agentName = agent?.name || "Ukjent produsent";

    // Rule 1: the code goes to the farm's own address, never to the typed
    // `email` (unless that IS the farm's address). Domain rule P1/P2 (flag
    // on): to the claimant's own address, whose domain qualified.
    const emailResult = await emailService.sendVerificationCode(result.recipient, result.verificationCode, agentName);
    recordClaimMail({ kind: "claim_code", claimId: result.claimId, agentId, email: result.recipient, agentName, sendResult: emailResult });
    const dryRun = emailResult.success && emailResult.messageId === "DRY_RUN";
    const returnDevCode = dryRun && mayReturnDevClaimCode();
    if (!emailResult.success || (dryRun && !returnDevCode)) {
      // Nothing reached the farm (a send error, or SMTP not set up in
      // production): the claim is expired and the farm may ask again.
      knowledgeService.markClaimCodeUnsent(result.claimId);
      res.status(502).json({ success: false, error: "Vi fikk ikke sendt koden nå. Prøv igjen senere, eller kontakt oss." });
      return;
    }

    // The recipient is shown masked, never in full.
    const sentTo = maskEmail(result.recipient);
    // expiresAt and resendAvailableAt let selger.html keep the open claim (K1).
    const responseData: any = {
      claimId: result.claimId, status: "code_sent", sentTo, via: result.via, expiresInHours: CLAIM_CODE_VALID_HOURS,
      expiresAt: result.expiresAt, resendAvailableAt: result.resendAvailableAt,
    };
    if (returnDevCode) {
      // SMTP not configured off production — return code in response so dev/testing still works
      responseData.verificationCode = result.verificationCode;
      responseData._note = "E-post ikke konfigurert. Koden vises kun i testmodus.";
    }

    res.json({
      success: true,
      message: returnDevCode
        ? "Verifiseringskode generert (e-post ikke aktiv ennå)."
        : result.via === "farm_email"
          ? `Verifiseringskode sendt til gårdens e-post ${sentTo}.`
          : `Verifiseringskode sendt til ${sentTo}. E-postdomenet ditt er godkjent for å be om eierskap til profilen.`,
      data: responseData,
    });
  } catch (err: any) {
    // The detail (e.g. an SQLite constraint message) is logged, not returned:
    // it says nothing a claimant can act on.
    console.error(`[claim] request for agent ${agentId} failed:`, err?.message ?? err);
    res.status(500).json({ success: false, error: "Noe gikk galt med kravet. Prøv igjen senere, eller kontakt oss." });
  }
});

// ─── POST /agents/:id/claim/resend — the same code once more (K1) ─────────
// dev-request 2026-11-01-rfb-kravflyt-tal-eiere-fra-e-post: «Send koden på
// nytt» sends the SAME code to the SAME address it went to (decision 11=A:
// never to anything typed here), once, no sooner than 10 minutes after the
// first send and only while it is valid; it counts in the platform cap. The
// rules live in knowledgeService.resendClaimCode. Same per-IP limiter as the
// claim request.

router.post("/agents/:id/claim/resend", rfbClaimRequestLimiter, async (req: Request, res: Response) => {
  const { claimId } = req.body ?? {};
  const agentId = req.params.id as string;
  if (!claimId || typeof claimId !== "string") {
    res.status(400).json({ success: false, error: claimResendRefusedMessage("not_found") });
    return;
  }
  try {
    const result = knowledgeService.resendClaimCode(claimId, agentId);
    if (result.kind === "refused") {
      res.status(CLAIM_RESEND_REFUSED_STATUS[result.reason]).json({
        success: false,
        error: claimResendRefusedMessage(result.reason, result.retryAt),
        data: { claimId, reason: result.reason, ...(result.retryAt ? { retryAt: result.retryAt } : {}) },
      });
      return;
    }

    // Same bookkeeping lookup as the claim request above.
    const agent = marketplaceRegistry.getActiveAgents({ includeUnvetted: true }).find((a: any) => a.id === agentId);
    const resendAgentName = agent?.name || "Ukjent produsent";
    const emailResult = await emailService.sendVerificationCode(result.recipient, result.verificationCode, resendAgentName);
    recordClaimMail({ kind: "claim_code", claimId, agentId, email: result.recipient, agentName: resendAgentName, sendResult: emailResult });
    const dryRun = emailResult.success && emailResult.messageId === "DRY_RUN";
    const returnDevCode = dryRun && mayReturnDevClaimCode();
    if (!emailResult.success || (dryRun && !returnDevCode)) {
      // Nothing reached the address: the resend is given back.
      knowledgeService.markClaimResendUnsent(claimId);
      res.status(502).json({ success: false, error: "Vi fikk ikke sendt koden på nytt nå. Prøv igjen senere, eller kontakt oss." });
      return;
    }
    const sentTo = maskEmail(result.recipient);
    const data: Record<string, unknown> = { claimId, status: "code_sent", sentTo, via: result.via, expiresAt: result.expiresAt, resendAvailableAt: null };
    if (returnDevCode) data.verificationCode = result.verificationCode;
    res.json({ success: true, message: `Koden er sendt på nytt til ${claimCodeDestination(result.via, sentTo)}. Den er den samme som i den første e-posten.`, data });
  } catch (err: any) {
    console.error(`[claim] resend for agent ${agentId} failed:`, err?.message ?? err);
    res.status(500).json({ success: false, error: "Noe gikk galt. Prøv igjen senere, eller kontakt oss." });
  }
});

// ─── POST /agents/:id/claim/verify — Verify claim ──────────

router.post("/agents/:id/claim/verify", (req: Request, res: Response) => {
  const { claimId, code } = req.body ?? {};
  const agentId = req.params.id as string;
  // K3: Norwegian, with what to do next.
  if (!claimId || typeof claimId !== "string") {
    res.status(400).json({ success: false, error: "Vi finner ikke dette kravet. Start på nytt fra butikksiden med «Dette er min butikk».", data: { status: "not_found" } });
    return;
  }
  if (!code) {
    res.status(400).json({ success: false, error: "Skriv inn den 6-sifrede koden fra e-posten." });
    return;
  }

  // Bound to :id — a claim on another profile is not found (decision 11=A hardening).
  const result = knowledgeService.verifyClaim(claimId, code, agentId);
  if (!result.success) {
    if (result.status === "pending_review") {
      if (result.queued) notifyAdminClaimQueued(claimId);
      res.status(409).json({ success: false, error: result.error, data: { claimId, status: "pending_review" } });
      return;
    }
    // `status` (and the tries left on a wrong code) tell selger.html whether
    // to keep the code field and the stored open claim (K1/K3).
    res.status(400).json({
      success: false, error: result.error,
      data: { claimId, status: result.status, ...(result.attemptsLeft !== undefined ? { attemptsLeft: result.attemptsLeft } : {}) },
    });
    return;
  }

  // Recalculate trust score now that the agent is verified
  const newTrustScore = trustScoreService.update(agentId);

  // Send admin notification about the new verified claim
  try {
    const db = getDb();
    const claim = db.prepare(
      "SELECT claimant_name, claimant_email, source, recommendation FROM agent_claims WHERE id = ?"
    ).get(claimId) as any;
    const agent = db.prepare("SELECT name, is_verified FROM agents WHERE id = ?").get(agentId) as any;
    if (claim && agent) {
      // Slice 6 (punkt 4 A): one extra line when the badge was withheld.
      const badgeWithheld = agent.is_verified !== 1 &&
        (BADGE_WITHHELD_RECOMMENDATIONS as readonly string[]).includes(String(claim.recommendation ?? ""));
      emailService.sendAdminClaimNotification(
        agent.name,
        agentId,
        claim.claimant_name,
        claim.claimant_email,
        claim.source || "organic",
        badgeWithheld,
      ).catch((err: any) => console.error("[Admin notify] Failed:", err.message));
    }
  } catch (err: any) {
    console.error("[Admin notify] Error:", err.message);
  }

  // Punkt 9 (OWNER_CLAIM_DIRECT_PORTAL_ENABLED, default off): where the owner
  // page is on, the code just confirmed also opens the /eier session and
  // selger.html goes to /eier/<id>/portal. null = the body is as before.
  let ownerPortalPath: string | null = null;
  try {
    ownerPortalPath = issueOwnerSessionForClaimVerify(req, res, agentId, claimId);
  } catch (e) {
    console.error("[marketplace] owner session after claim verify failed:", e instanceof Error ? e.message : "error");
    ownerPortalPath = null;
  }

  res.json({
    success: true,
    message: "Agenten er nå din! Bruk claim-token for å oppdatere informasjon.",
    data: {
      claimToken: result.claimToken,
      agentId: agentId,
      trustScore: newTrustScore,
      ...(ownerPortalPath ? { redirectTo: ownerPortalPath } : {}),
    },
  });
});

// ─── POST /auth/login — Token-based login (single DB lookup) ──────────

router.post("/auth/login", (req: Request, res: Response) => {
  const { token } = req.body;
  if (!token) {
    res.status(400).json({ success: false, error: "Token er påkrevd" });
    return;
  }

  const claim = knowledgeService.getClaimByToken(token);
  if (!claim) {
    res.status(401).json({ success: false, error: "Ugyldig eller utløpt token" });
    return;
  }

  // Return the agent ID so the client can go straight to dashboard
  res.json({
    success: true,
    data: {
      agentId: claim.agentId,
      claimantName: claim.claimantName,
      // S1b punkt 6: tells /selger to swap «Meld nedlagt» for pause + «be om
      // sletting». Only present with OWNER_PAUSE_ENABLED on (off = unchanged body).
      ...(ownerPauseEnabled() ? { ownerPauseEnabled: true } : {}),
    },
  });
});

// ─── POST /auth/magic-link — Request magic link login ──────────

router.post("/auth/magic-link", async (req: Request, res: Response) => {
  const { email } = req.body;
  if (!email) {
    res.status(400).json({ success: false, error: "E-post er påkrevd" });
    return;
  }

  try {
    const result = knowledgeService.createMagicLink(email.toLowerCase().trim());
    if (!result.success) {
      // Don't reveal whether email exists — always show success to prevent enumeration
      res.json({ success: true, message: "Hvis e-posten er registrert, vil du motta en innloggingslenke." });
      return;
    }

    const baseUrl = process.env.APP_URL || "https://rettfrabonden.com";
    // Path-based URL (no `=` in plaintext) so SMTP relays cannot mangle it as
    // quoted-printable. Redirect route below sends browser to /selger?magic=...
    // where existing JS reads it from window.location.search.
    // See `GET /auth/m/:token` route below.
    const magicUrl = `${baseUrl}/api/marketplace/auth/m/${result.token}`;

    await emailService.sendMagicLink(email, magicUrl, result.agentName || "din agent");

    res.json({
      success: true,
      message: "Hvis e-posten er registrert, vil du motta en innloggingslenke.",
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: "Kunne ikke sende innloggingslenke" });
  }
});

// ─── GET /auth/magic-verify — Verify magic link token ──────────

router.get("/auth/magic-verify", (req: Request, res: Response) => {
  const token = req.query.token as string;
  if (!token) {
    res.status(400).json({ success: false, error: "Token mangler" });
    return;
  }

  const result = knowledgeService.verifyMagicLink(token);
  if (!result.success) {
    res.status(401).json({ success: false, error: result.error });
    return;
  }

  // S1b punkt 5 (OWNER_UNIFIED_SESSION_ENABLED, default off): the same login
  // also opens the /eier owner session (HttpOnly cookie), so statistics,
  // orders and the owner portal need no second login. Never fails the login.
  try {
    if (result.agentId && result.email) issueOwnerSessionForSelgerLogin(req, res, result.agentId, result.email);
  } catch (e) {
    console.error("[marketplace] unified owner session failed:", e instanceof Error ? e.message : "error");
  }

  res.json({
    success: true,
    data: {
      agentId: result.agentId,
      claimToken: result.claimToken,
      claimantName: result.claimantName,
    },
  });
});

// ─── GET /auth/m/:token — Path-based magic redirect ──────────
// Email plaintext URLs don't tolerate `=` reliably (Resend SMTP relay
// re-encodes as quoted-printable, mangling `?magic=<hex>` so receivers
// see `?magic7b...` (= dropped) or `?magic\u00ef\u00bf\u00bd518d...` (replacement char).
// 2026-05-05: rfb-supervisor confirmed `textEncoding: base64` on app side
// did not help — relay re-encodes downstream.) This route accepts the
// token in the path (no `=`) and 302-redirects to /selger?magic=<token>
// where existing selger.html JS handles auto-login.
router.get("/auth/m/:token", (req: Request, res: Response) => {
  const token = req.params.token as string;
  if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) {
    res.status(400).send("Ugyldig lenke");
    return;
  }
  res.redirect(302, `/selger?magic=${encodeURIComponent(token)}`);
});

// ─── POST /agents/:id/unclaim — Give up ownership ──────────

router.post("/agents/:id/unclaim", (req: Request, res: Response) => {
  const claimToken = (req.headers["x-claim-token"] as string) || "";
  const agentId = req.params.id as string;
  if (!claimToken) {
    res.status(401).json({ success: false, error: "Claim token påkrevd" });
    return;
  }

  const claim = knowledgeService.getClaimByToken(claimToken);
  if (!claim || claim.agentId !== agentId) {
    res.status(403).json({ success: false, error: "Ikke autorisert for denne agenten" });
    return;
  }

  try {
    const db = getDb();
    // One transaction: the claim goes and the login rows go with it, or
    // neither does (dev-request 2026-11-06-rfb-krav-for-portal-og-okter-ved-
    // eierskifte, spec point 2).
    db.transaction(() => {
      // Remove this specific claim
      db.prepare("DELETE FROM agent_claims WHERE agent_id = ? AND claim_token = ?").run(agentId, claimToken);

      // Check if any other verified claims remain for this agent
      const remainingClaims = db.prepare(
        "SELECT COUNT(*) as c FROM agent_claims WHERE agent_id = ? AND status = 'verified'"
      ).get(agentId) as any;

      if (remainingClaims.c === 0) {
        // No owners left — reset verified status and data source
        db.prepare("UPDATE agents SET is_verified = 0 WHERE id = ?").run(agentId);
        db.prepare("UPDATE agent_knowledge SET data_source = 'auto' WHERE agent_id = ?").run(agentId);
      }

      // /eier sessions and open login links for the profile end here. A
      // remaining verified co-owner keeps theirs (still an owner); with no
      // owner left, every row for the profile is revoked.
      revokeOwnerAccessExceptVerifiedOwners(db, agentId, "unclaim");
    })();

    // Recalculate trust score
    trustScoreService.update(agentId);

    res.json({ success: true, message: "Eierskap frasagt" });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── POST /admin/agents/:id/reset-claim — Admin: reset verified/claim status ──

router.post("/admin/agents/:id/reset-claim", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  const agentId = req.params.id as string;
  if (!expectedKey) {
    res.status(503).json({ success: false, error: "Admin not configured" });
    return;
  }
  const adminKey = req.headers["x-admin-key"] as string;
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Admin key required" });
    return;
  }

  try {
    const db = getDb();
    // One transaction: ownership reset and login-row revocation succeed or
    // fail together, so a reset never leaves the old owner's sessions live
    // (dev-request 2026-11-06-rfb-krav-for-portal-og-okter-ved-eierskifte).
    db.transaction(() => {
      db.prepare("UPDATE agents SET is_verified = 0 WHERE id = ?").run(agentId);
      // Ownership given by the order activation link (skive 2) is revoked here
      // too; other claimed_via stamps are left as before.
      db.prepare("UPDATE agents SET claimed_at = NULL, claimed_via = NULL WHERE id = ? AND claimed_via = 'activation_link'").run(agentId);
      db.prepare("DELETE FROM agent_claims WHERE agent_id = ?").run(agentId);
      db.prepare("UPDATE agent_knowledge SET data_source = 'auto' WHERE agent_id = ?").run(agentId);
      // S1b punkt 7 (dev-request 2026-10-22-rfb-mine-valg-eierbrytere): a
      // pending owner change of the order e-mail belongs to the old owner —
      // kill it. Best-effort: a DB without the table never breaks reset-claim.
      try {
        db.prepare(
          "UPDATE owner_order_email_change SET outcome = 'superseded', consumed_at = ? WHERE agent_id = ? AND outcome IS NULL AND consumed_at IS NULL"
        ).run(new Date().toISOString(), agentId);
      } catch { /* table missing — nothing pending */ }
      // Every /eier session and open login link for the profile (no verified
      // owner remains after the DELETE above).
      revokeOwnerAccessExceptVerifiedOwners(db, agentId, "reset-claim");
    })();
    trustScoreService.update(agentId);
    res.json({ success: true, message: "Claim and verification reset" });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── PUT /agents/:id/knowledge — Update knowledge ───────────
// Authenticated via claim token, API key, OR admin key.
// Admin key uses upsertKnowledge (dataSource: "auto") for enrichment.
// Claim token / API key uses ownerUpdate (dataSource: "owner").

router.put("/agents/:id/knowledge", async (req: Request, res: Response) => {
  const claimToken = (req.headers["x-claim-token"] as string) || "";
  const apiKey = (req.headers["x-api-key"] as string) || "";
  const adminKeyHeader = (req.headers["x-admin-key"] as string) || "";
  const expectedAdminKey = getAdminKey();
  const agentId = req.params.id as string;

  let authorized = false;
  let isAdmin = false;

  // 1. Admin key — for automated enrichment (dataSource: "auto")
  if (expectedAdminKey && adminKeyHeader && adminKeyHeader === expectedAdminKey) {
    authorized = true;
    isAdmin = true;
  }

  // 2. Claim token — seller who has claimed their agent
  if (!authorized && claimToken) {
    const claim = knowledgeService.getClaimByToken(claimToken);
    if (claim && claim.agentId === agentId) authorized = true;
  }

  // 3. API key — agent's own key from registration
  if (!authorized && apiKey) {
    const agent = marketplaceRegistry.getAgentByApiKey(apiKey);
    if (agent && agent.id === agentId) authorized = true;
  }

  if (!authorized) {
    res.status(403).json({ success: false, error: "Ikke autorisert. Bruk X-Admin-Key, X-Claim-Token eller X-API-Key header." });
    return;
  }

  // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
  // pause-mekanisk-gjerde; PR review finding 1, scan result) ────────────────
  // Not one of the six the review named, but found by walking the SKILL's own
  // call list: `lokal-agent-enrichment` PHASE 2D does TWO PUTs per enriched
  // agent, and THIS is the first of them (`PUT $BASE/api/marketplace/agents/
  // {ID}/knowledge`) — by volume the most-used enrichment write there is.
  // Leaving it open would have made "the fence covers the routine" false.
  //
  // Scoped to the ADMIN lane on purpose. The claim-token and API-key lanes
  // below are a PRODUCER editing their own profile — self-service, not
  // enrichment. An internal enrichment pause is not a reason to lock a
  // producer out of their own page, and widening it to do so would be an
  // unrequested behaviour change well outside this dev-request.
  if (isAdmin) {
    const pauseBlock = enrichmentWritePauseBlockForAgents(getDb, [agentId]);
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  // dev-request 2026-08-25-agent-knowledge-about-code-artifact-gap: this is
  // THIS ROUTE'S sibling-field gap the dev-request was filed for — the
  // comment right above (Enrichment write-pause gate) already documents
  // this as "by volume the most-used enrichment write" for `about`, yet
  // (until now) `req.body` was passed straight into upsertKnowledge/
  // ownerUpdate with ZERO content validation, while this route's OWN
  // sibling endpoint two below (`PUT /agents/:id/description`) got the full
  // looksLikeCodeArtifact gate on `description` back in #706. Same
  // detector, same rejection message text as every other gate in this file,
  // wrapped in this route's own {success, error} response shape. Guards
  // both the admin/enrichment lane and the owner/claim-token lane — a
  // producer pasting scraped page text into their own profile is exactly as
  // real a path as the automated enrichment one (see the sibling
  // `/agents/:id/description` gate's own comment for that precedent).
  // upsertKnowledge() stores about with its HTML codes decoded: every check
  // from here on, the organic one included, judges that text.
  if (typeof req.body?.about === "string") req.body.about = storableProse(req.body.about);
  if (typeof req.body?.about === "string" && looksLikeCodeArtifact(req.body.about)) {
    res.status(400).json({ success: false, error: "about contains code/script artifacts — rejected" });
    return;
  }
  if (typeof req.body?.about === "string" && hasInternalNote(req.body.about)) {
    res.status(400).json({ success: false, error: "about contains an internal pipeline note — rejected" });
    return;
  }
  // Integration test 2026-10-17 (I-G): products the write path cannot store
  // (text, a null product, a product whose name is not text) used to throw a
  // TypeError in normalizeProducts, answered below as 400 with the raw
  // JavaScript text. Refused here with the field's path, before the phone
  // guard fetches anything; upsertKnowledge applies the same check.
  const productsError = productsWriteError(req.body?.products);
  if (productsError) {
    res.status(400).json({ success: false, error: productsError.message, field: productsError.field });
    return;
  }

  // ── Phone write guard (W40 RFB spot-check, Aalan Gård) ─────────────────
  // ADMIN lane only — the claim-token / API-key lanes are the producer
  // editing their own profile and are never gated here. Aalan Gård got an
  // LLM-invented number through exactly this call (lokal-agent-enrichment
  // PHASE 2D step 1, dataSource auto, no source_url). An admin phone value is
  // now written only when it is SEEN on the page the write names:
  // `phone_source_url` in the body (or a `field_provenance.phone` record with
  // `source_url` for the same number), fetched server-side through the
  // SSRF-guarded fetchPage with a per-host 429 cooldown; an unreadable page
  // means "could not check" => not written (mirrors lokal#967). Exempt:
  // clearing (""), re-sending the stored number, and an owner relay WITH
  // `owner_relay_evidence: {channel, ref, received_at}` (CS writing what the
  // producer told us by e-mail) — logged + audited. The admin key is shared
  // by CS and the enrichment routine, so `dataSource: "owner"` alone (or an
  // owner provenance record, which this route does not even persist) is NOT
  // an exemption. See services/phone-source-write-guard.ts.
  // A refused phone is dropped and the rest of the body is still written
  // (HTTP 200 + `phone_write` + `phone_rejected_reason`); when the phone was
  // the only field in the body the call is a 422 with the same fields.
  let body: Record<string, unknown> = (req.body ?? {}) as Record<string, unknown>;
  // Økologi S3b (RFB_ORGANIC_CLAIM_GATE): ADMIN lane only — the enrichment
  // routine's most-used write. Free text (about, a product note) with an
  // organic claim is refused before anything is written; specialties,
  // certifications and product names lose their organic entries. The claim-
  // token / API-key lanes (the producer's own edit, S3c) are not gated.
  if (isAdmin) {
    const og = adminOrganicGate(agentId, body);
    if (og && og.refused.length > 0) {
      logOrganicClaimGate("PUT /agents/:id/knowledge", REFUSED_ORGANIC_CLAIM_UNVERIFIED, agentId, og.refused[0].field);
      res.status(400).json(organicRefusalBody(og.refused[0].field, agentId));
      return;
    }
    if (og && og.stripped.length > 0) {
      body = og.data;
      logOrganicStripped("PUT /agents/:id/knowledge", agentId, og.stripped);
    }
  }
  // dev-request 2026-11-08-rfb-adresse-skriveveier-respekterer-admin-retting:
  // ADMIN lane only (the owner lanes always pass). An address a person
  // corrected with POST /admin/agents/content-correction is not replaced by a
  // different value; it is dropped from the body, the rest is written as
  // before, and the response carries address_rejected_reason. `dataSource:
  // "owner"` on the shared admin key is not the owner (same rule as below).
  let addressRejectedReason: string | undefined;
  if (isAdmin && body.address !== undefined && body.address !== null && adminCorrectedAddressBlocks(getDb(), agentId, body.address)) {
    addressRejectedReason = ADMIN_CORRECTED;
    console.log(`[knowledge PUT] admin address write REFUSED for agent ${agentId} — ${ADMIN_CORRECTED}; not written`);
    const { address: _droppedAddress, ...restBody } = body;
    body = restBody;
  }
  // dev-request 2026-12-22-rfb-feil-adresser-fra-navnesok: same rule for the
  // postal code that was corrected together with the address.
  let postalCodeRejectedReason: string | undefined;
  if (isAdmin && body.postalCode !== undefined && body.postalCode !== null && adminCorrectedFieldBlocks(getDb(), agentId, "postal_code", body.postalCode)) {
    postalCodeRejectedReason = ADMIN_CORRECTED;
    console.log(`[knowledge PUT] admin postal code write REFUSED for agent ${agentId} — ${ADMIN_CORRECTED}; not written`);
    const { postalCode: _droppedPostalCode, ...restBody } = body;
    body = restBody;
  }
  // dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn (slice
  // 2): same rule for an about text corrected with content-correction
  // (incident 2026-12-11 — the enrichment routine's admin-key call through
  // this route replaced one). Dropped, the rest is written as before, and the
  // response carries about_rejected_reason. null is not a write here
  // (upsertKnowledge keeps the stored about), so it is left alone.
  let aboutRejectedReason: string | undefined;
  if (isAdmin && body.about !== undefined && body.about !== null && adminCorrectedAboutBlocks(getDb(), agentId, body.about)) {
    aboutRejectedReason = ADMIN_CORRECTED;
    console.log(`[knowledge PUT] admin about write REFUSED for agent ${agentId} — ${ADMIN_CORRECTED}; not written`);
    const { about: _droppedAbout, ...restBody } = body;
    body = restBody;
  }
  // Økologi: the routine reads this about without its organic sentences (or as
  // empty), so it does not replace it from here (organic-public.ts).
  if (isAdmin && withheldTextBlocksWrite(getDb(), agentId, "about", body.about)) {
    aboutRejectedReason = WITHHELD_ORGANIC_TEXT;
    console.log(`[knowledge PUT] admin about write REFUSED for agent ${agentId} — ${WITHHELD_ORGANIC_TEXT}; not written`);
    const { about: _withheldAbout, ...restBody } = body;
    body = restBody;
  }
  let phoneWrite: PhoneWriteVerdict | undefined;
  let phoneBefore: string | null = null;
  if (isAdmin && typeof body.phone === "string") {
    const fp = body.field_provenance && typeof body.field_provenance === "object"
      ? (body.field_provenance as Record<string, unknown>)
      : undefined;
    phoneBefore = knowledgeService.getKnowledge(agentId)?.phone ?? null;
    phoneWrite = await guardAutoPhoneWrite({
      phone: body.phone,
      existingPhone: phoneBefore,
      explicitSourceUrl: body.phone_source_url,
      fieldProvenancePhone: fp?.phone,
      ownerRelayEvidence: body.owner_relay_evidence,
      adminRemovedCheck: { db: getDb(), agentId },
    });
    if (!phoneWrite.allowed) {
      console.log(
        `[knowledge PUT] admin phone write REJECTED for agent ${agentId} — ${phoneWrite.outcome}` +
          (phoneWrite.source_url ? ` (${phoneWrite.source_url})` : "") + "; not written",
      );
      const { phone: _dropped, ...rest } = body;
      body = rest;
      const otherKeys = Object.keys(body).filter(
        (k) => !["dataSource", "phone_source_url", "field_provenance", "owner_relay_evidence"].includes(k) && body[k] !== undefined,
      );
      if (otherKeys.length === 0) {
        res.status(422).json({
          success: false,
          error: "phone_not_substantiated",
          phone_write: phoneWrite,
          phone_rejected_reason: phoneWrite.outcome,
          ...(addressRejectedReason ? { address_rejected_reason: addressRejectedReason } : {}),
          ...(postalCodeRejectedReason ? { postal_code_rejected_reason: postalCodeRejectedReason } : {}),
          ...(aboutRejectedReason ? { about_rejected_reason: aboutRejectedReason } : {}),
        });
        return;
      }
    }
  }

  try {
    // A corrected address must move the map pin. PUT /admin/knowledge and the
    // homepage/google batch writers already reset the geocode on a real
    // address change, but this route — the one customer service uses for
    // corrections — did not: after a correction the producer kept its old
    // coordinate (Snill Bie and Myrvold Gård, 2026-10-05: pins 321 and
    // 398 km away from the corrected address, still matched by radius
    // searches in the wrong county). Compared before/after the write so a
    // re-sent identical address never resets a good geocode.
    const placeBefore = knowledgeService.getKnowledge(agentId);
    let ownerLockSkipped: SkippedKnowledgeField[] = [];
    if (isAdmin) {
      // Admin enrichment — preserve dataSource as "auto" (or what's in body).
      // Not the owner path: with OWNER_LOCK_ENFORCE_WRITES on, owner-locked
      // fields are left alone and listed in the response as skipped.
      ownerLockSkipped = knowledgeService.upsertKnowledge(agentId, {
        ...(body as any),
        dataSource: (body.dataSource as any) || "auto",
      }).skipped;
    } else {
      // Owner update — sets dataSource to "owner"
      knowledgeService.ownerUpdate(agentId, req.body);
    }

    const placeAfter = knowledgeService.getKnowledge(agentId);
    const addressMoved =
      (placeBefore?.address ?? "") !== (placeAfter?.address ?? "") ||
      (placeBefore?.postalCode ?? "") !== (placeAfter?.postalCode ?? "");
    if (addressMoved) invalidateAgentGeocode(getDb(), agentId);

    // W40 write guards: every owner-relay phone write is logged + audited.
    if (phoneWrite?.outcome === "owner_relay" && phoneWrite.owner_relay_evidence && typeof body.phone === "string") {
      recordOwnerRelayPhoneAudit(getDb(), agentId, phoneBefore, body.phone, phoneWrite.owner_relay_evidence, "put_agents_knowledge");
    }

    // Recalculate trust score — completeness signal changes with every update
    const newTrustScore = trustScoreService.update(agentId);

    const updated = knowledgeService.getAgentInfo(agentId);
    res.json({
      success: true,
      message: isAdmin ? "Kunnskapsdata beriket (auto)" : "Kunnskapsdata oppdatert",
      data: { ...updated, trustScore: newTrustScore },
      // Same flag PUT /admin/knowledge reports; absent when nothing moved.
      ...(addressMoved ? { geocode_invalidated: true } : {}),
      // Owner lock: present only when a field was left alone (flag on).
      ...(ownerLockSkipped.length ? { skipped: ownerLockSkipped } : {}),
      // W40 write guards: present only on an admin call that carried `phone`.
      ...(phoneWrite ? { phone_write: phoneWrite } : {}),
      ...(phoneWrite && !phoneWrite.allowed ? { phone_rejected_reason: phoneWrite.outcome } : {}),
      // Present only when an admin-corrected address was left alone ("admin_corrected").
      ...(addressRejectedReason ? { address_rejected_reason: addressRejectedReason } : {}),
      ...(postalCodeRejectedReason ? { postal_code_rejected_reason: postalCodeRejectedReason } : {}),
      // Present only when an admin-corrected about was left alone ("admin_corrected").
      ...(aboutRejectedReason ? { about_rejected_reason: aboutRejectedReason } : {}),
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ─── PUT /agents/:id/description — Write agent.name + agent.description (PR-42) ─
// The `/knowledge` endpoint writes `agent_knowledge.about` (long-form bio).
// THIS endpoint writes the columns on the `agents` table that drive
// h1/title/og:description/Schema.org meta tags on /produsent/<slug>.
//
// Why a separate endpoint:
// - CS-agent and orchestrator both confirmed 2026-05-12..15 that they could
//   not find a discoverable path to fix `agents.name`/`agents.description`.
//   (PATCH /agents/:id exists with the same auth and column-set but the
//    /knowledge sibling is what CS reaches for; this alias makes the write
//    path symmetrical and discoverable.)
// - Two real instances broke autonomous CS: PAN (2026-05-14) + Fiddan (2026-05-15).
//   Both required Daniel-attestation + manual DB write. This endpoint closes
//   that dev-debt class so future B2-HIGH-evidens corrections can land
//   autonomously.
//
// Auth model mirrors PUT /agents/:id/knowledge:
//   1. X-Admin-Key   → admin enrichment / CS-relay fixes
//   2. X-Claim-Token → producer who has claimed their listing
//   3. X-API-Key     → agent's own key
//
// Body: { name?: string, description?: string }
//   - Both fields optional; at least one required.
//   - name: 1..200 chars after trim
//   - description: 1..500 chars after trim
//   - Any other field in the body is rejected (so callers don't accidentally
//     overwrite city/categories/tags via this endpoint — those have their
//     own routes via /knowledge and PATCH /agents/:id).
router.put("/agents/:id/description", (req: Request, res: Response) => {
  const claimToken = (req.headers["x-claim-token"] as string) || "";
  const apiKey = (req.headers["x-api-key"] as string) || "";
  const adminKeyHeader = (req.headers["x-admin-key"] as string) || "";
  const expectedAdminKey = getAdminKey();
  const agentId = req.params.id as string;

  let authorized = false;
  let adminLane = false;

  if (expectedAdminKey && adminKeyHeader && adminKeyHeader === expectedAdminKey) {
    authorized = true;
    adminLane = true;
  }
  if (!authorized && claimToken) {
    const claim = knowledgeService.getClaimByToken(claimToken);
    if (claim && claim.agentId === agentId) authorized = true;
  }
  if (!authorized && apiKey) {
    const a = marketplaceRegistry.getAgentByApiKey(apiKey);
    if (a && a.id === agentId) authorized = true;
  }

  if (!authorized) {
    res.status(403).json({
      success: false,
      error: "Ikke autorisert. Bruk X-Admin-Key, X-Claim-Token eller X-API-Key header.",
    });
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const ALLOWED = new Set(["name", "description"]);
  const extra = Object.keys(body).filter((k) => !ALLOWED.has(k));
  if (extra.length > 0) {
    res.status(400).json({
      success: false,
      error: `Felt ikke tillatt på denne pathen: ${extra.join(", ")}. Bruk PUT /agents/:id/knowledge eller PATCH /agents/:id for andre felter.`,
    });
    return;
  }

  const updates: { name?: string; description?: string } = {};
  if (typeof body.name === "string") {
    const trimmed = body.name.trim();
    if (trimmed.length < 1 || trimmed.length > 200) {
      res.status(400).json({ success: false, error: "name må være 1-200 tegn etter trim." });
      return;
    }
    updates.name = trimmed;
  } else if (body.name !== undefined) {
    res.status(400).json({ success: false, error: "name må være string." });
    return;
  }

  if (typeof body.description === "string") {
    // storableProse: the text updateAgent() stores is the one judged here.
    const trimmed = storableProse(body.description.trim());
    if (trimmed.length < 1 || trimmed.length > 500) {
      res.status(400).json({ success: false, error: "description må være 1-500 tegn etter trim." });
      return;
    }
    // dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding: the
    // round-2 review found this route unguarded — reachable via
    // X-Claim-Token (a producer's OWN claim, the most realistic real-world
    // path for this exact defect: a producer pastes scraped page text in
    // here themselves), X-Admin-Key, or X-API-Key — and it only validated
    // length before this. Same detector as the PATCH/PUT siblings; message
    // text matches theirs exactly, wrapped in this route's own
    // {success, error} response shape (unchanged from every other
    // validation branch in this handler). `null` is already rejected above
    // by the `typeof body.description === "string"` check itself (falls
    // through to the "må være string" branch below) — no separate null
    // check needed on this route.
    if (looksLikeCodeArtifact(trimmed)) {
      res.status(400).json({ success: false, error: "description contains code/script artifacts — rejected" });
      return;
    }
    if (hasInternalNote(trimmed)) {
      res.status(400).json({ success: false, error: "description contains an internal pipeline note — rejected" });
      return;
    }
    // Økologi S3b (RFB_ORGANIC_CLAIM_GATE): admin lane only (claim token /
    // API key = the producer's own edit, S3c).
    if (adminLane) {
      const og = adminOrganicGate(agentId, { description: trimmed });
      if (og && og.refused.length > 0) {
        logOrganicClaimGate("PUT /agents/:id/description", REFUSED_ORGANIC_CLAIM_UNVERIFIED, agentId, "description");
        res.status(400).json(organicRefusalBody("description", agentId));
        return;
      }
    }
    if (adminLane && withheldTextBlocksWrite(getDb(), agentId, "description", trimmed)) {
      res.status(409).json(withheldRefusalBody("description", agentId));
      return;
    }
    updates.description = trimmed;
  } else if (body.description !== undefined) {
    res.status(400).json({ success: false, error: "description må være string." });
    return;
  }

  if (updates.name === undefined && updates.description === undefined) {
    res.status(400).json({
      success: false,
      error: "Trenger minst ett av: name, description.",
    });
    return;
  }

  const updated = marketplaceRegistry.updateAgent(agentId, updates);
  if (!updated) {
    res.status(404).json({ success: false, error: "Agent ikke funnet." });
    return;
  }

  res.json({
    success: true,
    message: "Agent navn/beskrivelse oppdatert",
    data: {
      id: updated.id,
      name: updated.name,
      description: updated.description,
    },
  });
});

// ─── PATCH /agents/:id/products/:productId/availability — producer-set
// availability (dev-request 2026-07-13-supply-graph-v1, salvage slice) ─────
// Auth model mirrors PUT /agents/:id/knowledge exactly:
//   1. X-Admin-Key   → admin/CS-relay
//   2. X-Claim-Token → producer who has claimed their listing
//   3. X-API-Key     → agent's own key
// Body: { availability: string } — any non-empty string, same open contract
// as the existing `products.availability` column has everywhere else in
// this codebase (no enum validation exists for it, so none is added here).
// Writes go through setProducerAvailabilityByProductId(), which scopes the
// UPDATE to (id AND agent_id) so a producer can never touch another
// agent's product — 404 when the productId doesn't belong to this agentId.
router.patch("/agents/:id/products/:productId/availability", (req: Request, res: Response) => {
  const claimToken = (req.headers["x-claim-token"] as string) || "";
  const apiKey = (req.headers["x-api-key"] as string) || "";
  const adminKeyHeader = (req.headers["x-admin-key"] as string) || "";
  const expectedAdminKey = getAdminKey();
  const agentId = req.params.id as string;
  const productId = req.params.productId as string;

  let authorized = false;

  if (expectedAdminKey && adminKeyHeader && adminKeyHeader === expectedAdminKey) {
    authorized = true;
  }
  if (!authorized && claimToken) {
    const claim = knowledgeService.getClaimByToken(claimToken);
    if (claim && claim.agentId === agentId) authorized = true;
  }
  if (!authorized && apiKey) {
    const a = marketplaceRegistry.getAgentByApiKey(apiKey);
    if (a && a.id === agentId) authorized = true;
  }

  if (!authorized) {
    res.status(403).json({
      success: false,
      error: "Ikke autorisert. Bruk X-Admin-Key, X-Claim-Token eller X-API-Key header.",
    });
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const availability = body.availability;
  if (typeof availability !== "string" || availability.trim().length === 0) {
    res.status(400).json({ success: false, error: "availability må være en ikke-tom string." });
    return;
  }

  const result = setProducerAvailabilityByProductId(agentId, productId, availability);
  if (!result.success) {
    res.status(404).json({ success: false, error: "Produkt ikke funnet for denne agenten." });
    return;
  }

  res.json({
    success: true,
    message: "Tilgjengelighet oppdatert",
    data: { id: result.productId, availability },
  });
});

// ─── POST /admin/register — Relaxed registration for auto-discovery ──
// Only requires name — everything else gets sensible defaults.
// Agents registered this way get lower trust scores until enriched,
// because the completeness signal penalizes missing fields automatically.
// The PUBLIC /register keeps strict requirements — producers who
// self-register MUST provide email, URL, etc. for verification.

router.post("/admin/register", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;

  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
  // pause-mekanisk-gjerde; PR review finding 1) ────────────────────────────
  // THIS is the endpoint `lokal-agent-enrichment` registers producers through
  // (SKILL PHASE 1: `POST $BASE/api/marketplace/admin/register`) — the surface
  // that put 5 producers into prod on 2026-08-20 while an RFB pause was live.
  // The first cut of this branch gated admin-agents.ts's similarly-named
  // /register instead, which the routine does not call. Runs FIRST — before
  // Zod, before the blocklist lookup, before the INSERT — and fails CLOSED.
  // A new agent has no row to read a vertical off; the INSERT never writes
  // vertical_id, so the row lands on the column default 'rfb' and the gate
  // resolves the vertical from the same place (unknown → 'rfb', never an
  // escape hatch). marketplaceRegistry.register() re-checks this itself.
  {
    const pauseBlock = enrichmentWritePauseBlock(
      getDb,
      normalizeEnrichmentVertical((req.body as { vertical_id?: unknown } | undefined)?.vertical_id),
    );
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  try {
    const registration = AdminRegistrationSchema.parse(req.body);
    // register() stores name and text with their HTML codes decoded: judge
    // those, in the text gates and in the blocklist lookup further down.
    registration.name = storableName(registration.name);
    registration.description = storableProse(registration.description);

    // dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding
    // (round-3 repo-wide re-search finding): this is the endpoint
    // lokal-agent-enrichment itself registers producers through (see the
    // enrichment-write-pause gate comment right above this handler), and
    // marketplaceRegistry.register() below writes `registration.description`
    // straight into `agents.description` with zero content validation of
    // its own — AdminRegistrationSchema only defaults it to "". An empty
    // default correctly passes (looksLikeCodeArtifact("") === false).
    if (looksLikeCodeArtifact(registration.description)) {
      res.status(400).json({ success: false, error: "description contains code/script artifacts — rejected" });
      return;
    }
    // Daniel 2026-09-03 ("Interne notater skal ikke vises"): same door, same
    // shape, for an enrichment routine's own verification note.
    if (hasInternalNote(registration.description)) {
      res.status(400).json({ success: false, error: "description contains an internal pipeline note — rejected" });
      return;
    }
    // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-beskrivelser.
    if (looksLikeThemeSpam(registration.description)) {
      res.status(400).json({ success: false, error: "description looks like gambling/theme spam (hijacked domain) — rejected" });
      return;
    }
    // Økologi S3b (RFB_ORGANIC_CLAIM_GATE): the enrichment routine's
    // registration door. A net-new agent never has a valid Debio status, so
    // with the flag on a description with an organic claim is refused and
    // tags / categories / skill tags lose their organic entries.
    let organicStrippedOnRegister: string[] = [];
    {
      const og = adminOrganicGate(null, registration as unknown as Record<string, unknown>);
      if (og && og.refused.length > 0) {
        logOrganicClaimGate("POST /admin/register", REFUSED_ORGANIC_CLAIM_UNVERIFIED, `new:${registration.name}`, og.refused[0].field);
        res.status(400).json(organicRefusalBody(og.refused[0].field, null));
        return;
      }
      if (og && og.stripped.length > 0) {
        Object.assign(registration, { tags: og.data.tags, categories: og.data.categories, skills: og.data.skills });
        organicStrippedOnRegister = og.stripped;
      }
    }

    // Blocklist gate — discovery agent should never re-insert a producer who opted out.
    const blocked = isBlocked({
      name: registration.name,
      website: (registration as any).url,
      email: (registration as any).contactEmail,
      orgNr: (registration as any).orgNr,
    });
    if (blocked.blocked) {
      console.log(`[blocklist] refused /admin/register for ${registration.name} (matched ${blocked.matchedBy})`);
      res.status(409).json({ success: false, error: "Produsent på blokklisten", matchedBy: blocked.matchedBy });
      return;
    }

    // Cast needed: AdminRegistration has optional contactEmail and flexible capabilities,
    // but after Zod parsing all defaults are filled. The DB insert handles both shapes.
    const agent = marketplaceRegistry.register(registration as any);
    logOrganicStripped("POST /admin/register", agent.id, organicStrippedOnRegister);

    interactionLogger.log("register", {
      agentId: agent.id,
      metadata: { name: agent.name, role: agent.role, city: agent.location?.city, source: "admin" },
      ipAddress: req.ip,
    });

    res.status(201).json({
      success: true,
      message: "Agent registrert via admin (relaxed schema)",
      data: {
        id: agent.id,
        apiKey: agent.apiKey,
        agentCardUrl: `${getBaseUrl(req)}/api/marketplace/agents/${agent.id}/card`,
        registeredAt: agent.registeredAt,
      },
    });
  } catch (error: any) {
    // Same as the public route: a pause that went live between the gate and
    // the INSERT is still a 423, never a 500.
    if (sendEnrichmentWritePausedIfPaused(error, res)) return;
    if (error.name === "ZodError") {
      res.status(400).json({
        success: false,
        error: "Ugyldig registrering",
        details: (error as any).issues ?? error.errors,
      });
    } else {
      console.error("[admin/register] Error:", error);
      res.status(500).json({ success: false, error: error.message || "Intern feil" });
    }
  }
});

// ─── POST /admin/bulk-enrich — Batch enrich multiple agents ──
// Accepts an array of { agentId, data } objects.
// Uses the existing bulkEnrich method (dataSource: "auto").
// Requires ADMIN_KEY header.

// W40 write guards: max concurrent source-page fetches for bulk-enrich's
// phone checks.
const BULK_PHONE_CHECK_CONCURRENCY = 3;

router.post("/admin/bulk-enrich", async (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;

  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const { agents } = req.body;
  if (!Array.isArray(agents) || agents.length === 0) {
    res.status(400).json({ success: false, error: "Forventer { agents: [{ agentId, data }] }" });
    return;
  }

  // ── Enrichment write-pause gate (scan result, same dev-request) ───────────
  // The batch sibling of PUT /agents/:id/knowledge above: admin-only, writes
  // agent_knowledge through the same knowledgeService, and would otherwise be
  // a one-call way around every gate on this page. Per-REQUEST over the whole
  // batch, same policy as every other gated surface.
  {
    const pauseBlock = enrichmentWritePauseBlockForAgents(
      getDb,
      (agents as unknown[]).map((a) => {
        const id = (a as { agentId?: unknown; id?: unknown } | null)?.agentId ?? (a as any)?.id;
        return typeof id === "string" ? id : "";
      }),
    );
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  try {
    const enrichments = agents.map((a: any) => ({
      agentId: a.agentId || a.id,
      data: a.data || a,
    }));

    // dev-request 2026-08-25-agent-knowledge-about-code-artifact-gap: this
    // batch route's own comment above already flags it as "the batch
    // sibling of PUT /agents/:id/knowledge" — same knowledgeService.
    // upsertKnowledge write, so it needs the same `about` code-artifact
    // gate that route just got. Scoped to just the `about` field per entry
    // (not the whole batch/agent) — mirrors homepage-content-refresh's
    // "never produce this ONE candidate, everything else unaffected"
    // discipline rather than failing an entire agent's enrichment (or the
    // whole batch) over one bad field.
    let aboutRejected = 0;
    for (const e of enrichments) {
      // Judged as upsertKnowledge() stores it, here and in the organic gate below.
      if (typeof e.data?.about === "string") e.data = { ...e.data, about: storableProse(e.data.about) };
      if (typeof e.data?.about === "string" && looksLikeCodeArtifact(e.data.about)) {
        console.log(
          `[admin/bulk-enrich] ${e.agentId} about candidate REJECTED by code-artifact detector — not written`,
        );
        e.data = { ...e.data, about: undefined };
        aboutRejected++;
      }
    }

    // Økologi S3b (RFB_ORGANIC_CLAIM_GATE): per entry, for a producer without
    // a valid Debio status — free text with an organic claim (about, a
    // product note → the whole products list) is dropped from THAT entry
    // only (this route's own per-field discipline, as for the code-artifact
    // about above); list fields lose their organic entries. Flag off: no-op.
    const organicGateResults: Array<{ agentId: string; field: string; outcome: string }> = [];
    for (const e of enrichments) {
      if (!e.data || typeof e.data !== "object" || typeof e.agentId !== "string") continue;
      const og = adminOrganicGate(e.agentId, e.data as Record<string, unknown>);
      if (!og || (og.refused.length === 0 && og.stripped.length === 0)) continue;
      const next: Record<string, unknown> = { ...og.data };
      for (const r of og.refused) {
        next[r.key] = undefined;
        organicGateResults.push({ agentId: e.agentId, field: r.field, outcome: REFUSED_ORGANIC_CLAIM_UNVERIFIED });
        logOrganicClaimGate("POST /admin/bulk-enrich", REFUSED_ORGANIC_CLAIM_UNVERIFIED, e.agentId, r.field);
      }
      for (const f of og.stripped) {
        organicGateResults.push({ agentId: e.agentId, field: f, outcome: STRIPPED_ORGANIC_CLAIM_UNVERIFIED });
      }
      logOrganicStripped("POST /admin/bulk-enrich", e.agentId, og.stripped);
      e.data = next;
    }

    // W40 write guards: same phone gate as PUT /agents/:id/knowledge's admin
    // lane (this route is its batch sibling, always dataSource auto). Per
    // entry: a phone needs `phone_source_url` (or a field_provenance.phone
    // record with source_url) and must be seen on that page; otherwise only
    // the phone is dropped from that entry and reported in phoneRejections.
    // NO owner-relay exemption here at all (no owner_relay_evidence, no owner
    // provenance record) — a batch is never a CS relay. Page checks run at
    // most BULK_PHONE_CHECK_CONCURRENCY at a time.
    for (const e of enrichments) {
      if (typeof e.agentId === "string" && withheldTextBlocksWrite(getDb(), e.agentId, "about", e.data?.about)) {
        organicGateResults.push({ agentId: e.agentId, field: "about", outcome: WITHHELD_ORGANIC_TEXT });
        e.data = { ...e.data, about: undefined };
      }
    }
    const phoneRejections: Array<{ agentId: string; outcome: string; source_url: string | null }> = [];
    const phoneEntries = enrichments.filter((e: any) => typeof e.data?.phone === "string");
    let nextPhoneEntry = 0;
    const phoneWorker = async (): Promise<void> => {
      while (nextPhoneEntry < phoneEntries.length) {
        const e: any = phoneEntries[nextPhoneEntry++];
        const fp = e.data.field_provenance && typeof e.data.field_provenance === "object" ? e.data.field_provenance : undefined;
        const verdict = await guardAutoPhoneWrite({
          phone: e.data.phone,
          existingPhone: knowledgeService.getKnowledge(e.agentId)?.phone ?? null,
          explicitSourceUrl: e.data.phone_source_url,
          fieldProvenancePhone: fp?.phone,
          adminRemovedCheck: { db: getDb(), agentId: e.agentId },
        });
        if (!verdict.allowed) {
          console.log(`[admin/bulk-enrich] ${e.agentId} phone REJECTED — ${verdict.outcome}; not written`);
          e.data = { ...e.data, phone: undefined };
          phoneRejections.push({ agentId: e.agentId, outcome: verdict.outcome, source_url: verdict.source_url });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(BULK_PHONE_CHECK_CONCURRENCY, phoneEntries.length) }, () => phoneWorker()),
    );

    // dev-request 2026-12-22-rfb-feil-adresser-fra-navnesok: the address and
    // postal code a person corrected or removed with content-correction are
    // not replaced here either; the rest of the entry is written as before.
    const addressRejections: Array<{ agentId: string; field: "address" | "postal_code"; outcome: string }> = [];
    for (const e of enrichments) {
      if (!e.data || typeof e.data !== "object" || typeof e.agentId !== "string") continue;
      for (const [prop, field] of [["address", "address"], ["postalCode", "postal_code"]] as const) {
        const value = (e.data as Record<string, unknown>)[prop];
        if (value === undefined || value === null || !adminCorrectedFieldBlocks(getDb(), e.agentId, field, value)) continue;
        e.data = { ...e.data, [prop]: undefined };
        addressRejections.push({ agentId: e.agentId, field, outcome: ADMIN_CORRECTED });
        console.log(`[admin/bulk-enrich] ${e.agentId} ${field} REFUSED — ${ADMIN_CORRECTED}; not written`);
      }
    }

    const count = knowledgeService.bulkEnrich(enrichments);

    // Recalculate trust scores for all enriched agents
    let trustUpdated = 0;
    for (const e of enrichments) {
      try {
        trustScoreService.update(e.agentId);
        trustUpdated++;
      } catch {}
    }

    res.json({
      success: true,
      message: `Beriket ${count} av ${agents.length} agenter`,
      data: {
        enriched: count,
        total: agents.length,
        trustScoresUpdated: trustUpdated,
        aboutCodeArtifactRejected: aboutRejected,
        phoneRejected: phoneRejections.length,
        phoneRejections,
        // Present only when an admin-corrected address/postal code was left alone.
        ...(addressRejections.length ? { addressRejections } : {}),
        // Økologi S3b: present only when the organic-claim gate acted.
        ...(organicGateResults.length ? { organicClaimGate: organicGateResults } : {}),
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── POST /admin/google-rating/:id — Google Places rating (off since S4-A2) ──
// Since S4-A2 (rating fetch off, services/places-match.ts) it answers
// status "rating_fetch_disabled" without calling Google, and writes nothing.
// With the lever set back on, it uses the server-side Places key to look up
// a producer's Google rating and review count and persists it to knowledge,
// so enrichment agents (running in sandbox without the key) can trigger the
// lookup via our own API.

router.post("/admin/google-rating/:id", async (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey || !adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const agentId = req.params.id as string;

  // ── Enrichment write-pause gate (scan result, same dev-request) ───────────
  // The SINGULAR sibling of /admin/google-rating-batch, writing the same
  // agent_knowledge rating/address/phone columns one agent at a time. Gating
  // the batch but not this would leave a loop-over-single-calls way around it.
  {
    const pauseBlock = enrichmentWritePauseBlockForAgents(getDb, [agentId]);
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  const placesKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!placesKey) {
    res.status(503).json({ success: false, error: "GOOGLE_PLACES_API_KEY not configured" });
    return;
  }

  // Get agent info for search query
  const info = knowledgeService.getAgentInfo(agentId);
  if (!info) {
    res.status(404).json({ success: false, error: "Agent ikke funnet" });
    return;
  }

  // dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-
  // places-treffvakt (S4-A2, Daniel's decision 2=A): Google's rating is no
  // longer fetched (services/places-match.ts, GOOGLE_RATING_FETCH_ENABLED).
  // A rating is all this route fetches and writes, so it answers without a
  // Places call. A rating already on file stays untouched. No `found`: no
  // lookup was made, so the answer says nothing about Google.
  if (!googleRatingFetchEnabled()) {
    res.json({
      success: true,
      status: "rating_fetch_disabled",
      message: "Google-ratinger hentes ikke lenger (vilkårene for Google Places tillater ikke lagring). Ingenting er skrevet.",
    });
    return;
  }

  const { agent, knowledge: k } = info;
  const city = (agent as any).city || "";
  const searchQuery = rfbPlacesTextQuery(agent.name, city);

  // places.addressComponents (Pro tier; the call is Enterprise already
  // through rating) feeds the places-match guard below. placesFieldMask
  // (S4-A2) keeps the rating fields out whenever rating fetch is off, and
  // withoutPlacesAddressField (A5) the formatted address while address fetch
  // is off: the answer then reports no placeAddress.
  const addressFetch = placesAddressFetchEnabled();
  const fieldMask = withoutPlacesAddressField(
    placesFieldMask(["places.rating", "places.userRatingCount", "places.displayName", "places.formattedAddress", "places.addressComponents"]),
    addressFetch,
  );

  try {
    // Durable Places call log (S4-A2 review): this route made unlogged calls
    // before. Enterprise through the rating fields; the mask marks the row
    // as a rating call (places-usage-tracker.ts).
    logPlacesCall(getDb(), "rfb", "google-rating", "text_search_enterprise", fieldMask);
    // Google Places Text Search (New API)
    const placesResp = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": placesKey,
        "X-Goog-FieldMask": fieldMask,
      },
      body: JSON.stringify({ textQuery: searchQuery, languageCode: "no" }),
    });

    if (!placesResp.ok) {
      const errText = await placesResp.text();
      res.status(502).json({ success: false, error: `Google Places API error: ${placesResp.status}`, detail: errText.slice(0, 200) });
      return;
    }

    const placesData = await placesResp.json() as any;
    const places = placesData.places || [];

    if (places.length === 0) {
      res.json({ success: true, found: false, message: `Ingen Google Places-treff for "${searchQuery}"` });
      return;
    }

    // dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-
    // places-treffvakt (S3): the best-named CONFIDENT candidate (name +
    // postal code / town, services/places-match.ts), never places[0]
    // unchecked. No confident or no unambiguous candidate → nothing is written.
    const entity = rfbPlaceMatchEntity({ name: agent.name, postalCode: k.postalCode, city });
    const pick = pickRfbPlace(entity, places as any[]);
    if (!pick.place) {
      console.warn(formatPlacesMatchGuardLog(agentId, pick, places.length, entity));
      res.json({
        success: true,
        found: false,
        status: "place_mismatch",
        mismatchReason: pick.reason,
        placeName: pick.placeName,
        nameSim: Math.round(pick.nameSim * 100) / 100,
        message: `Ingen sikker Google Places-treff for "${searchQuery}" (navn og sted stemmer ikke)`,
      });
      return;
    }
    const place = pick.place;
    const rating = place.rating;
    const reviewCount = place.userRatingCount || 0;
    const placeName = place.displayName?.text || "";
    const placeAddr = addressFetch ? place.formattedAddress || "" : "";

    if (!rating) {
      res.json({ success: true, found: true, hasRating: false, placeName, message: "Funnet på Google Maps men ingen rating" });
      return;
    }

    // Persist to knowledge
    knowledgeService.upsertKnowledge(agentId, {
      googleRating: rating,
      googleReviewCount: reviewCount,
      dataSource: "auto",
    } as any);

    // Update trust score
    const newTrust = trustScoreService.update(agentId);

    res.json({
      success: true,
      found: true,
      hasRating: true,
      googleRating: rating,
      googleReviewCount: reviewCount,
      placeName,
      placeAddress: placeAddr,
      newTrustScore: newTrust,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── W40 write guards: road-designation address correction ───────────────
// Kvestad Sideri: the stored address `Fv109, 5776 Nå` (Google Places, a road
// number without a house number) could never be replaced by the homepage's /
// Brreg's `Reisetevegen 83, 5776 Nå`, because both enrichment address writes
// below (google-rating-batch, homepage-provenance-batch) are fill-empty-only.
// canCorrectRoadOnlyAddress (services/street-address-parse.ts) is the one
// exception; a corrected address also resets the geocode, below.
// invalidateAgentGeocode (services/agent-geocode-reset.ts) is the same geocode
// reset PUT /admin/knowledge applies on a real address change (dev-request
// 2026-09-11-rettet-adresse-oppdaterer-ikke-kartpunktet).

// ─── POST /admin/agents/:id/geocode-reset — re-geocode one producer ──
// Clears one producer's coordinate and its geocode attempt counter, so the
// geocode worker picks it up again on its next tick. For a correction whose
// address text did not change but whose pin is wrong (Sørmo Gård, 2026-10-05:
// pin left in Alta by the old name suffix, row parked after failed attempts
// on a misspelt poststed). The only other levers were the global unpark
// (every parked row at once) and the address-precision backfill, which never
// looks at a centroid-precision row.
router.post("/admin/agents/:id/geocode-reset", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || "";
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }
  const agentId = req.params.id as string;
  const db = getDb();
  const before = db
    .prepare("SELECT lat, lng, geo_precision, geocode_attempts FROM agents WHERE id = ?")
    .get(agentId) as { lat: number | null; lng: number | null; geo_precision: string | null; geocode_attempts: number | null } | undefined;
  if (!before) { res.status(404).json({ success: false, error: "Agent ikke funnet" }); return; }
  invalidateAgentGeocode(db, agentId);
  res.json({ success: true, data: { agent_id: agentId, before } });
});

// ─── POST /admin/google-rating-batch — Places batch (no rating since S4-A2) ──
// Accepts { agentIds: string[] }, max 50 per request to respect API limits.
// Since S4-A2 (rating fetch off, services/places-match.ts) no rating is
// fetched or written: only the include_address_phone pass (PR-82) runs, on
// the Pro mask. With the lever set back on it fetches Google's rating for
// each agent as before.

router.post("/admin/google-rating-batch", async (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey || !adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const placesKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!placesKey) {
    res.status(503).json({ success: false, error: "GOOGLE_PLACES_API_KEY not configured" });
    return;
  }

  const { agentIds, include_address_phone, max_details_calls } = req.body;
  if (!Array.isArray(agentIds) || agentIds.length === 0) {
    res.status(400).json({ success: false, error: "Forventer { agentIds: string[] }" });
    return;
  }

  // PR-82 (2026-05-19): optional Google-Places address+phone enrichment.
  // When include_address_phone=true, we expand the FieldMask to also
  // fetch formattedAddress + internationalPhoneNumber, and write each
  // missing field with source_type:"google_places" field_provenance.
  // This gives the cross-source-validator a 2nd Tier-A source (alongside
  // homepage) on address/phone, recovering agents stuck at source_count=1
  // in `review_required`. Behaviour without the flag is unchanged.
  const wantAddrPhone = include_address_phone === true;

  // ── Measure 2 of dev-request 2026-07-03-places-api-cost-reduction ──────
  // SKU field-splitting: Places API (New) Text Search bills the ENTIRE call
  // at Enterprise-tier pricing (1,000 free calls/mo) the moment ANY
  // Enterprise-tier field (rating, userRatingCount, websiteUri,
  // internationalPhoneNumber) appears in the FieldMask — regardless of how
  // many Essentials/Pro fields ride along. Recurring runs of this batch were
  // requesting rating+userRatingCount(+internationalPhoneNumber) for every
  // agent on every run, including agents that already have a rating on file,
  // pushing volume straight into the Enterprise SKU (kr 386/mo, see
  // dev-requests/2026-07-03-places-api-cost-reduction.md).
  //
  // Fix: an agent's Enterprise-tier fields get requested at most once per
  // ENTERPRISE_REFRESH_DAYS (see below — measure 4 added a quarterly refresh
  // on top of this). Once an agent already has a fresh rating or a fresh
  // recorded Enterprise-tier fetch attempt (google_enterprise_fetched_at —
  // covers the genuine "searched, no rating found" case too), subsequent
  // runs use an Essentials/Pro-tier-only mask for that agent — or skip the
  // Google call entirely when there's nothing left to fetch (no
  // address/phone backfill requested either).
  //
  // Full/first-time field masks. dev-request 2026-10-16-rfb-strukturerte-
  // data-tredjepartsrating-og-places-treffvakt (S3) added
  // places.addressComponents to all three masks: the places-match guard below
  // reads its postal_code / postal_town. It is a Pro-tier field, so no mask
  // changes SKU tier.
  //
  // Same dev-request, S4-A2 (Daniel's decision 2=A): Google's rating is no
  // longer fetched or written (services/places-match.ts,
  // GOOGLE_RATING_FETCH_ENABLED). While that is off, no agent gets the
  // Enterprise-tier first-time call at all (requestEnterprise below), and
  // placesFieldMask keeps places.rating and places.userRatingCount out of
  // these masks as a second guard. On main that call's PR-82 address/phone
  // pass ran only for a place WITH a rating (no rating → no_rating, nothing
  // written), so keeping the call without the rating would write Places
  // address and phone for agents main never wrote them for, and A2 leaves
  // that logic alone (S4-A non-goal; Places address/phone is Daniel's own
  // open question, Confirm point 6(b)). Every call is the repeat-run Pro mask
  // instead, as main already sends from an agent's second run on: address via
  // formattedAddress, phone only through the PR-29 Details fallback the
  // caller caps (max_details_calls). The cost: a place with a rating no
  // longer gets its phone from the first Text Search. Without
  // include_address_phone nothing is left to fetch, so no agent is sent to
  // Google. Rows report no rating at all, fetched or on file, and the stored
  // values stay untouched.
  const fetchRating = googleRatingFetchEnabled();
  // Same dev-request, A5 (Daniel's answer to question 25): Google's formatted
  // address is no longer fetched or written (services/places-match.ts,
  // PLACES_ADDRESS_FETCH_ENABLED). While that is off, withoutPlacesAddressField
  // keeps places.formattedAddress out of both masks below, the PR-29 Place
  // Details fallback is off whatever max_details_calls says, and an agent
  // with nothing else to fetch (no rating call) is not sent to Google at all:
  // with rating, phone and address off the PR-82 pass only runs its
  // Brreg-first address, without a Places call (placesCall below), and the
  // row reports skipped_places_contact_disabled. places.addressComponents
  // stays for the match guard (S3; Daniel, question 28), read in memory only.
  const addressFetch = placesAddressFetchEnabled();
  const enterpriseFieldMask = withoutPlacesAddressField(
    placesFieldMask(
      wantAddrPhone
        ? ["places.id", "places.rating", "places.userRatingCount", "places.displayName", "places.formattedAddress", "places.internationalPhoneNumber", "places.addressComponents"]
        : ["places.rating", "places.userRatingCount", "places.displayName", "places.addressComponents"],
      fetchRating,
    ),
    addressFetch,
  );
  // Repeat-run field mask — Essentials/Pro tier only (no rating,
  // userRatingCount, or internationalPhoneNumber). formattedAddress is
  // Pro-tier and still useful for the PR-82 address backfill below; phone
  // backfill for these agents runs through the PR-29 Place Details (New)
  // fallback instead, which is a separate (non-Enterprise) SKU.
  const proFieldMask = withoutPlacesAddressField(
    "places.id,places.displayName,places.formattedAddress,places.addressComponents",
    addressFetch,
  );

  const batch = agentIds.slice(0, 50); // Max 50 per request

  // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
  // pause-mekanisk-gjerde; PR review finding 1) ─────────────────────────────
  // `lokal-agent-enrichment` calls this in PHASE 2F with
  // include_address_phone:true, which writes address/phone (+ their
  // field_provenance) onto agent_knowledge. The gate covers the WHOLE handler,
  // not just that branch, because with rating fetch on (the S4-A2 lever set
  // back) the flag-less path writes google_rating/google_review_count through
  // upsertKnowledge and stamps google_enterprise_fetched_at — all
  // agent_knowledge mutations, all covered by the same pause (with the lever
  // off, the default, that path makes no call and writes nothing). Gated
  // per-REQUEST on the whole batch (any paused vertical among the ids blocks
  // everything), identical policy and identical 423 body to every other gated
  // surface — and placed before the first Google Places call, so a paused run
  // also spends no API quota.
  {
    const pauseBlock = enrichmentWritePauseBlockForAgents(
      getDb,
      (batch as unknown[]).map((id) => (typeof id === "string" ? id : "")),
    );
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }
  }

  const results: any[] = [];
  let enriched = 0;
  let enterpriseCalls = 0; // Text Search calls made with the Enterprise-tier mask
  let proCalls = 0;        // Text Search calls made with the Essentials/Pro-only mask
  let ratingCalls = 0;     // Text Search calls whose mask asked for the rating (0 while rating fetch is off, S4-A2)

  // Look up existing Enterprise-tier state for the whole batch in one query
  // (rather than per-agent) so we know, before making any call, which agents
  // already have a FRESH (within the last ENTERPRISE_REFRESH_DAYS) recorded
  // Enterprise-tier fetch. dev-request 2026-07-03-places-api-cost-reduction
  // measure 4 ("tiltak 6" — cache + slow refresh): a one-time-forever skip
  // would let a rating go stale indefinitely, so re-fetching is allowed once
  // the marker ages past the quarterly window — same 90-day cadence as
  // dental Phase 2G's no-retry marker (PLACES_NO_RETRY_DAYS in dental.ts),
  // for consistency across both batch endpoints.
  // Best-effort: if this lookup fails for any reason, we fail OPEN to the
  // pre-existing behavior (treat as no prior enterprise data) rather than
  // silently starving a new agent of its enterprise fetch.
  const enterpriseState = new Map<string, { hasEnterpriseData: boolean; existingRating: number | null; existingReviewCount: number | null }>();
  try {
    const db0 = getDb();
    const placeholders = batch.map(() => "?").join(",");
    const rows = db0
      .prepare(`
        SELECT agent_id, google_rating, google_review_count,
               (google_enterprise_fetched_at IS NOT NULL
                AND google_enterprise_fetched_at >= datetime('now', '-${ENTERPRISE_REFRESH_DAYS} days')) AS enterprise_fresh
          FROM agent_knowledge WHERE agent_id IN (${placeholders})
      `)
      .all(...batch) as Array<{ agent_id: string; google_rating: number | null; google_review_count: number | null; enterprise_fresh: number }>;
    for (const r of rows) {
      enterpriseState.set(r.agent_id, {
        // A record with a rating but no fetch-timestamp predates the
        // 2f2e19f migration — treat as stale (not fresh) so it gets exactly
        // one quarterly refresh rather than being skipped forever on
        // unknown-age data.
        hasEnterpriseData: r.enterprise_fresh === 1,
        existingRating: r.google_rating ?? null,
        existingReviewCount: r.google_review_count ?? null,
      });
    }
  } catch {
    // Lookup failed — enterpriseState stays empty, every agent below falls
    // back to "no prior enterprise data" (the safe, pre-existing behavior).
  }

  // PR-29 v3: compute effective Details-call cap for this run.
  // Caller may pass max_details_calls to tighten the cap (e.g. for testing or
  // cost control). We clamp to [0, MAX_DETAILS_CALLS_PER_RUN] so the approved
  // worst-case is never exceeded regardless of what the caller sends.
  const effectiveCap: number =
    typeof max_details_calls === "number" && Number.isFinite(max_details_calls)
      ? Math.max(0, Math.min(MAX_DETAILS_CALLS_PER_RUN, Math.trunc(max_details_calls)))
      : MAX_DETAILS_CALLS_PER_RUN;
  let detailsCalls = 0;

  // Records "we spent this agent's Enterprise-tier Places Text Search call
  // for this ENTERPRISE_REFRESH_DAYS window" — an UPSERT because a
  // brand-new agent may not have an agent_knowledge row yet
  // (upsertKnowledge() only creates one when a rating is actually found).
  // Best-effort/non-blocking: a failure here must never fail the request —
  // worst case the agent's Enterprise fields get requested again on a
  // future run, which is the safe direction (pre-existing behavior).
  const markEnterpriseFetched = (agentId: string): void => {
    try {
      getDb()
        .prepare(`
          INSERT INTO agent_knowledge (agent_id, google_enterprise_fetched_at)
          VALUES (?, ?)
          ON CONFLICT(agent_id) DO UPDATE SET google_enterprise_fetched_at = excluded.google_enterprise_fetched_at
        `)
        .run(agentId, new Date().toISOString());
    } catch {
      // Best-effort marker write — must never fail the request.
    }
  };

  for (const agentId of batch) {
    const info = knowledgeService.getAgentInfo(agentId);
    if (!info) { results.push({ agentId, status: "not_found" }); continue; }

    const state = enterpriseState.get(agentId);
    const hasEnterpriseData = state?.hasEnterpriseData === true;
    // S4-A2: never with rating fetch off — every call then uses the Pro mask
    // (see the masks above), and no Enterprise attempt is recorded.
    const requestEnterprise = !hasEnterpriseData && fetchRating;
    // The rating a result row reports: the one this call fetched, else the
    // one on file. None while rating fetch is off (S4-A2).
    const ratingOnRow = (fetched?: { rating?: number; userRatingCount?: number } | null): Record<string, unknown> => {
      if (!fetchRating) return {};
      if (fetched) return { googleRating: fetched.rating, googleReviewCount: fetched.userRatingCount || 0 };
      return { googleRating: state?.existingRating ?? undefined, googleReviewCount: state?.existingReviewCount ?? undefined };
    };

    // Nothing left to do for this agent this run: its Enterprise-tier fetch
    // is still fresh (within ENTERPRISE_REFRESH_DAYS), or no rating is
    // fetched at all (S4-A2), and the caller isn't asking for address/phone
    // backfill either — skip the Google call entirely.
    if (!requestEnterprise && !wantAddrPhone) {
      results.push({
        agentId,
        name: info.agent.name,
        status: fetchRating ? "skipped_has_rating" : "skipped_rating_fetch_disabled",
        ...ratingOnRow(),
      });
      continue;
    }

    // A5: a Places call only for the rating (lever on) or, with address
    // fetch on, the PR-82 address. Otherwise the PR-82 pass below runs on an
    // empty place: Brreg's address only, no Google call.
    const placesCall = requestEnterprise || addressFetch;
    const fieldMask = requestEnterprise ? enterpriseFieldMask : proFieldMask;

    const city = (info.agent as any).city || "";
    const searchQuery = rfbPlacesTextQuery(info.agent.name, city);

    try {
      // A5: without a Places call `place` stays empty, so the PR-82 pass
      // below sees no Google address, phone or place id.
      let place: any = {};
      if (placesCall) {
        if (requestEnterprise) enterpriseCalls++; else proCalls++;
        if (requestEnterprise) ratingCalls++; // the Enterprise mask carries the rating fields
        // Durable cross-run log (places_api_call_log) for the monthly-projection
        // guardrail — complements the per-run enterpriseCalls/proCalls counters
        // above, which only live for the duration of this response. The mask
        // marks a rating call in the log (S4-A2, places-usage-tracker.ts).
        logPlacesCall(
          getDb(),
          "rfb",
          "google-rating-batch",
          requestEnterprise ? "text_search_enterprise" : "text_search_pro",
          fieldMask
        );
        const resp = await fetch("https://places.googleapis.com/v1/places:searchText", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": placesKey,
            "X-Goog-FieldMask": fieldMask,
          },
          body: JSON.stringify({ textQuery: searchQuery, languageCode: "no" }),
        });

        if (!resp.ok) { results.push({ agentId, status: "api_error", code: resp.status }); continue; }

        const data = await resp.json() as any;
        const candidates: any[] = Array.isArray(data.places) ? data.places : [];

        // ── places-match guard (dev-request 2026-10-16-rfb-strukturerte-data-
        // tredjepartsrating-og-places-treffvakt, S3) ─────────────────────────
        // Google's answer is a candidate list for a free-text query. Of the
        // candidates whose name AND postal code / town match this agent
        // (services/places-match.ts, the guard dental uses), take the
        // best-named one — never places[0] unchecked, which is how Bergen
        // Mathall got Mathallen Oslo's rating (2026-07-16). Candidates but none
        // confident (or two differently named ones nearly tie) → place_mismatch:
        // no rating upsert, no address/phone write, no google_places
        // provenance, no Brreg lookup or Details call. The Enterprise attempt
        // is still recorded (the call was spent), exactly like a no_rating answer.
        const entity = rfbPlaceMatchEntity({ name: info.agent.name, postalCode: info.knowledge.postalCode, city });
        const pick = pickRfbPlace(entity, candidates);
        if (candidates.length > 0 && !pick.place) {
          console.warn(formatPlacesMatchGuardLog(agentId, pick, candidates.length, entity));
          results.push({
            agentId,
            name: info.agent.name,
            status: "place_mismatch",
            mismatchReason: pick.reason,
            placeName: pick.placeName,
            nameSim: Math.round(pick.nameSim * 100) / 100,
            ...ratingOnRow(),
          });
          if (requestEnterprise) markEnterpriseFetched(agentId);
          continue;
        }
        // null only when Google returned no candidates at all (handled below
        // exactly as before: no_rating / skipped_has_rating; no_place with
        // rating fetch off, S4-A2).
        place = pick.place;

        if (requestEnterprise) {
          if (!place?.rating) {
            // Include any prior rating this agent already held — a refresh
            // attempt that finds no rating this time must not read as "this
            // agent has no rating" when the DB still holds the old value
            // (upsertKnowledge below is never reached on this path, so the
            // existing columns are untouched).
            results.push({
              agentId,
              name: info.agent.name,
              status: "no_rating",
              ...ratingOnRow(),
            });
            // A completed (resp.ok) request with a genuine no-match/no-rating
            // result — record the Enterprise-tier attempt so this agent isn't
            // re-sent with the Enterprise mask again until the next
            // ENTERPRISE_REFRESH_DAYS window. Never marked on transport
            // errors (handled by the `!resp.ok` branch above, which continues
            // before reaching here) — only on an actual completed answer from
            // Google.
            markEnterpriseFetched(agentId);
            continue;
          }

          knowledgeService.upsertKnowledge(agentId, {
            googleRating: place.rating,
            googleReviewCount: place.userRatingCount || 0,
            dataSource: "auto",
          } as any);
          trustScoreService.update(agentId);
          enriched++;

          // Record the Enterprise-tier fetch for this refresh window (best-effort, non-blocking).
          markEnterpriseFetched(agentId);
        } else {
          // Pro mask: no rating fields were requested, so `place.rating`/
          // `place.userRatingCount` are never read here. Only address (Pro-tier,
          // via formattedAddress) may have come back for the PR-82 backfill
          // below. A repeat run (the agent already has Enterprise-tier data),
          // or, with rating fetch off (S4-A2), any run.
          if (!place) {
            results.push({
              agentId,
              name: info.agent.name,
              status: fetchRating ? "skipped_has_rating" : "no_place",
              ...ratingOnRow(),
            });
            continue;
          }
        }
      }

      // ── measure 3 of dev-request 2026-07-03-places-api-cost-reduction ──
      // BRREG-first: consult the free Brreg registry for this agent's
      // address BEFORE relying on Google's (paid) answer — extends the
      // existing Brreg-wins fill-only policy (PR-82 block below) into an
      // actual "ask Brreg first" ordering, and lets a confident Brreg hit
      // skip the PR-29 Place Details fallback call for address below. Phone
      // is NOT looked up here: Brreg's Enhetsregisteret API has no
      // phone-number field, so phone stays Google-only exactly as before.
      //
      // Only attempted when the address column is still empty — mirrors
      // dental.ts's isEmptyCol(row.adresse) guard so a batch run never pays
      // for a live Brreg round-trip on agents that already have an address
      // (fill-only means the write below would discard it anyway).
      let brregAddr: string | null = null;
      if (wantAddrPhone) {
        const existingAddrRow = getDb()
          .prepare("SELECT address FROM agent_knowledge WHERE agent_id = ?")
          .get(agentId) as { address?: string | null } | undefined;
        const addrIsEmpty = !(existingAddrRow?.address ?? "").toString().trim();
        // W40 write guards (Kvestad Sideri): also ask Brreg when the stored
        // address is only a road designation ("Fv109, 5776 Nå") — a Brreg
        // street address with a house number may correct it below.
        const addrIsRoadOnly = !addrIsEmpty && isRoadDesignationOnlyAddress(existingAddrRow?.address, info.agent.name);
        if (addrIsEmpty || addrIsRoadOnly) {
          try {
            const brregHit = await findOrgnumberByName(info.agent.name, info.knowledge.postalCode);
            if (brregHit?.address) {
              // dev-request 2026-10-06-rfb-brreg-navnetreff-feil-adresse (Mål 3):
              // a pure name hit on a company elsewhere in the country must not
              // supply the address (Snill Bie → SNILLE AATEIGEN, Fåberg).
              const ownerRow = getDb()
                .prepare("SELECT org_nr, city FROM agents WHERE id = ?")
                .get(agentId) as { org_nr?: string | null; city?: string | null } | undefined;
              const verdict = checkBrregNameHitAddress({
                producerOrgNr: ownerRow?.org_nr,
                producerPostal: info.knowledge.postalCode,
                producerCity: ownerRow?.city ?? info.agent.city,
                hitOrgNr: brregHit.orgnumber,
                hitPostal: brregHit.brreg_postal,
                hitPoststed: brregHit.brreg_poststed,
                hitNameConfidence: brregHit.confidence,
                hitExactTies: brregHit.exact_ties,
              });
              if (verdict.accept) brregAddr = brregHit.address;
              else console.warn(`[brreg-address-guard] rejected name hit for agent ${agentId}: ${verdict.reason} (hit ${brregHit.orgnumber} "${brregHit.name}", ${brregHit.brreg_postal ?? "-"} ${brregHit.brreg_poststed ?? "-"})`);
            }
          } catch {
            // Brreg lookup failure is non-fatal — fall through to Google's answer.
          }
        }
      }

      // ── PR-29 v3: Place Details (New) fallback for missing address/phone ──
      // Proto3 omits empty scalars, so Text Search may return no formattedAddress
      // / internationalPhoneNumber even when the place has them. We do ONE
      // Details call per agent (bounded by effectiveCap) to back-fill the gaps.
      // A5: off in code while address fetch is off, whatever max_details_calls
      // says (the Details mask would ask for the address or the phone only).
      if (wantAddrPhone && addressFetch && place.id) {
        // measure 3: no need to spend a Details call chasing an address BRREG
        // already gave us above.
        const needAddr = !brregAddr && (typeof place.formattedAddress !== "string" || place.formattedAddress.trim() === "");
        const needPhone = typeof place.internationalPhoneNumber !== "string" || place.internationalPhoneNumber.trim() === "";
        if ((needAddr || needPhone) && detailsCalls < effectiveCap) {
          detailsCalls++;
          const { url: detailsUrl, fieldMask: detailsMask } = buildPlaceDetailsRequest(
            place.id,
            { addr: needAddr, phone: needPhone },
          );
          logPlacesCall(getDb(), "rfb", "google-rating-batch-details", "place_details", detailsMask);
          try {
            const detResp = await fetch(detailsUrl, {
              headers: {
                "X-Goog-FieldMask": detailsMask,
                "X-Goog-Api-Key": placesKey,
              },
            });
            if (detResp.ok) {
              const det = await detResp.json() as any;
              // Only back-fill — never overwrite what Text Search already returned.
              if (needAddr && typeof det.formattedAddress === "string" && det.formattedAddress.trim() !== "") {
                place.formattedAddress = det.formattedAddress;
              }
              if (needPhone && typeof det.internationalPhoneNumber === "string" && det.internationalPhoneNumber.trim() !== "") {
                place.internationalPhoneNumber = det.internationalPhoneNumber;
              }
            }
          } catch {
            // Details failure is non-fatal: PR-82 block below will just write
            // whatever Text Search returned (possibly empty).
          }
        }
      }

      // ── PR-82: optional address/phone write + provenance merge ──
      let addressWritten = false;
      let phoneWritten = false;
      let addressCorrected = false;
      let addressSkippedReason: string | undefined;
      if (wantAddrPhone) {
        try {
          // measure 3: prefer the BRREG address looked up above — Google's
          // formattedAddress is only used as the fallback when BRREG had
          // nothing usable for this agent. A5: never while address fetch is
          // off, also if Google sends one it was not asked for.
          const gAddrRaw = brregAddr || (addressFetch && typeof place.formattedAddress === "string" ? place.formattedAddress.trim() : "");
          const gAddrSource: "brreg" | "google_places" = brregAddr ? "brreg" : "google_places";
          const gPhoneRaw = typeof place.internationalPhoneNumber === "string" ? place.internationalPhoneNumber : "";
          // Normalise phone: strip whitespace (and any leading "tel:"), keep the leading "+".
          const gPhone = gPhoneRaw.replace(/^tel:/i, "").replace(/\s+/g, "").trim();

          if (gAddrRaw || gPhone) {
            const db = getDb();
            // Re-read the row AFTER upsertKnowledge so we see any rating-row
            // inserts and the current address/phone column state.
            const row = db
              .prepare("SELECT address, phone, field_provenance, curated_fields FROM agent_knowledge WHERE agent_id = ?")
              .get(agentId) as { address?: string | null; phone?: string | null; field_provenance?: string | null; curated_fields?: string | null } | undefined;

            const currAddr = (row?.address ?? "").toString().trim();
            const currPhone = (row?.phone ?? "").toString().trim();

            // Decide which columns we're allowed to overwrite (empty only —
            // plus the W40 road-designation correction below).
            let writeAddr = !currAddr && !!gAddrRaw;
            // dev-request 2026-12-22-rfb-feil-adresser-fra-navnesok: an address
            // removed with content-correction is never filled again here.
            if (writeAddr && adminCorrectedAddressBlocks(db, agentId, gAddrRaw)) {
              writeAddr = false;
              addressSkippedReason = ADMIN_CORRECTED;
            }
            // dev-request 2026-11-30 (point 6): never re-fill the number an
            // admin removed with content-correction (provenance still merged).
            const writePhone = !currPhone && !!gPhone && !adminRemovedPhoneBlocks(db, agentId, gPhone);

            // Build the incoming provenance payload — include EVERY field we
            // got a value for, regardless of whether the column itself got
            // written. The cross-source-validator counts provenance entries,
            // so an agent that already has a homepage-sourced address still
            // needs the google_places entry merged in to reach source_count=2.
            const incomingProv: Record<string, { sources: Array<{ source_type: string; value: string; fetched_at: string }> }> = {};
            const nowIso = new Date().toISOString();
            if (gAddrRaw) {
              incomingProv.address = {
                sources: [{ source_type: gAddrSource, value: gAddrRaw, fetched_at: nowIso }],
              };
            }
            if (gPhone) {
              incomingProv.phone = {
                sources: [{ source_type: "google_places", value: gPhone, fetched_at: nowIso }],
              };
            }

            // Parse existing provenance (best-effort; malformed = start from {}).
            let existingProv: Record<string, unknown> = {};
            if (row?.field_provenance) {
              try {
                const parsed = JSON.parse(row.field_provenance);
                if (parsed && typeof parsed === "object") existingProv = parsed as Record<string, unknown>;
              } catch { /* tolerate junk */ }
            }

            // ── W40 write guards (Kvestad Sideri) ──────────────────────────
            // (1) A Google address without street + house number ("Fv109,
            //     5776 Nå") is not written into an empty column when a
            //     homepage/Brreg street address WITH a house number is already
            //     on record for this agent — the precise source wins; the
            //     google_places provenance entry is still merged as before.
            // (2) A stored road-designation-only address is CORRECTED by a
            //     Brreg street address with a house number from this run
            //     (streetAddressBeatsRoadDesignation) — never over a curated
            //     lock or an owner-attested address.
            const ownName = info.agent.name;
            if (writeAddr && gAddrSource === "google_places" && !hasStreetAndHouseNumber(gAddrRaw, ownName)) {
              const recs = Array.isArray(existingProv.address) ? (existingProv.address as unknown[]) : [];
              const betterKnown = recs.some((r) => {
                const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
                return (
                  isStreetAddressPreferredSource(typeof o.source_type === "string" ? o.source_type : null) &&
                  typeof o.value === "string" &&
                  hasStreetAndHouseNumber(o.value, ownName)
                );
              });
              if (betterKnown) {
                writeAddr = false;
                addressSkippedReason = "google_address_without_street_number_better_source_on_record";
              }
            }
            if (!writeAddr && currAddr && gAddrRaw) {
              let curatedAddr = false;
              try {
                const c = row?.curated_fields ? JSON.parse(row.curated_fields) : {};
                curatedAddr = !!(c && typeof c === "object" && (c as Record<string, unknown>).address);
              } catch { /* malformed = not curated */ }
              if (
                canCorrectRoadOnlyAddress({
                  currAddr,
                  incoming: gAddrRaw,
                  incomingSourceType: gAddrSource,
                  ownName,
                  existingAddressProvenance: existingProv.address,
                  isCurated: curatedAddr,
                })
              ) {
                // dev-request 2026-11-08-rfb-adresse-skriveveier-respekterer-
                // admin-retting: never over an address a person corrected
                // with content-correction (the empty-column fill above has
                // the same check, for an address that was removed there).
                if (adminCorrectedAddressBlocks(db, agentId, gAddrRaw)) {
                  addressSkippedReason = ADMIN_CORRECTED;
                } else {
                  writeAddr = true;
                  addressCorrected = true;
                }
              }
            }

            let mergedProv = mergeFieldProvenance(existingProv, incomingProv);

            // ── Bug fix (dev-request 2026-09-05-google-rating-batch-
            // provenance-write-mismatch): a GENUINE column fill (writeAddr /
            // writePhone true — the column really was empty and really did
            // just get written) must always land at least one fresh
            // field_provenance entry for that field. Without this, an
            // external write-site that blanks the column but leaves
            // field_provenance untouched (e.g. admin-contact-write-guard-
            // retro-sweep.ts's applyPhoneBlank, which sets phone = NULL and
            // never touches field_provenance) leaves a STALE {source_type,
            // value} record on file. Since BRREG/Google answers are stable
            // for a given business, a later re-fill of the now-empty column
            // often reproduces that exact same value — and
            // mergeFieldProvenance's exact-match dedupKey (source_type +
            // trimmed value, no timestamp; admin-knowledge.ts), which is
            // CORRECT and must stay unchanged for its other callers and for
            // this route's own already-populated-column no-op case (see the
            // provenanceChanged comment below / AC-b regression test),
            // treats that reproduced value as "already known" and silently
            // adds nothing — so addressWritten/phoneWritten correctly report
            // true (the column write is real) while pool-blocker-explain's
            // source count for that field never moves, defeating PR-82's
            // entire purpose. A column that was EMPTY going into this call
            // cannot have been "already corroborated" by anything currently
            // live — whatever produced a matching stale record predates
            // this fill — so this call's own source must be forced in,
            // regardless of an identical-looking prior entry. Only fires
            // on a genuine fill (writeAddr/writePhone true); the no-op /
            // already-populated-column path below is completely unaffected.
            if (writeAddr && gAddrRaw) {
              const addrArr = mergedProv.address ?? [];
              const gotFreshEntry = addrArr.some((r) => r.fetched_at === nowIso && r.source_type === gAddrSource);
              if (!gotFreshEntry) {
                mergedProv = {
                  ...mergedProv,
                  address: [...addrArr, { source_type: gAddrSource, value: gAddrRaw, fetched_at: nowIso }],
                };
              }
            }
            if (writePhone && gPhone) {
              const phoneArr = mergedProv.phone ?? [];
              const gotFreshEntry = phoneArr.some((r) => r.fetched_at === nowIso && r.source_type === "google_places");
              if (!gotFreshEntry) {
                mergedProv = {
                  ...mergedProv,
                  phone: [...phoneArr, { source_type: "google_places", value: gPhone, fetched_at: nowIso }],
                };
              }
            }

            const provJson = JSON.stringify(mergedProv);

            // Review finding (2nd round, orch-pr-20260901-1): don't stamp
            // field_provenance/updated_at on a call that writes nothing new.
            // writeAddr/writePhone are fill-empty-only (see above), so on any
            // repeat call for an agent that already has address+phone both
            // are false — but mergeFieldProvenance's dedupKey (source_type +
            // value, no timestamp) means a repeated Google/BRREG answer with
            // the SAME value also produces no new provenance entry. Compare
            // against the canonical re-merge of the existing provenance alone
            // (mergeFieldProvenance(existingProv, {})) rather than the raw
            // stored string, so a legacy/unnormalised on-disk shape doesn't
            // read as "changed" by shape alone. Mirrors the "only stamp
            // updated_at on a genuine write" discipline of applyEnrichWrite
            // (src/services/search-enrich-sweep.ts) / applyRfbCxWrite
            // (admin-rfb-contact-extraction.ts) — a real column write (writeAddr
            // / writePhone) is always a genuine change and is never gated by
            // this comparison.
            const provenanceChanged =
              JSON.stringify(mergeFieldProvenance(existingProv, {})) !== provJson;

            // Single transactional write: column updates + provenance. Only
            // touches field_provenance/updated_at when a real column write
            // happened OR the merged provenance actually differs from what's
            // already stored — a pure re-confirmation of already-known,
            // already-recorded data is a true no-op and must not bump
            // updated_at (downstream freshness filters, e.g. the
            // pending-verify-unpark lever, key off updated_at meaning "this
            // row's content genuinely changed").
            const tx = db.transaction(() => {
              const sets: string[] = [];
              const params: any[] = [];
              if (writeAddr) { sets.push("address = ?"); params.push(gAddrRaw); }
              if (writePhone) { sets.push("phone = ?"); params.push(gPhone); }
              if (writeAddr || writePhone || provenanceChanged) {
                sets.push("field_provenance = ?"); params.push(provJson);
                sets.push("updated_at = ?"); params.push(nowIso);
                // dev-request 2026-09-01-rfb-pending-verify-unpark-lever (Daniel
                // Alternativ B, write-site (f)): same gate as updated_at above —
                // never stamped on a pure no-op re-confirmation.
                sets.push("data_enriched_at = ?"); params.push(nowIso);
              }
              if (sets.length > 0) {
                // S4-A2: with rating fetch off a first-time agent reaches this
                // pass without an agent_knowledge row (no rating upsert, no
                // Enterprise marker created one), and an UPDATE alone would
                // write nothing while the row reports addressWritten. A
                // minimal row, as markEnterpriseFetched inserts one.
                if (!row) db.prepare("INSERT INTO agent_knowledge (agent_id) VALUES (?) ON CONFLICT(agent_id) DO NOTHING").run(agentId);
                params.push(agentId);
                db.prepare(`UPDATE agent_knowledge SET ${sets.join(", ")} WHERE agent_id = ?`).run(...params);
              }
              // A corrected (not merely filled) address moves the map pin.
              if (addressCorrected) invalidateAgentGeocode(db, agentId);
            });
            tx();
            addressWritten = writeAddr;
            phoneWritten = writePhone;
          }
        } catch (provErr: any) {
          // Provenance write failure must not abort the batch — record it on
          // the per-agent result and continue.
          results.push({
            agentId,
            name: info.agent.name,
            status: "enriched_provenance_error",
            ...ratingOnRow(requestEnterprise ? place : null),
            addressWritten: false,
            phoneWritten: false,
            provenanceError: provErr?.message ?? String(provErr),
          });
          // Skip the success-push below.
          if (placesCall) await new Promise(r => setTimeout(r, 200));
          continue;
        }
      }

      results.push({
        agentId,
        name: info.agent.name,
        status: !placesCall ? "skipped_places_contact_disabled" : requestEnterprise ? "enriched" : "enriched_addr_phone_only",
        ...ratingOnRow(requestEnterprise ? place : null),
        ...(wantAddrPhone ? { addressWritten, phoneWritten } : {}),
        // W40 write guards: present only when they fired.
        ...(addressCorrected ? { addressCorrected: true } : {}),
        ...(addressSkippedReason ? { addressSkippedReason } : {}),
      });

      // Small delay to be nice to Google (none when it was not called, A5)
      if (placesCall) await new Promise(r => setTimeout(r, 200));
    } catch (err: any) {
      results.push({ agentId, status: "error", message: err.message });
    }
  }

  res.json({
    success: true,
    message: fetchRating
      ? `Google-rating hentet for ${enriched} av ${batch.length} agenter`
      : `Google-ratinger hentes ikke lenger; ${batch.length} agenter behandlet${wantAddrPhone ? " for adresse og telefon" : " uten Places-kall"}`,
    data: {
      enriched,
      total: batch.length,
      results,
      // Measure 2 of dev-request 2026-07-03-places-api-cost-reduction: per-run
      // Places API call counter, split by SKU tier, so the RFB enrichment
      // SKILL / daily brief can track projected monthly Enterprise-SKU usage
      // against the 1,000 free-calls/mo cap without parsing results.
      places_api_calls: enterpriseCalls + proCalls,
      enterprise_calls: enterpriseCalls,
      pro_calls: proCalls,
      details_calls: detailsCalls,
      // S4-A2: Text Search calls that asked Google for the rating. 0 while
      // rating fetch is off, and enterprise_calls with it (Pro mask only);
      // with the lever on, every Enterprise-tier call asks for the rating.
      rating_calls: ratingCalls,
    },
  });
});

// ─── GET /admin/places-usage — Places API monthly call-usage summary ──
// dev-request 2026-07-03-places-api-cost-reduction, measure 2: reads the
// places_api_call_log tables (rfb + dental — physically separate DB files,
// aggregated here at read-time) and returns this-calendar-month call counts
// per SKU, so the daily orchestrator brief can flag when the Enterprise-SKU
// free-tier cap (1,000 calls/month) is at risk. Observability only — never
// touches enrichment state. rating_field_calls_this_month (dev-request
// 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-treffvakt,
// S4-A2) counts the calls whose FieldMask asked Google for its rating: 0
// while rating fetch is off (S4-A's acceptance); rows logged before S4-A2
// carry no mark and are not counted. address_field_calls_this_month (same
// dev-request, A5) counts the calls whose FieldMask asked for Google's
// formatted address the same way: 0 while PLACES_ADDRESS_FETCH_ENABLED is off.
router.get("/admin/places-usage", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey || !adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const byVerticalSku: Array<{ vertical: string; sku: string; calls_this_month: number }> = [];
  byVerticalSku.push(...getPlacesUsageThisMonth(getDb(), "rfb"));
  let ratingFieldCallsThisMonth = getPlacesRatingFieldCallsThisMonth(getDb());
  let addressFieldCallsThisMonth = getPlacesAddressFieldCallsThisMonth(getDb());
  // Only reach into the dental vertical DB when it's explicitly enabled —
  // db-factory.ts's getDb("dental") lazily CREATES /app/data/dental.db (and
  // runs the full dental schema-init) on first call, so an unconditional
  // call here would have this read-only usage endpoint silently boot the
  // dental vertical in an environment where it was deliberately left off
  // (same ENABLE_DENTAL gate as src/index.ts's dental boot path).
  if (process.env.ENABLE_DENTAL === "1") {
    try {
      byVerticalSku.push(...getPlacesUsageThisMonth(getVerticalDb("dental"), "dental"));
      ratingFieldCallsThisMonth += getPlacesRatingFieldCallsThisMonth(getVerticalDb("dental"));
      addressFieldCallsThisMonth += getPlacesAddressFieldCallsThisMonth(getVerticalDb("dental"));
    } catch {
      // dental vertical enabled but unavailable for some other reason — rfb-only summary
    }
  }

  const enterpriseCallsThisMonth = byVerticalSku
    .filter((r) => r.sku === "text_search_enterprise")
    .reduce((sum, r) => sum + r.calls_this_month, 0);
  const ENTERPRISE_FREE_CAP = 1000;
  const SOFT_GUARDRAIL_THRESHOLD = 900;

  res.json({
    success: true,
    data: {
      by_vertical_sku: byVerticalSku,
      enterprise_calls_this_month: enterpriseCallsThisMonth,
      enterprise_free_cap: ENTERPRISE_FREE_CAP,
      soft_guardrail_threshold: SOFT_GUARDRAIL_THRESHOLD,
      over_soft_guardrail: enterpriseCallsThisMonth > SOFT_GUARDRAIL_THRESHOLD,
      rating_field_calls_this_month: ratingFieldCallsThisMonth,
      address_field_calls_this_month: addressFieldCallsThisMonth,
    },
  });
});

// ─── DELETE /agents/:id — Remove agent (admin) ─────────────
// Admin endpoint for removing duplicate or invalid agents.
// Requires ADMIN_KEY header for authorization.
// Returns the deleted agent's name for confirmation.

router.delete("/agents/:id", (req: Request, res: Response) => {
  try {
    const adminKey = req.headers["x-admin-key"] as string;
    const expectedKey = getAdminKey();
    const agentId = req.params.id as string;
    if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }

    if (!adminKey || adminKey !== expectedKey) {
      res.status(403).json({ error: "Krever X-Admin-Key header" });
      return;
    }

    // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
    // pause-mekanisk-gjerde; PR review round 2, highest-severity remaining gap)
    // ─────────────────────────────────────────────────────────────────────────
    // `lokal-agent-enrichment`'s SKILL calls THIS endpoint directly in its dedup
    // phase (`curl -X DELETE "$BASE/api/marketplace/agents/{DUPLICATE_ID}"`). A
    // pause is set precisely when that routine is misbehaving — e.g.
    // misidentifying agents — and a delete here cascades into agent_knowledge,
    // agent_claims, listings and conversations: a strictly WORSE damage class
    // than the incident this dev-request was filed over, since a wrong website
    // or phone is overwritable and a cascaded delete is not. Same helper, same
    // 423 body, same `agents.vertical_id` resolution as every other gated
    // surface, placed before the row is even read so a rejection touches
    // nothing. `getDb` as a thunk (finding 3) ⇒ fails CLOSED.
    {
      const pauseBlock = enrichmentWritePauseBlockForAgents(getDb, [agentId]);
      if (pauseBlock) {
        res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
        return;
      }
    }

    const db = getDb();

    const agent = db.prepare("SELECT id, name, city, is_verified FROM agents WHERE id = ?").get(agentId) as any;
    if (!agent) {
      res.status(404).json({ error: "Agent ikke funnet", id: agentId });
      return;
    }

    // ── Verified-agent guard (added 2026-04-30) ────────────────
    // Refuse to delete an agent whose owner has verified ownership via
    // claim flow (`is_verified=1`), because DELETE cascades into
    // agent_claims and silently destroys the verification record. This
    // is exactly how "Erga Gardsutsalg" (verified 2026-04-22) was lost
    // when the enrichment-agent's old dedup policy auto-merged it.
    // To force delete (e.g. legitimate opt-out where the owner asked
    // to be removed), pass body { force: true } / query ?force=1, OR
    // first call POST /admin/agents/:id/reset-claim to clear the
    // verification flag explicitly.
    const wantsForce = req.body?.force === true || req.query?.force === "1" || req.query?.force === "true";
    if (agent.is_verified === 1 && !wantsForce) {
      res.status(409).json({
        success: false,
        error: "Agent er verifisert av eier — ikke slett uten ?force=1 eller etter /admin/agents/:id/reset-claim",
        details: {
          agentId: agent.id,
          agentName: agent.name,
          isVerified: true,
          remediation: [
            "If this is an opt-out request: pass ?force=1 (or body { force: true }) — this still preserves blocklist + audit",
            "If this is a duplicate-merge: call POST /admin/agents/:id/reset-claim FIRST, then DELETE",
            "If you reached this from an automated dedup script: stop and flag for human review",
          ],
        },
      });
      return;
    }

    // Capture registry data BEFORE the row is deleted below — this is the
    // ONLY point at which a live/cached lookup can still see the row.
    // includeUnvetted: true — an admin may be deleting a self-registered/
    // not-yet-vetted spam agent (reviewing the queue and choosing to delete
    // rather than approve), and the default (filtered) getActiveAgents()
    // would never surface that row at all, leaving the blocklist entry
    // below missing website/email. Same pattern as ensureAgentInDb and the
    // claim-request email lookup elsewhere in this file.
    const fromRegistry = marketplaceRegistry.getActiveAgents({ includeUnvetted: true }).find((a: any) => a.id === agentId) as any;

    // dev-request 2026-10-23-admin-delete-website-domain-ikke-alltid-auto:
    // agents.url is often empty while agent_knowledge.website holds the real
    // site, so the website_domain blocklist row was silently skipped. deleteAll()
    // below removes the agent_knowledge row, so capture the website HERE.
    // Defensive: a failed read must never break the delete.
    let knowledgeWebsite: string | undefined;
    try {
      const kRow = db.prepare("SELECT website FROM agent_knowledge WHERE agent_id = ?").get(agentId) as any;
      if (kRow && typeof kRow.website === "string" && kRow.website.trim()) knowledgeWebsite = kRow.website.trim();
    } catch { /* treat as no value */ }

    // Delete agent and all related data in one transaction
    // Must clear all FK references before deleting the agent itself.
    // conversations.seller_agent_id lacks ON DELETE CASCADE, so we clean manually.
    const deleteAll = db.transaction(() => {
      db.prepare("DELETE FROM agent_knowledge WHERE agent_id = ?").run(agentId);
      db.prepare("DELETE FROM agent_claims WHERE agent_id = ?").run(agentId);
      db.prepare("UPDATE conversations SET seller_agent_id = NULL WHERE seller_agent_id = ?").run(agentId);
      db.prepare("DELETE FROM analytics_agent_views WHERE agent_id = ?").run(agentId);
      // Opt-out deletion, not retention pruning — this one DOES remove the
      // rollup row too, deliberately, unlike runAutoPrune/retention-service.ts.
      // orch-pr-20260903-analytics-rollup-slice2 made agent_view_daily the
      // PERMANENT half of an agent's view history: the nightly prune rolls
      // analytics_agent_views up into it and then deletes the raw rows, and
      // NOTHING in retention-service.ts ever deletes a rollup row. That rule is
      // about retention policy. THIS route is a user-initiated removal request
      // (the 409 above names opt-out as the ?force=1 case), and the line above
      // is clearly meant to be a COMPLETE removal of the agent's tracking data.
      // Leaving agent_view_daily behind would mean an opt-out no longer removes
      // the view history, and views_count (admin-outreach-pool.ts /
      // admin-outreach-candidates.ts sum rollup + remaining raw) would reappear
      // out of the rollup remainder if the same agent_id were ever reused.
      db.prepare("DELETE FROM agent_view_daily WHERE agent_id = ?").run(agentId);
      // Its AI-assistant bucket (agent_ai_view_daily, dev-request
      // 2026-10-22-statistikk-samme-tall-12-mnd S0) goes with it, same reason.
      db.prepare("DELETE FROM agent_ai_view_daily WHERE agent_id = ?").run(agentId);
      // EN/SV profile translations + their audit rows are derived from the
      // agent's own prose, so they go with it (slettefrist slice B).
      deleteAgentProfileTranslations(db, agentId);
      db.prepare("DELETE FROM agents WHERE id = ?").run(agentId);
    });
    deleteAll();

    // ─── Blocklist auto-add (default ON) ─────────────────────
    // Every deleted agent is automatically blocklisted so the daily
    // discovery agent doesn't re-insert them from lokalmat.no/Facebook.
    // To skip blocklisting (e.g. test-data cleanup), pass
    // ?skipBlocklist=1 or body { skipBlocklist: true }.
    let blocklistResult: { inserted: number; rows: any[] } | null = null;
    const skipBlock = req.body?.skipBlocklist === true || req.query?.skipBlocklist === "1" || req.query?.skipBlocklist === "true";
    // Legacy support: still honour explicit addToBlocklist=true/false
    const legacyExplicitOff = (req.body?.addToBlocklist === false || req.query?.addToBlocklist === "0" || req.query?.addToBlocklist === "false");
    const wantsBlock = !skipBlock && !legacyExplicitOff;
    if (wantsBlock) {
      try {
        const fullAgent = db.prepare("SELECT id, name, contact_email, url FROM agents WHERE id = ?").get(agentId) as any;
        // fullAgent is null here (we just deleted) — fromRegistry (captured
        // pre-delete above, includeUnvetted:true) supplies the richer data.
        //
        // orgNr note (dev-request 2026-09-03-rfb-korrigering-navn-sted-
        // kategorier, Mål 3): this call site cannot supply orgNr today.
        // fromRegistry is a RegisteredAgent (marketplaceRegistry.rowToAgent()),
        // which does not map agents.org_nr onto the returned object even
        // though the column exists — so there is no org-number field to read
        // here. The agent row is already deleted by this point (deleteAll()
        // above), so a fresh SELECT ... FROM agents would return nothing
        // anyway; deliberately not adding one. Leaving orgNr omitted is a
        // no-op today — add()/isBlocked() already do nothing extra when
        // orgNr is absent, i.e. no regression from today's behavior. If
        // rowToAgent() ever starts mapping org_nr, wire it through here.
        //
        // Survivor-email guard (bugfix, prod incident: post@akergaardsbutikk.no
        // / survivor agent 5e652eb0-... got auto-blocklisted here despite still
        // legitimately belonging to that still-active agent). A duplicate-
        // agent-row cleanup deletes ONE row but the same contact email can
        // still legitimately belong to ANOTHER row that stays active — e.g.
        // the genuine survivor of the duplicate. Blocklisting the email in
        // that case doesn't just stop re-discovery of the deleted spam/dupe
        // row, it also poisons all FUTURE contact with the correct, still-
        // active producer. The just-deleted row is already gone from `agents`
        // (deleteAll() ran above), so every remaining is_active=1 row sharing
        // this email is, by definition, a different agent than the one just
        // deleted — no agentId exclusion needed. Case-insensitive compare,
        // matching this codebase's LOWER(...) = LOWER(?) convention elsewhere.
        // Only the email identifier is skipped when a survivor is found —
        // agentId/website/name still get blocklisted exactly as before.
        const emailToBlock = fromRegistry?.contactEmail;
        let emailHasActiveSurvivor = false;
        if (emailToBlock) {
          const normalizedEmailToBlock = normalizeEmail(emailToBlock);
          if (normalizedEmailToBlock) {
            const survivor = db.prepare(
              "SELECT 1 FROM agents WHERE is_active = 1 AND LOWER(contact_email) = LOWER(?) LIMIT 1"
            ).get(normalizedEmailToBlock) as any;
            emailHasActiveSurvivor = !!survivor;
          }
        }

        // Survivor-name guard (dev-request 2026-09-16-delete-agent-collateral-
        // name-blocklist — the exact same collateral as the email guard above,
        // one identifier over). blocklistAdd() derives a `name_normalized` row
        // from the deleted agent's name; when a duplicate row is deleted, the
        // surviving verified row with the SAME normalized name (different
        // agent_id) is then suppressed at the outreach gate — measured in prod
        // 2026-09-16: 11 of 20 raw-pool candidates blocked by legacy rows.
        // Same reasoning as the email guard: the just-deleted row is already
        // gone from `agents`, so every remaining is_active=1 row with the same
        // normalized name is by definition a different agent — no agentId
        // exclusion needed. Only the name identifier is skipped when a
        // survivor exists; agentId/website/email are handled exactly as before
        // (email keeps its own guard above) and agentNameForAudit still
        // records the name so original_agent_name stays populated.
        //
        // Deliberately NOT reimplemented in SQL: normalizeName() transliterates
        // æ/ø/å and strips punctuation, so any LOWER(name) = / LIKE pre-filter
        // would drift from it (e.g. "Øvre-Eide Gård" vs "ovre eide gard" share
        // no raw LOWER() prefix). Instead select every active row's name and
        // compare with the SAME exported function in JS. That is a full scan
        // of `agents` (~1.7k rows) — acceptable on a low-frequency admin
        // DELETE, and it cannot disagree with what blocklistAdd() will write.
        let nameHasActiveSurvivor = false;
        const normalizedNameToBlock = blocklistNormalizeName(agent.name);
        if (normalizedNameToBlock) {
          const activeNames = db.prepare(
            "SELECT name FROM agents WHERE is_active = 1 AND name IS NOT NULL"
          ).all() as Array<{ name: string }>;
          nameHasActiveSurvivor = activeNames.some(
            (row) => blocklistNormalizeName(row.name) === normalizedNameToBlock
          );
        }

        // Website sources: agents.url (primary, unchanged) else the captured
        // agent_knowledge.website. A knowledge-sourced domain that is a shared
        // free-mail/ISP/vipps host (PROTECTED_DOMAINS) is never blocklisted.
        // OWN_DOMAINS is still enforced inside blocklistAdd().
        // A shared platform host (facebook.com, a shop or booking platform)
        // is never blocklisted either, from either source: one producer's
        // removal must not block every other page on that host.
        //
        // Survivor-website guard (dev-request 2026-11-22-rfb-dubletter-samme-
        // nettsted-sammenslaaing-og-utsending, point 6 — the email/name guards
        // above, one identifier over): deleting one of several profiles on the
        // SAME website must not blocklist that domain while another ACTIVE
        // profile still uses it, or the surviving producer is suppressed by its
        // own site. The deleted row is already gone from `agents` (deleteAll()
        // above), so every remaining is_active=1 row is a different agent. Its
        // domain comes from agents.url or agent_knowledge.website, normalized
        // with the same normalizeDomain() blocklistAdd() writes website_domain
        // rows with. Only the website identifier is skipped; agent_id/name/
        // email are handled exactly as before.
        const activeDomains = new Set<string>();
        for (const row of db.prepare(
          "SELECT a.url AS url, k.website AS website FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.is_active = 1"
        ).all() as Array<{ url: string | null; website: string | null }>) {
          for (const site of [row.url, row.website]) {
            const d = site ? blocklistNormalizeDomain(site) : null;
            if (d) activeDomains.add(d);
          }
        }
        const usableDomain = (d: string | null | undefined): boolean =>
          !!d && !BLOCKLIST_PROTECTED_DOMAINS.has(d) && !isHostedPlatformHost(d) && !activeDomains.has(d);
        const registryUrl: string | undefined = fromRegistry?.url || undefined;
        const knowledgeDomain = blocklistNormalizeDomain(knowledgeWebsite);
        const knowledgeUsable = usableDomain(knowledgeDomain);
        const primaryWebsite: string | undefined =
          registryUrl && usableDomain(blocklistNormalizeDomain(registryUrl)) ? registryUrl : knowledgeUsable ? knowledgeWebsite : undefined;
        blocklistResult = blocklistAdd({
          agentId,
          name: nameHasActiveSurvivor ? undefined : agent.name,
          website: primaryWebsite,
          email: emailHasActiveSurvivor ? undefined : fromRegistry?.contactEmail,
          reason: req.body?.reason || "auto-blocklisted on admin DELETE",
          sourceEmail: req.body?.sourceEmail,
          agentNameForAudit: agent.name,
        });
        // Second website_domain row when both sources are set and differ.
        if (registryUrl && knowledgeUsable && knowledgeDomain !== blocklistNormalizeDomain(registryUrl)) {
          const extra = blocklistAdd({
            agentId,
            website: knowledgeWebsite,
            reason: req.body?.reason || "auto-blocklisted on admin DELETE",
            sourceEmail: req.body?.sourceEmail,
            agentNameForAudit: agent.name,
          });
          blocklistResult = {
            inserted: blocklistResult.inserted + extra.inserted,
            rows: [...blocklistResult.rows, ...extra.rows.filter((r: any) => !blocklistResult!.rows.some((x: any) => x.id === r.id))],
          };
        }
      } catch (blockErr) {
        console.error("[delete] blocklist auto-add failed (non-critical):", blockErr);
      }
    }

    // Log (non-critical — wrapped so logging failure doesn't crash the response)
    try {
      interactionLogger.log("message", {
        agentId: agentId,
        metadata: { name: agent.name, city: agent.city, reason: req.body?.reason || "cleanup", action: "admin-delete", blocklistInserted: blocklistResult?.inserted ?? 0 },
        ipAddress: req.ip || "unknown",
      });
    } catch (logErr) {
      console.error("[delete] Interaction log failed (non-critical):", logErr);
    }

    res.json({
      success: true,
      message: `Agent "${agent.name}" (${agent.city}) slettet`,
      id: agentId,
      blocklist: blocklistResult,
    });
  } catch (err) {
    console.error("[delete] Agent delete failed:", err);
    res.status(500).json({ error: "Sletting feilet", detail: String(err) });
  }
});

// ─── POST /admin/rotate-keys — Rotate leaked API keys ──────────
// Regenerates `api_key` for agents created on/before a cutoff date.
// Built to clean up after data/lokal.db (March seed batch) was committed
// to a public git repo. The 370 agents in that snapshot have keys exposed;
// this endpoint mints new ones so the leaked values stop authenticating.
//
// Body:
//   { cutoff: "YYYY-MM-DD", dryRun?: boolean }
//   - cutoff:  ISO date. Rotates keys for agents with created_at <= cutoff
//              23:59:59 UTC. Required.
//   - dryRun:  default true. Returns counts only; no DB writes.
//
// Returns: { rotated, sample: [{id, name, oldKeyPrefix}], dryRun }
// We never return the new keys — sellers who claim later get them via the
// claim flow. (This batch has 0 claims, per agent_claims table.)

router.post("/admin/rotate-keys", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const cutoff = req.body?.cutoff as string | undefined;
  const dryRun = req.body?.dryRun !== false; // safe default
  if (!cutoff || !/^\d{4}-\d{2}-\d{2}$/.test(cutoff)) {
    res.status(400).json({ error: "Body må inneholde 'cutoff: YYYY-MM-DD'" });
    return;
  }
  // Cover the entire cutoff day (UTC). created_at is ISO8601 UTC string.
  const cutoffEnd = `${cutoff}T23:59:59.999Z`;

  const db = getDb();
  const targets = db.prepare(`
    SELECT id, name, api_key, created_at
    FROM agents
    WHERE created_at <= ?
    ORDER BY created_at ASC
  `).all(cutoffEnd) as Array<{ id: string; name: string; api_key: string; created_at: string }>;

  if (dryRun) {
    res.json({
      success: true,
      dryRun: true,
      cutoff: cutoffEnd,
      candidateCount: targets.length,
      sample: targets.slice(0, 5).map(t => ({
        id: t.id,
        name: t.name,
        oldKeyPrefix: (t.api_key || "").slice(0, 12),
        createdAt: t.created_at,
      })),
      hint: "Send {dryRun: false} to actually rotate.",
    });
    return;
  }

  // Real rotation: one transaction so we never end up half-way.
  const update = db.prepare("UPDATE agents SET api_key = ? WHERE id = ?");
  const sample: Array<{ id: string; name: string; oldKeyPrefix: string }> = [];
  let rotated = 0;
  const tx = db.transaction(() => {
    for (const t of targets) {
      const newKey = marketplaceRegistry.newApiKey();
      update.run(newKey, t.id);
      rotated++;
      if (sample.length < 5) {
        sample.push({
          id: t.id,
          name: t.name,
          oldKeyPrefix: (t.api_key || "").slice(0, 12),
        });
      }
    }
  });
  tx();

  // Log so we have an audit trail
  try {
    interactionLogger.log("message", {
      agentId: "admin",
      metadata: { action: "rotate-keys", cutoff: cutoffEnd, rotated },
      ipAddress: req.ip || "unknown",
    });
  } catch (logErr) {
    console.error("[rotate-keys] log failed (non-critical):", logErr);
  }

  res.json({
    success: true,
    dryRun: false,
    cutoff: cutoffEnd,
    rotated,
    sample,
  });
});

// ─── POST /admin/deduplicate — Smart deduplication ──────────
// Finds and removes duplicate agents based on fuzzy name matching.
// Keeps the oldest entry (by created_at) for each group.
// Requires ADMIN_KEY header.

router.post("/admin/deduplicate", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();

  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const dryRun = req.body?.dryRun !== false; // Default to dry run for safety

  const { getDb } = require("../database/init");
  const db = getDb();

  // Find duplicates: same city + name starts with same base name
  // Group by normalized name (lowercase, stripped of suffixes like "— Sandefjord")
  const allAgents = db.prepare(`
    SELECT id, name, city, created_at
    FROM agents
    WHERE is_active = 1
    ORDER BY created_at ASC
  `).all() as any[];

  // Normalize: strip "— Suffix", lowercase, trim
  function normalize(name: string): string {
    return name
      .replace(/\s*[—–-]\s*.+$/, "")  // Remove everything after em-dash/en-dash/hyphen
      .replace(/\s*(gårdsbutikk|gårdsysteri|gardsysteri|ysteri|kloster|økologisk|gård|gard)\s*/gi, " ")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
  }

  const groups = new Map<string, any[]>();
  for (const agent of allAgents) {
    const key = `${normalize(agent.name)}::${(agent.city || "").toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(agent);
  }

  const duplicates: any[] = [];
  for (const [key, agents] of groups) {
    if (agents.length > 1) {
      // Keep first (oldest), mark rest as duplicates
      const [keep, ...remove] = agents;
      for (const dup of remove) {
        duplicates.push({
          id: dup.id,
          name: dup.name,
          city: dup.city,
          keepId: keep.id,
          keepName: keep.name,
          groupKey: key,
        });
      }
    }
  }

  if (!dryRun && duplicates.length > 0) {
    const deleteStmt = db.prepare("DELETE FROM agents WHERE id = ?");
    const deleteMany = db.transaction((ids: string[]) => {
      for (const id of ids) {
        deleteAgentProfileTranslations(db, id);
        deleteStmt.run(id);
      }
    });
    deleteMany(duplicates.map(d => d.id));
  }

  res.json({
    success: true,
    dryRun,
    duplicatesFound: duplicates.length,
    duplicates: duplicates.map(d => ({
      remove: { id: d.id, name: d.name, city: d.city },
      keep: { id: d.keepId, name: d.keepName },
    })),
    message: dryRun
      ? `Fant ${duplicates.length} duplikater. Kjør med dryRun: false for å slette.`
      : `Slettet ${duplicates.length} duplikater.`,
  });
});

// ═══════════════════════════════════════════════════════════════
// TRUST SCORE — Dynamic reputation engine
// The score drives ranking in discovery results. Higher trust =
// more visible. Incentivizes sellers to claim, fill data, stay active.
// ═══════════════════════════════════════════════════════════════

// ─── GET /agents/:id/trust — Trust score breakdown ──────────
// Shows sellers exactly how their score is calculated and what
// they can do to improve it. This is the incentive dashboard.

router.get("/agents/:id/trust", (req: Request, res: Response) => {
  const agentId = req.params.id as string;
  // dev-request 2026-08-03-mikhailo-quarantine-gates (Gate 1 extension):
  // 404 exactly like an unknown id for a not-yet-vetted self-registered
  // agent, same rule as card/info/vcard/produsent above. This is an
  // unauthenticated public GET (no claim-token/API-key check today), so
  // it's gated the same way rather than treated as an owner-only dashboard.
  // No audience "ai" (dev-request 2026-12-05-rfb-produsentkort-foelger-ki-bryteren):
  // the sellers' trust breakdown («incentive dashboard»), not an AI surface.
  if (marketplaceRegistry.isQuarantinedFromPublicView(agentId, { allowMergedDuplicate: isAdminRead(req) })) {
    res.status(404).json({ success: false, error: "Agent ikke funnet" });
    return;
  }
  const breakdown = trustScoreService.getBreakdown(agentId);
  if (!breakdown) {
    res.status(404).json({ success: false, error: "Agent ikke funnet" });
    return;
  }
  res.json({ success: true, data: breakdown });
});

// ─── POST /admin/recalculate-trust — Batch recalculate all ──
// Run after deploy or periodically to ensure scores reflect
// current data. Requires ADMIN_KEY header.

router.post("/admin/recalculate-trust", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;

  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const result = trustScoreService.recalculateAll();
  res.json({
    success: true,
    message: `Oppdaterte trust score for ${result.updated} agenter`,
    data: result,
  });
});

// ═══════════════════════════════════════════════════════════════
// FIND-OR-CREATE — Prevent duplicate registrations
// Seller enters name + city → we return fuzzy matches from the
// registry so they can claim an existing agent instead of creating
// a duplicate. Also used as a guard on POST /register.
// ═══════════════════════════════════════════════════════════════

// Shared normalize function for fuzzy matching
function normalizeName(name: string): string {
  return name
    .replace(/\s*[—–-]\s*.+$/, "")
    .replace(/\s*(gårdsbutikk|gårdsysteri|gardsysteri|ysteri|kloster|økologisk|gård|gard|bakeri|fiskeri|mathall|matmarked)\s*/gi, " ")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * The matrix cells levenshtein() has filled since the process started (slice
 * I-Y2): the test reads the work of one /find-match call from it, not the
 * clock.
 */
let levenshteinCells = 0;
/** Test-only: levenshteinCells (see there). */
export function __levenshteinCellsForTesting(): number {
  return levenshteinCells;
}

// Simple Levenshtein distance for name similarity
function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  levenshteinCells += m * n;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
  return dp[m][n];
}

function similarityScore(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

// ─── GET /find-match?name=...&city=... — Find similar agents ──
// Returns agents that fuzzy-match the given name.
// City is optional and only used to boost ranking, never to filter.
// Used by the seller registration page to show "Is this you?"

router.get("/find-match", (req: Request, res: Response) => {
  // dev-request 2026-10-17-integrasjonstest-oppfolging, slice I-Y2 (FUNN
  // rfb-find-match-levenshtein-uten-tak): the name is cut to MAX_NAME_CHARS at
  // a word boundary (utils/free-text.ts) before any matching. The edit
  // distance below runs over the whole name for every producer, so a 2000
  // character name took about 4 s and a 15 000 one, within the 16 kB header
  // limit, about 30 s. Every real name is shorter than the cap. The city is
  // a place field and is cut the same way; the answer echoes both as read.
  const name = capName((req.query.name as string || "").trim());
  const city = capName((req.query.city as string || "").trim());

  if (!name || name.length < 2) {
    res.json({ success: true, matches: [] });
    return;
  }

  const { getDb } = require("../database/init");
  const db = getDb();

  // Normalize but fall back to raw lowercase if normalization empties the string
  // (e.g. "bakeri" is a suffix word and gets stripped)
  const rawInput = name.toLowerCase().trim();
  const normalized = normalizeName(name);
  const normalizedInput = normalized.length >= 2 ? normalized : rawInput;
  const inputWords = normalizedInput.split(/\s+/).filter(w => w.length >= 2);
  const normalizedCity = city.toLowerCase();

  // Fetch all active agents
  const allAgents = db.prepare(`
    SELECT a.id, a.name, a.city, a.categories, a.trust_score, a.is_verified,
           a.description, a.debio_verified,
           CASE WHEN ac.status = 'verified' THEN 1 ELSE 0 END as is_claimed
    FROM agents a
    LEFT JOIN agent_claims ac ON ac.agent_id = a.id AND ac.status = 'verified'
    WHERE a.is_active = 1
      AND ${publicListableSql("a")}  -- dev-request 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt
  `).all() as any[];

  const matches: any[] = [];

  for (const agent of allAgents) {
    const normalizedAgent = normalizeName(agent.name);
    const agentWords = normalizedAgent.split(/\s+/).filter((w: string) => w.length >= 2);

    // Also keep the raw lowercased name for matching common suffix words
    // (e.g. "gård" gets stripped by normalizeName but exists in raw name)
    const rawAgent = (agent.name || "").toLowerCase().trim();
    const rawAgentWords = rawAgent.split(/[\s—–\-,]+/).filter((w: string) => w.length >= 2);

    // ── Score components ──
    // 1. Full Levenshtein similarity (normalized)
    const fullSim = similarityScore(normalizedInput, normalizedAgent);

    // 2. Substring match — check both normalized AND raw agent name.
    //    Primarily "agent name contains the input" (user types partial).
    //    The reverse only counts if agent name is ≥70% of input length.
    const inputInAgent = normalizedInput.length >= 3 && (
      normalizedAgent.includes(normalizedInput) || rawAgent.includes(rawInput)
    );
    const agentInInput = normalizedInput.length >= 3 && normalizedAgent.length >= 3
      && normalizedAgent.length / normalizedInput.length >= 0.7
      && normalizedInput.includes(normalizedAgent);
    const isSubstring = inputInAgent || agentInInput;

    // 3. Word-level matching: check against both normalized AND raw agent words
    //    This catches searches like "gård" which get stripped during normalization
    const allAgentWords = [...new Set([...agentWords, ...rawAgentWords])];
    let wordScore = 0;
    for (const iw of inputWords) {
      for (const aw of allAgentWords) {
        if (aw.includes(iw) || iw.includes(aw)) {
          wordScore = Math.max(wordScore, Math.min(iw.length, aw.length) / Math.max(iw.length, aw.length));
        } else {
          // Also check word-level Levenshtein for typos
          const ws = similarityScore(iw, aw);
          if (ws >= 0.7) wordScore = Math.max(wordScore, ws * 0.8);
        }
      }
    }

    // 4. Starts-with check (min 3 chars, check both normalized and raw)
    const startsWith = normalizedInput.length >= 3 && (
      normalizedAgent.startsWith(normalizedInput) || normalizedInput.startsWith(normalizedAgent)
      || rawAgent.startsWith(rawInput) || rawInput.startsWith(rawAgent)
    );

    // ── Composite score ──
    // Take the best signal, with bonuses for multiple signals
    let score = Math.max(
      fullSim,
      isSubstring ? 0.85 : 0,
      startsWith ? 0.80 : 0,
      wordScore * 0.75,
    );

    // Bonus: if city matches, bump score slightly (but never filter by city)
    if (normalizedCity && (agent.city || "").toLowerCase().includes(normalizedCity)) {
      score = Math.min(1, score + 0.05);
    }

    // ── Lenient threshold: 0.35 lets partial matches through ──
    if (score >= 0.35) {
      let matchDescription = readableProse(agent.description as string | null) || "";
      const organicShown = debioStatusShown(agent, db);
      if (!organicShown) matchDescription = dropOrganicSentences(matchDescription, [agent.name]);
      if (isJunkDescription(matchDescription)) {
        console.log(`[description-guard] suppressed junk description (name-match) for ${agent.id} (${agent.name})`);
        matchDescription = "";
      }
      matches.push({
        id: agent.id,
        name: agent.name,
        city: agent.city,
        description: matchDescription.substring(0, 120),
        // Økologi S0b: an organic category only with a valid Debio status.
        categories: organicShown
          ? JSON.parse(agent.categories || "[]")
          : stripOrganicCategories(textEntries(JSON.parse(agent.categories || "[]"))),
        trustScore: agent.trust_score,
        isVerified: !!agent.is_verified,
        isClaimed: !!agent.is_claimed,
        similarity: Math.round(score * 100),
      });
    }
  }

  // Sort by similarity descending, limit to 15
  matches.sort((a, b) => b.similarity - a.similarity);

  res.json({
    success: true,
    query: { name, city },
    count: Math.min(matches.length, 15),
    matches: matches.slice(0, 15),
  });
});

// ─── POST /register (updated with dedup guard) ────────────────
// Before creating a new agent, check for fuzzy duplicates.
// If a close match exists, return a warning with matches.
// Caller can force-create by setting { force: true }.

// (The original POST /register handler above is kept unchanged —
//  the dedup guard is applied in the selger.html frontend by
//  calling /find-match first. Backend guard is a safety net.)

// ─── Helper ──────────────────────────────────────────────────

// ─── GET /admin/claims — Campaign tracking overview ───────────
// Shows all claims grouped by source, so you can track which
// outreach campaigns are converting.

router.get("/admin/claims", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || (req.query.key as string);
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever admin-nøkkel" });
    return;
  }

  const db = getDb();

  // All claims with source info
  const claims = db.prepare(`
    SELECT ac.id, ac.agent_id, ac.claimant_name, ac.claimant_email, ac.status,
           ac.source, ac.created_at, ac.verified_at, a.name as agent_name
    FROM agent_claims ac
    LEFT JOIN agents a ON a.id = ac.agent_id
    ORDER BY ac.created_at DESC
  `).all();

  // Summary by source
  const byCampaign = db.prepare(`
    SELECT source, status, COUNT(*) as count
    FROM agent_claims
    GROUP BY source, status
    ORDER BY source, status
  `).all();

  res.json({
    success: true,
    data: {
      claims,
      byCampaign,
      total: claims.length,
      verified: (claims as any[]).filter((c: any) => c.status === 'verified').length,
    }
  });
});

// ─── GET /admin/claims/auto-approval-audit — eierkrav E1 (read only) ──
// Automatic owner-claim approvals (verification_method 'auto_assessment')
// with verified_at in the last since_hours (integer 1–720, default 48; else
// 400): assessment present, CRM thread, «claim_approved» message, delivery
// within 1 h, and a verdict per claim. Same admin-key guard as /admin/claims
// (403 / 503). No writes, no personal data (ids, statuses, timestamps only).
router.get("/admin/claims/auto-approval-audit", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || (req.query.key as string);
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever admin-nøkkel" });
    return;
  }
  const sinceHours = parseAuditSinceHours(req.query.since_hours);
  if (sinceHours === null) {
    res.status(400).json({ error: "since_hours må være et heltall 1–720" });
    return;
  }
  try {
    let autoApproveOn = false;
    try { autoApproveOn = claimAutoApproveEnabled(); } catch { /* off */ }
    const audit = buildClaimAutoApprovalAudit(getDb(), {
      sinceHours,
      now: new Date(),
      flags: { auto_approve_enabled: autoApproveOn, crm_tracking_enabled: isClaimCrmTrackingEnabled() },
    });
    res.json({ success: true, ...audit });
  } catch (err: any) {
    console.error("[claims-auto-approval-audit] failed:", err?.code ?? "error");
    res.status(500).json({ error: "Audit failed" });
  }
});

// ─── GET /admin/claim-funnel: read-only invited → opened → started → verified funnel ──
// Read-only report over EXISTING tables (outreach_sent_log, agent_claims,
// analytics_page_views) — no migration, no new column, no write.
//
// "opened" (orch-pr-20260714-claim-opened-instrumentation): GET
// /selger.html is now instrumented (src/index.ts -> trackSelgerHtmlOpen,
// src/middleware/analytics.ts) to record a page view with the full
// req.originalUrl (so ?agent=<id> is preserved). This only counts page-loads
// recorded from that deploy forward — see opened_since_instrumented below.
//
// invited-per-source is deliberately NOT computed: outreach_sent_log has no
// source/campaign column, so a claim's `source` can't be joined back to the
// outreach send that produced it. Fabricating that number would be worse
// than omitting it, so by_source only reports started/verified.
router.get("/admin/claim-funnel", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || (req.query.key as string);
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever admin-nøkkel" });
    return;
  }

  const parsedDays = parseInt(req.query.days as string, 10);
  const windowDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 90;
  // SQLite-side date math (parameterized modifier, not string-interpolated
  // into the query), matching this file's existing `datetime('now', ...)`
  // convention (see ENTERPRISE_REFRESH_DAYS / homepage-unreachable checks
  // above) rather than a hand-rolled JS Date offset.
  const modifier = `-${windowDays} days`;

  const db = getDb();

  const invited = (db.prepare(
    `SELECT COUNT(DISTINCT agent_id) AS n FROM outreach_sent_log WHERE sent_at >= datetime('now', ?)`
  ).get(modifier) as { n: number }).n;

  const started = (db.prepare(
    `SELECT COUNT(DISTINCT agent_id) AS n FROM agent_claims WHERE created_at >= datetime('now', ?)`
  ).get(modifier) as { n: number }).n;

  const verified = (db.prepare(
    `SELECT COUNT(DISTINCT agent_id) AS n FROM agent_claims
       WHERE status = 'verified' AND verified_at >= datetime('now', ?)`
  ).get(modifier) as { n: number }).n;

  // "opened" — distinct producers whose /selger.html landing page was
  // actually loaded within the window. Pre-filter in SQL to rows that look
  // like a /selger.html hit carrying an agent= query param, then parse the
  // exact agent id out of the stored path in JS (simplest correct approach
  // given how trackSelgerHtmlOpen stores req.originalUrl — no new column).
  const openedRows = db.prepare(
    `SELECT path FROM analytics_page_views
       WHERE created_at >= datetime('now', ?)
         AND path LIKE '/selger.html?%'
         AND path LIKE '%agent=%'`
  ).all(modifier) as Array<{ path: string }>;
  // Bots' opens older than 30 days are no longer raw rows.
  for (const path of readPrunedSelgerOpens(db, windowDays)) openedRows.push({ path });

  const openedAgentIds = new Set<string>();
  for (const row of openedRows) {
    const qIndex = row.path.indexOf("?");
    if (qIndex === -1) continue;
    const agentId = new URLSearchParams(row.path.slice(qIndex + 1)).get("agent");
    if (agentId) openedAgentIds.add(agentId);
  }
  const opened = openedAgentIds.size;

  // null (never 0/NaN/Infinity) when the denominator is 0 — this is a report,
  // a fabricated 0% or NaN conversion rate would misrepresent "no data yet".
  const rate = (num: number, den: number): number | null =>
    den > 0 ? Math.round((num / den) * 1000) / 1000 : null;

  // Per-source started/verified — two independent GROUP BY queries (same
  // conditions as the top-level counts above, just grouped by source) merged
  // by source, rather than one query with a single WHERE, so a claim whose
  // verified_at lands in-window but whose created_at doesn't (or vice versa)
  // is still counted correctly on each side — exactly like the top-level
  // started/verified counts are independent of each other.
  const startedBySource = db.prepare(
    `SELECT source, COUNT(DISTINCT agent_id) AS n FROM agent_claims
       WHERE created_at >= datetime('now', ?) GROUP BY source`
  ).all(modifier) as Array<{ source: string; n: number }>;

  const verifiedBySource = db.prepare(
    `SELECT source, COUNT(DISTINCT agent_id) AS n FROM agent_claims
       WHERE status = 'verified' AND verified_at >= datetime('now', ?) GROUP BY source`
  ).all(modifier) as Array<{ source: string; n: number }>;

  const bySourceMap = new Map<string, { started: number; verified: number }>();
  for (const row of startedBySource) {
    bySourceMap.set(row.source, { started: row.n, verified: 0 });
  }
  for (const row of verifiedBySource) {
    const entry = bySourceMap.get(row.source) || { started: 0, verified: 0 };
    entry.verified = row.n;
    bySourceMap.set(row.source, entry);
  }

  const by_source = Array.from(bySourceMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([source, counts]) => ({
      source,
      started: counts.started,
      verified: counts.verified,
      verified_rate: rate(counts.verified, counts.started),
    }));

  // «Produsentløftet» P1-3 / AK6: the profile banner week by week (clicks on
  // its button, and claims started and verified with source 'profilbanner').
  // Read-only; an empty list if the read fails.
  let profile_banner: ClaimBannerWeek[] = [];
  try {
    profile_banner = claimBannerWeeklyReport(db);
  } catch { /* empty */ }

  res.json({
    success: true,
    data: {
      window_days: windowDays,
      funnel: { invited, started, verified },
      opened,
      conversion: {
        started_rate: rate(started, invited),
        verified_rate: rate(verified, started),
        verified_of_invited_rate: rate(verified, invited),
        opened_rate: rate(started, opened),
        invited_to_opened_rate: rate(opened, invited),
      },
      by_source,
      profile_banner,
      // "opened" only reflects /selger.html page-views recorded from the
      // orch-pr-20260714-claim-opened-instrumentation deploy forward — there
      // is no retroactive page-view data, so a low number early on is NOT
      // the true historical open rate.
      opened_since_instrumented: true,
    },
  });
});

// ═══════════════════════════════════════════════════════════════
// INBOUND EMAIL WEBHOOK
// Resend sends a POST here when someone emails *@rettfrabonden.com
// We forward it to the admin's Gmail so nothing gets lost.
// ═══════════════════════════════════════════════════════════════

router.post("/webhooks/inbound-email", (req: Request, res: Response) => {
  void handleInboundEmailWebhook(req, res);
});

function getBaseUrl(req: Request): string {
  return process.env.BASE_URL || `${req.protocol}://${req.get("host")}`;
}


// ─── Admin blocklist endpoints ────────────────────────────────
// "Do not re-add" list. The daily discovery agent and the public
// /register endpoint both call isBlocked() before insert, so the
// only way to make a producer permanently un-discoverable is via
// these endpoints.
//
// All require X-Admin-Key.
//
//   GET  /api/marketplace/admin/blocklist?limit=100&offset=0
//        → list rows (most-recent first)
//   POST /api/marketplace/admin/blocklist
//        body (legacy, named-field shape): { name?, website?, email?, agentId?, reason, sourceEmail? }
//        → inserts up to 4 rows (one per non-empty identifier)
//        body (generic shape, dev-request 2026-07-15-admin-blocklist-manual-entry-api):
//          { identifier_type: "email"|"agent_id"|"name_normalized"|"website_domain",
//            identifier_value: string, reason? }
//        → inserts exactly one row; used whenever the request carries
//          identifier_type and/or identifier_value (checked before falling
//          back to the legacy shape below). website_domain is rejected (400)
//          for free-mail/ISP hosts and vipps.no — see PROTECTED_DOMAINS in
//          blocklist-service.ts.
//   DELETE /api/marketplace/admin/blocklist/:id
//        → undoes a single row by primary key
//
// Typical use after a "fjern" reply:
//   1) DELETE /api/marketplace/agents/<uuid>
//      with body { reason: "opt-out via outreach reply", sourceEmail: "post@x.no" }
//      (blocklist is now automatic — pass ?skipBlocklist=1 to suppress)
//   2) (optional) POST /admin/blocklist for richer signals if you
//      have data the registry didn't have.

router.get("/admin/blocklist", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }
  try {
    const limit = parseInt(String(req.query.limit || "100"), 10) || 100;
    const offset = parseInt(String(req.query.offset || "0"), 10) || 0;
    const rows = blocklistList({ limit, offset });
    res.json({ success: true, count: rows.length, rows });
  } catch (err: any) {
    res.status(500).json({ error: "List failed", detail: err.message });
  }
});

router.post("/admin/blocklist", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }
  try {
    const body = req.body || {};

    // Generic shape (dev-request 2026-07-15-admin-blocklist-manual-entry-api):
    // takes precedence whenever identifier_type and/or identifier_value is present,
    // so it never falls through to the legacy named-field logic below.
    if (body.identifier_type !== undefined || body.identifier_value !== undefined) {
      const validTypes = ["email", "agent_id", "name_normalized", "website_domain", "org_nr"];
      if (typeof body.identifier_type !== "string" || !validTypes.includes(body.identifier_type)) {
        res.status(400).json({ error: `Body må inneholde 'identifier_type' (en av: ${validTypes.join(", ")})` });
        return;
      }
      if (typeof body.identifier_value !== "string" || !body.identifier_value.trim()) {
        res.status(400).json({ error: "Body må inneholde 'identifier_value' (ikke-tom string)" });
        return;
      }
      try {
        const result = blocklistAddManualEntry({
          identifierType: body.identifier_type,
          identifierValue: body.identifier_value,
          reason: typeof body.reason === "string" ? body.reason : undefined,
        });
        res.status(result.created ? 201 : 200).json({
          success: true,
          id: result.row.id,
          identifier_type: result.row.identifier_type,
          identifier_value: result.row.identifier_value,
          created_at: result.row.created_at,
        });
      } catch (err: any) {
        if (err instanceof BlocklistValidationError) {
          res.status(400).json({ error: err.message });
          return;
        }
        res.status(500).json({ error: "Add failed", detail: err.message });
      }
      return;
    }

    // orgNr (Skive D, dev-request 2026-08-17-cs-plattformparitet-og-verifisert-
    // utfoerelse): additive optional field on the legacy named-field shape,
    // same fan-out add() already gives name/website/email/agentId.
    const { name, website, email, agentId, orgNr, reason, sourceEmail } = body;
    if (!reason || typeof reason !== "string") {
      res.status(400).json({ error: "Body må inneholde 'reason' (string)" });
      return;
    }
    if (!name && !website && !email && !agentId && !orgNr) {
      res.status(400).json({ error: "Minst én av name/website/email/agentId/orgNr må oppgis" });
      return;
    }
    const result = blocklistAdd({ name, website, email, agentId, orgNr, reason, sourceEmail });
    res.status(201).json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: "Add failed", detail: err.message });
  }
});

router.delete("/admin/blocklist/:id", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }
  try {
    const id = parseInt(req.params.id as string, 10);
    if (!id) { res.status(400).json({ error: "Ugyldig id" }); return; }
    const removed = blocklistRemove({ id });
    res.json({ success: true, removed });
  } catch (err: any) {
    res.status(500).json({ error: "Remove failed", detail: err.message });
  }
});

// ─── POST /admin/knowledge/:agentId/provenance/cleanup ───────────────
// Remove provenance entries from a single agent's field_provenance JSON
// matching {field, source_type, value_regex?}. Returns the count and
// remaining sources for that field.
//
// Body shape:
//   { field: "phone" | "address" | "business_status",
//     source_type: string,
//     value_regex?: string }
//
// Built to clean up the 2026-05 garbage homepage-phone entries (Cookiebot
// script IDs etc.) that the homepage-regex crawler wrote alongside the
// real google_places phone, which were causing cross-source-validator to
// flag the row as `review_required: source_disagreement`.
//
// Auth: X-Admin-Key (same idiom as the rest of marketplace.ts).
// Returns: 200 { success, agent_id, field, removed_count, remaining_sources }
// Errors: 400 (bad body), 403 (no key), 404 (agent not in agent_knowledge),
//         503 (no admin key configured).

router.post("/admin/knowledge/:agentId/provenance/cleanup", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const agentId = String(req.params.agentId || "").trim();
  if (!agentId) {
    res.status(400).json({ error: "agentId required in path" });
    return;
  }

  const body = (req.body ?? {}) as {
    field?: string;
    source_type?: string;
    value_regex?: string;
  };
  const field = typeof body.field === "string" ? body.field.trim() : "";
  const sourceType = typeof body.source_type === "string" ? body.source_type.trim() : "";
  const valueRegexRaw = typeof body.value_regex === "string" ? body.value_regex : undefined;

  const ALLOWED_FIELDS = new Set(["phone", "address", "business_status"]);
  if (!ALLOWED_FIELDS.has(field)) {
    res.status(400).json({ error: "field must be one of phone|address|business_status" });
    return;
  }
  if (!sourceType) {
    res.status(400).json({ error: "source_type required" });
    return;
  }

  let valueRegex: RegExp | null = null;
  if (valueRegexRaw !== undefined) {
    try {
      valueRegex = new RegExp(valueRegexRaw);
    } catch (err: any) {
      res.status(400).json({ error: "value_regex is not a valid RegExp", detail: err?.message });
      return;
    }
  }

  try {
    const db = getDb();
    const row = db
      .prepare("SELECT field_provenance FROM agent_knowledge WHERE agent_id = ?")
      .get(agentId) as { field_provenance?: string | null } | undefined;
    if (!row) {
      res.status(404).json({ error: "agent not found in agent_knowledge" });
      return;
    }

    let provenance: Record<string, unknown> = {};
    if (row.field_provenance) {
      try {
        const parsed = JSON.parse(row.field_provenance);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          provenance = parsed as Record<string, unknown>;
        }
      } catch { /* malformed → start from {} */ }
    }

    const entry = provenance[field];
    // Mirror cross-source-validator's tolerance for legacy single-object
    // shape and the wrapped `{sources:[...]}` shape (some routes emit it).
    let records: any[] = [];
    let wasWrapped = false;
    if (Array.isArray(entry)) {
      records = entry;
    } else if (entry && typeof entry === "object") {
      const e = entry as Record<string, unknown>;
      if (Array.isArray(e.sources)) {
        records = e.sources as any[];
        wasWrapped = true;
      } else {
        // Legacy single record → wrap so the filter operates on the same shape.
        records = [e];
      }
    }

    const kept: any[] = [];
    let removedCount = 0;
    for (const r of records) {
      if (!r || typeof r !== "object") { kept.push(r); continue; }
      const stMatch = typeof r.source_type === "string" && r.source_type === sourceType;
      if (!stMatch) { kept.push(r); continue; }
      if (valueRegex) {
        const v = typeof r.value === "string" ? r.value : "";
        if (!valueRegex.test(v)) { kept.push(r); continue; }
      }
      removedCount++;
    }

    if (removedCount > 0) {
      if (wasWrapped) {
        provenance[field] = { ...((entry as object) ?? {}), sources: kept };
      } else {
        provenance[field] = kept;
      }
      const nowIso = new Date().toISOString();
      db.prepare(
        "UPDATE agent_knowledge SET field_provenance = ?, updated_at = ? WHERE agent_id = ?"
      ).run(JSON.stringify(provenance), nowIso, agentId);
    }

    const remainingSources = kept
      .filter((r) => r && typeof r === "object" && typeof r.source_type === "string")
      .map((r) => r.source_type as string);

    res.json({
      success: true,
      agent_id: agentId,
      field,
      removed_count: removedCount,
      remaining_sources: remainingSources,
    });
  } catch (err: any) {
    res.status(500).json({ error: "cleanup failed", detail: err?.message ?? String(err) });
  }
});

// ─── POST /admin/knowledge/provenance/cleanup ────────────────────────
// Bulk variant of the above — applies the cleanup across ALL agent_knowledge
// rows. Supports `dry_run: true` for a read-only count.
//
// Required to clean up the 7-8 garbage Cookiebot-script-ID phone entries
// from the morning of 2026-05-21 in one shot.
//
// Body shape:
//   { field, source_type, value_regex?, dry_run? }
// Returns: { success, agents_touched, total_removed_count, dry_run? }

router.post("/admin/knowledge/provenance/cleanup", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const body = (req.body ?? {}) as {
    field?: string;
    source_type?: string;
    value_regex?: string;
    dry_run?: boolean;
  };
  const field = typeof body.field === "string" ? body.field.trim() : "";
  const sourceType = typeof body.source_type === "string" ? body.source_type.trim() : "";
  const valueRegexRaw = typeof body.value_regex === "string" ? body.value_regex : undefined;
  const dryRun = body.dry_run === true;

  const ALLOWED_FIELDS = new Set(["phone", "address", "business_status"]);
  if (!ALLOWED_FIELDS.has(field)) {
    res.status(400).json({ error: "field must be one of phone|address|business_status" });
    return;
  }
  if (!sourceType) {
    res.status(400).json({ error: "source_type required" });
    return;
  }

  let valueRegex: RegExp | null = null;
  if (valueRegexRaw !== undefined) {
    try {
      valueRegex = new RegExp(valueRegexRaw);
    } catch (err: any) {
      res.status(400).json({ error: "value_regex is not a valid RegExp", detail: err?.message });
      return;
    }
  }

  try {
    const db = getDb();
    const rows = db
      .prepare("SELECT agent_id, field_provenance FROM agent_knowledge WHERE field_provenance IS NOT NULL AND field_provenance != '' AND field_provenance != '{}'")
      .all() as { agent_id: string; field_provenance: string | null }[];

    let agentsTouched = 0;
    let totalRemoved = 0;
    const nowIso = new Date().toISOString();
    const updateStmt = db.prepare(
      "UPDATE agent_knowledge SET field_provenance = ?, updated_at = ? WHERE agent_id = ?"
    );

    // Wrap writes in a single transaction (no-op when dry_run).
    const tx = db.transaction((pending: { agentId: string; json: string }[]) => {
      for (const p of pending) updateStmt.run(p.json, nowIso, p.agentId);
    });

    const pendingWrites: { agentId: string; json: string }[] = [];

    for (const row of rows) {
      let provenance: Record<string, unknown> = {};
      if (row.field_provenance) {
        try {
          const parsed = JSON.parse(row.field_provenance);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            provenance = parsed as Record<string, unknown>;
          } else {
            continue;
          }
        } catch {
          continue;
        }
      }

      const entry = provenance[field];
      let records: any[] = [];
      let wasWrapped = false;
      if (Array.isArray(entry)) {
        records = entry;
      } else if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        if (Array.isArray(e.sources)) {
          records = e.sources as any[];
          wasWrapped = true;
        } else {
          records = [e];
        }
      } else {
        continue;
      }

      const kept: any[] = [];
      let removedHere = 0;
      for (const r of records) {
        if (!r || typeof r !== "object") { kept.push(r); continue; }
        const stMatch = typeof r.source_type === "string" && r.source_type === sourceType;
        if (!stMatch) { kept.push(r); continue; }
        if (valueRegex) {
          const v = typeof r.value === "string" ? r.value : "";
          if (!valueRegex.test(v)) { kept.push(r); continue; }
        }
        removedHere++;
      }

      if (removedHere > 0) {
        agentsTouched++;
        totalRemoved += removedHere;
        if (wasWrapped) {
          provenance[field] = { ...((entry as object) ?? {}), sources: kept };
        } else {
          provenance[field] = kept;
        }
        if (!dryRun) {
          pendingWrites.push({ agentId: row.agent_id, json: JSON.stringify(provenance) });
        }
      }
    }

    if (!dryRun && pendingWrites.length > 0) {
      tx(pendingWrites);
    }

    res.json({
      success: true,
      agents_touched: agentsTouched,
      total_removed_count: totalRemoved,
      ...(dryRun ? { dry_run: true } : {}),
    });
  } catch (err: any) {
    res.status(500).json({ error: "bulk cleanup failed", detail: err?.message ?? String(err) });
  }
});

// ─── POST /admin/knowledge/provenance/address-sweep ──────────────────
// dev-request 2026-10-01-rfb-adressenormalisering-c1 (AC3). Sweep over stored
// field_provenance.address for RFB rows. The existing provenance/cleanup routes
// match only on source_type + value_regex, have no per-value normalize step and
// write no audit rows, so this is a separate route following the same pattern.
//
// Lists (a) values that are DATES read as an address (looksLikeDateText on the
// pre-postcode text) and (b) values whose leading label / own-name / company-
// form noise is stripped by the new comparison preprocessing (stripAddressLeadingNoise).
// DRY RUN BY DEFAULT: nothing is written unless body.apply === true.
// Apply removes (a), replaces (b) with the stripped value, and writes ONE
// agent_knowledge_audit row per change holding the before-value (rollback).
//
// Body: { apply?: boolean, agentIds?: string[], source_type?: string }
// Auth: X-Admin-Key. Returns 200 { success, dry_run, date_count, normalize_count, changes[] }.

router.post("/admin/knowledge/provenance/address-sweep", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const body = (req.body ?? {}) as { apply?: unknown; agentIds?: unknown; source_type?: unknown };
  const apply = body.apply === true;
  const sourceType = typeof body.source_type === "string" ? body.source_type.trim() : "";
  const agentIdFilter = Array.isArray(body.agentIds)
    ? new Set((body.agentIds as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()))
    : null;

  try {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT k.agent_id AS agent_id, a.name AS name, k.field_provenance AS field_provenance
           FROM agent_knowledge k
           JOIN agents a ON a.id = k.agent_id
          WHERE k.field_provenance IS NOT NULL AND k.field_provenance != '' AND k.field_provenance != '{}'`
      )
      .all() as { agent_id: string; name: string | null; field_provenance: string | null }[];

    type Change = {
      agent_id: string;
      name: string | null;
      kind: "date" | "normalize";
      source_type: string | null;
      before: string;
      after: string | null;
    };
    const changes: Change[] = [];
    const pending: { agentId: string; json: string; changes: Change[] }[] = [];

    for (const row of rows) {
      if (agentIdFilter && !agentIdFilter.has(row.agent_id)) continue;
      let provenance: Record<string, unknown>;
      try {
        const parsed = JSON.parse(row.field_provenance ?? "");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        provenance = parsed as Record<string, unknown>;
      } catch { continue; }

      const entry = provenance.address;
      let records: any[] = [];
      let wasWrapped = false;
      if (Array.isArray(entry)) {
        records = entry;
      } else if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        if (Array.isArray(e.sources)) { records = e.sources as any[]; wasWrapped = true; }
        else records = [e];
      } else {
        continue;
      }

      const kept: any[] = [];
      const rowChanges: Change[] = [];
      for (const r of records) {
        if (!r || typeof r !== "object" || typeof r.value !== "string" || r.value.trim() === "") { kept.push(r); continue; }
        if (sourceType && r.source_type !== sourceType) { kept.push(r); continue; }
        const value: string = r.value;
        const stype = typeof r.source_type === "string" ? r.source_type : null;
        const firstSeg = value.split(",")[0] ?? value;
        if (looksLikeDateText(firstSeg)) {
          rowChanges.push({ agent_id: row.agent_id, name: row.name, kind: "date", source_type: stype, before: value, after: null });
          continue; // removed
        }
        const stripped = stripAddressLeadingNoise(value, row.name);
        if (stripped !== value.trim()) {
          rowChanges.push({ agent_id: row.agent_id, name: row.name, kind: "normalize", source_type: stype, before: value, after: stripped });
          kept.push({ ...r, value: stripped });
          continue;
        }
        kept.push(r);
      }

      if (rowChanges.length > 0) {
        changes.push(...rowChanges);
        provenance.address = wasWrapped ? { ...((entry as object) ?? {}), sources: kept } : kept;
        pending.push({ agentId: row.agent_id, json: JSON.stringify(provenance), changes: rowChanges });
      }
    }

    if (apply && pending.length > 0) {
      const nowIso = new Date().toISOString();
      const updateStmt = db.prepare("UPDATE agent_knowledge SET field_provenance = ?, updated_at = ? WHERE agent_id = ?");
      const auditStmt = db.prepare(
        `INSERT INTO agent_knowledge_audit
           (id, agent_id, field_name, old_value, new_value, changed_by, changed_by_email, changed_at, notes)
         VALUES (?, ?, 'field_provenance.address', ?, ?, 'admin', NULL, datetime('now'), ?)`
      );
      const tx = db.transaction((batch: typeof pending) => {
        for (const p of batch) {
          updateStmt.run(p.json, nowIso, p.agentId);
          for (const c of p.changes) {
            auditStmt.run(
              randomUUID(),
              p.agentId,
              c.before,
              c.after,
              `address-sweep (dev-request 2026-10-01-rfb-adressenormalisering-c1) kind=${c.kind} source_type=${c.source_type ?? "?"}`,
            );
          }
        }
      });
      tx(pending);
    }

    res.json({
      success: true,
      dry_run: !apply,
      agents_touched: pending.length,
      date_count: changes.filter((c) => c.kind === "date").length,
      normalize_count: changes.filter((c) => c.kind === "normalize").length,
      changes,
    });
  } catch (err: any) {
    res.status(500).json({ error: "address sweep failed", detail: err?.message ?? String(err) });
  }
});

// ─── GET /admin/knowledge/:agentId/field-provenance ──────────────────
// Returns the parsed field_provenance JSON for an agent plus a
// sources_summary slice that mirrors cross-source-validator's
// `sources_used` for each known field. Built so the supervisor can
// externally verify that PR-82's google_places provenance merge
// actually landed (the public knowledge endpoint doesn't expose this).
//
// Auth: X-Admin-Key.
// Returns: 200 { success, agent_id, field_provenance, sources_summary }
// Errors: 403 / 404 / 503 — same idiom as the cleanup endpoints.

router.get("/admin/knowledge/:agentId/field-provenance", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }

  const agentId = String(req.params.agentId || "").trim();
  if (!agentId) {
    res.status(400).json({ error: "agentId required in path" });
    return;
  }

  try {
    const db = getDb();
    const row = db
      .prepare("SELECT field_provenance FROM agent_knowledge WHERE agent_id = ?")
      .get(agentId) as { field_provenance?: string | null } | undefined;
    if (!row) {
      res.status(404).json({ error: "agent not found in agent_knowledge" });
      return;
    }

    let fieldProvenance: Record<string, unknown> = {};
    if (row.field_provenance) {
      try {
        const parsed = JSON.parse(row.field_provenance);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          fieldProvenance = parsed as Record<string, unknown>;
        }
      } catch { /* malformed → empty */ }
    }

    const FIELDS: FieldName[] = ["address", "phone", "business_status"];
    const sourcesSummary: Record<string, string[]> = {};
    for (const f of FIELDS) {
      // crossSourceAgreement already handles legacy/array/missing shapes.
      const result = crossSourceAgreement(fieldProvenance as any, f);
      sourcesSummary[f] = result.sources_used;
    }

    res.json({
      success: true,
      agent_id: agentId,
      field_provenance: fieldProvenance,
      sources_summary: sourcesSummary,
    });
  } catch (err: any) {
    res.status(500).json({ error: "field-provenance read failed", detail: err?.message ?? String(err) });
  }
});

// ─── GET /api/marketplace/admin/agents/dump ──────────────────
// (mounted here at "/admin/agents/dump" because marketplaceRoutes itself is
// mounted at "/api/marketplace" in src/index.ts — the real, callable path is
// the full "/api/marketplace/admin/agents/dump", not a bare "/admin/agents/dump".)
// Returns all active agents with contact info for outreach tooling.
// Fields: id, name, city, email, website, contacted_at (derived from
// crm_messages.sent_at, NULL if no outbound CRM message), is_claimed.
// Protected by x-admin-key. Recommended by e15 marketing run 2026-04-30.
//
// HISTORY: Original commit a6e583a3 referenced a.contacted_at as if it
// were a column on agents; that column does not exist and the endpoint
// returned 500.  This rewrite derives contacted_at from CRM and makes
// the ?uncontacted filter actually work.
router.get("/admin/agents/dump", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }
  try {
    const db = getDb();
    const hasEmail = req.query.hasEmail === "true";
    const uncontacted = req.query.uncontacted === "true";

    // contacted_at = MAX(crm_messages.sent_at) for any outbound msg
    // sent to a crm_contact whose email matches a.contact_email.
    // crm_messages → crm_threads.contact_id → crm_contacts.id (no
    // contact_id on messages directly).  direction enum is 'in'/'out'.
    //
    // PERF (dev-request 2026-10-02-prod-event-loop-stall-profilering-b): this
    // used to be a correlated subquery per agent row with LOWER() on both
    // sides of the email join, which defeats every index and blocked the event
    // loop for 5–8 s per call in prod (event-loop monitor, 2026-10-03). The
    // outbound-sent map is now built in ONE grouped pass and joined in JS;
    // result shape and values are unchanged.
    const contactedByEmail = new Map<string, string>();
    const sentRows = db.prepare(`
      SELECT LOWER(c.email) AS email, MAX(m.sent_at) AS contacted_at
      FROM crm_messages m
      JOIN crm_threads t ON t.id = m.thread_id
      JOIN crm_contacts c ON c.id = t.contact_id
      WHERE m.direction = 'out' AND c.email IS NOT NULL
      GROUP BY LOWER(c.email)
    `).all() as Array<{ email: string; contacted_at: string | null }>;
    for (const r of sentRows) {
      if (r.contacted_at != null) contactedByEmail.set(r.email, r.contacted_at);
    }
    // Slettefrist slice A: outbound messages the 24-month retention job
    // deleted are kept as crm_contacts.retention_last_outbound_at — the newer
    // of the two is the same MAX(sent_at) as before the cleanup.
    if (hasContactRetentionMarkers(db)) {
      const retainedRows = db.prepare(`
        SELECT LOWER(email) AS email, MAX(retention_last_outbound_at) AS contacted_at
        FROM crm_contacts
        WHERE retention_last_outbound_at IS NOT NULL AND email IS NOT NULL
        GROUP BY LOWER(email)
      `).all() as Array<{ email: string; contacted_at: string | null }>;
      for (const r of retainedRows) {
        if (r.contacted_at == null) continue;
        const live = contactedByEmail.get(r.email);
        if (live === undefined || r.contacted_at > live) contactedByEmail.set(r.email, r.contacted_at);
      }
    }

    let sql = `
      SELECT a.id, a.name, a.city, a.contact_email as email, a.url as website,
             CASE WHEN ac.id IS NOT NULL THEN 1 ELSE 0 END as is_claimed
      FROM agents a
      LEFT JOIN agent_claims ac ON ac.agent_id = a.id AND ac.status = 'verified'
      WHERE a.is_active = 1
    `;
    if (hasEmail) sql += " AND a.contact_email IS NOT NULL AND a.contact_email != ''";
    sql += " ORDER BY a.city, a.name";

    let rows = (db.prepare(sql).all() as any[]).map((r) => ({
      id: r.id,
      name: r.name,
      city: r.city,
      email: r.email,
      website: r.website,
      contacted_at: r.email ? (contactedByEmail.get(String(r.email).replace(/[A-Z]/g, (ch) => ch.toLowerCase())) /* ASCII-only, matches SQLite LOWER() */ ?? null) : null,
      is_claimed: r.is_claimed,
    }));
    if (uncontacted) {
      rows = rows.filter((r) => r.contacted_at == null);
    }
    res.json({ success: true, count: rows.length, agents: rows });
  } catch (err: any) {
    res.status(500).json({ error: "Dump failed", detail: err.message });
  }
});

// ─── GET /admin/agents/recently-enriched ────────────────────────────
// Slice 5 of dev-request 2026-07-13-enrichment-metode-maldrevet-evidens:
// the platform-verifier's weekly spot-check needs a random sample of
// recently-enriched agents to re-fetch their live homepages and check
// each written field against field_provenance's cited source_url/snippet.
// This endpoint ONLY serves the sample — the spot-check logic itself
// (fetch + compare + escalate/pause) lives in a separate SKILL, not here.
// The per-field fetch+compare step that SKILL calls out to is
// POST /admin/field-spot-check (admin-field-spot-check.ts, dev-request
// 2026-09-22-telefon-css-js-identifikator-falske-positiver point 2 fix-up) —
// a thin wrapper around computeFieldSpotCheck() (src/agents/lokal-agent-
// verifier.ts).
//
// Query params:
//   ?since=<ISO-8601>  — default: 7 days before now (also the fallback
//                        for an unparseable value, so a bad query never
//                        500s or silently returns everything)
//   ?limit=<int>       — default 20 (was 10 until dev-request
//                        2026-11-30-stikkproeve-leser-kildesiden-og-pause-paa-
//                        ferske-skrivinger B2), clamped to [1, 50]
//   ?with_fields=1     — only agents whose agent_knowledge row carries at
//                        least one checkable value (phone, address or about
//                        non-empty). Off by default (unchanged contract).
//                        Dev-request 2026-10-06-kvalitetsmaling-stikkprove-og-wcr
//                        slice 2: W41/W42 spot-checks sampled enriched-but-empty
//                        rows and got checked=0.
//                        Since dev-request 2026-11-30-stikkproeve-leser-
//                        kildesiden-og-pause-paa-ferske-skrivinger B1 (this is
//                        the spot-check's mode — the platform-verifier is the
//                        caller that sends it): the window sample is further
//                        drawn only among agents where at least one checkable
//                        field is FRESH, i.e. the provenance record for its
//                        stored value is dated (fetched_at) at or after `since`.
//                        A recent last_enriched_at alone no longer qualifies.
//                        The include_stored top-up is not filtered this way.
//
// Every returned agent (any mode) carries the additive `field_freshness`:
//   { [phone|address|about]: { freshness: "fresh" | "stock",
//                               source_date, source_url } }
// for each checkable field with a non-blank stored value. "fresh" = the
// provenance record for the stored value (same pick as the field spot-check's
// source: latestFieldSourceRecord) is dated inside the window; "stock" =
// older, undated, or no provenance. All other response fields are unchanged.
//   ?include_stored=1  — top up the sample from content already stored when
//                        the window yields fewer than `limit` rows (dev-request
//                        slice c, 2026-11-20: a write pause empties the window
//                        and blinds the spot-check that should judge it).
//                        Window rows come first, exactly as without the param;
//                        the remainder is random agents enriched at ANY time
//                        (last_enriched_at NOT NULL), is_active = 1, and ALWAYS
//                        with a checkable field (the with_fields rule), no
//                        duplicates. Only with this param: each agent carries
//                        `sample_source: "recent" | "stored"` and the response
//                        carries `sample_source_counts: { recent, stored }`.
//                        Off by default (response unchanged).
//
// Random-sampled (ORDER BY RANDOM()) rather than deterministic — the
// point is a spot-check, not the same agents every run.
//
// Auth: X-Admin-Key (same pattern as /admin/agents/dump above).
// Returns: 200 { success, count, agents: [{ id, name, website, location_city,
//   last_enriched_at, field_provenance, field_freshness }] }
router.get("/admin/agents/recently-enriched", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ error: "Admin not configured" }); return; }
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }
  try {
    const db = getDb();

    const DEFAULT_SINCE_DAYS = 7;
    let since = new Date(Date.now() - DEFAULT_SINCE_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const sinceParam = req.query.since;
    if (typeof sinceParam === "string" && sinceParam.trim()) {
      const parsed = new Date(sinceParam);
      if (!isNaN(parsed.getTime())) {
        since = parsed.toISOString();
      }
    }

    const DEFAULT_SAMPLE_LIMIT = 20;
    let limit = parseInt((req.query.limit as string) || String(DEFAULT_SAMPLE_LIMIT), 10);
    if (!Number.isFinite(limit)) limit = DEFAULT_SAMPLE_LIMIT;
    limit = Math.min(50, Math.max(1, limit));
    const sinceMs = Date.parse(since);

    const withFields = req.query.with_fields === "1";
    const checkableFieldsSql = `AND (COALESCE(TRIM(k.phone), '') <> '' OR COALESCE(TRIM(k.address), '') <> '' OR COALESCE(TRIM(k.about), '') <> '')`;
    const fieldsClause = withFields ? checkableFieldsSql : "";
    const includeStored = wantsStoredTopUp(req.query.include_stored);

    // with_fields=1 (spot-check mode): the fresh-field filter runs in JS on
    // the parsed provenance, so every window row is read (random order) and
    // the first `limit` eligible ones kept. Without it: SQL LIMIT as before.
    const windowRows = db.prepare(`
      SELECT a.id as id, a.name as name, a.url as website,
             a.city as location_city,
             k.last_enriched_at as last_enriched_at, k.field_provenance as field_provenance,
             k.phone as phone, k.address as address, k.about as about
      FROM agents a
      JOIN agent_knowledge k ON k.agent_id = a.id
      WHERE k.last_enriched_at >= ? AND a.is_active = 1 ${fieldsClause}
      ORDER BY RANDOM()
      ${withFields ? "" : "LIMIT ?"}
    `).all(...(withFields ? [since] : [since, limit])) as any[];

    const parseProv = (raw: unknown): Record<string, unknown> => {
      if (typeof raw === "string" && raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed;
          }
        } catch { /* malformed → empty */ }
      }
      return {};
    };
    const freshnessOf = (r: any) =>
      computeFieldFreshness(parseProv(r.field_provenance), { phone: r.phone, address: r.address, about: r.about }, sinceMs);

    const rows = withFields
      ? windowRows.filter((r) => hasFreshField(freshnessOf(r))).slice(0, limit)
      : windowRows;

    const toAgent = (r: any) => {
      const fieldProvenance = parseProv(r.field_provenance);
      return {
        id: r.id,
        name: r.name,
        website: r.website,
        // location_city: additive (dev-request 2026-07-27-kvalitetsporter-
        // uten-signal, slice A). The v3-b0 quality harness needs a city to
        // gate its Brreg match ("is this Brreg hit really THIS producer?").
        // It used to get one from the outreach-pool rows it sampled — but
        // that pool has been stuck at 2 agents for three weeks, which is
        // exactly why the harness could only ever compute wrong_contact_rate
        // over n=2. Moving its sample here removes the starvation; carrying
        // the city along keeps the match gate as strict as it was.
        location_city: r.location_city ?? null,
        last_enriched_at: r.last_enriched_at,
        field_provenance: fieldProvenance,
        // Additive (dev-request 2026-11-30-stikkproeve-leser-kildesiden-og-
        // pause-paa-ferske-skrivinger B1): fresh/stock per checkable field.
        field_freshness: freshnessOf(r),
      };
    };

    const agents = rows.map(toAgent);

    if (!includeStored) {
      res.json({ success: true, count: agents.length, agents });
      return;
    }

    // include_stored=1: top up from stored content. Same filters as the window
    // query except the `since` bound — and the checkable-fields rule is always
    // on, since a stored row with nothing to check would only re-create the
    // checked=0 this top-up exists to remove.
    let storedAgents: ReturnType<typeof toAgent>[] = [];
    const remaining = limit - agents.length;
    if (remaining > 0) {
      const exclude = notInClause("a.id", agents.map((a) => String(a.id)));
      const storedRows = db.prepare(`
        SELECT a.id as id, a.name as name, a.url as website,
               a.city as location_city,
               k.last_enriched_at as last_enriched_at, k.field_provenance as field_provenance,
               k.phone as phone, k.address as address, k.about as about
        FROM agents a
        JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE k.last_enriched_at IS NOT NULL AND a.is_active = 1 ${checkableFieldsSql} ${exclude.sql}
        ORDER BY RANDOM()
        LIMIT ?
      `).all(...exclude.params, remaining) as any[];
      storedAgents = storedRows.map(toAgent);
    }
    const merged = mergeSample(agents, storedAgents, limit);
    res.json({
      success: true,
      count: merged.rows.length,
      agents: merged.rows,
      sample_source_counts: merged.counts,
    });
  } catch (err: any) {
    res.status(500).json({ error: "recently-enriched fetch failed", detail: err?.message ?? String(err) });
  }
});

// ─── Phase 5.11 A2.5: Public umbrella + affiliations discovery API ───
// Read-only endpoints (no admin-key required) that surface the Phase 5.11
// data model to A2A clients, AI search agents (Perplexity/ChatGPT/Claude),
// and our own MCP server. They mirror what crawlers can extract from the
// HTML profile pages (memberOf/member JSON-LD) but in machine-friendly form.
//
// Endpoints:
//   GET /umbrellas                 — list umbrella agents (filterable by type)
//   GET /umbrellas/:id/members     — list producers in an umbrella's network
//   GET /producers/:id/affiliations — list umbrellas a producer belongs to

router.get("/umbrellas", (req: Request, res: Response) => {
  try {
    const umbrellaType = typeof req.query.umbrella_type === "string" ? req.query.umbrella_type : null;
    const limit = Math.min(parseInt((req.query.limit as string) || "100", 10) || 100, 500);

    const db = getDb();
    const wheres: string[] = ["umbrella_type IS NOT NULL", "is_active = 1"];
    // PR-94: exclude unreviewed bm_venue placeholders from public umbrella
    // listings. Confirmed bm_venues already have is_active=1 set during
    // confirm, but the additional review-status filter is defensive.
    wheres.push("(umbrella_type != \'bm_venue\' OR agent_review_status = \'confirmed\')");
    const params: any[] = [];
    if (umbrellaType) { wheres.push("REPLACE(umbrella_type, 'bm_venue', 'venue') = ?"); params.push(shownUmbrellaType(umbrellaType)); }
    params.push(limit);

    const rows = db.prepare(`
      SELECT
        id, name, description, umbrella_type, parent_umbrella_id,
        umbrella_member_count, city,
        trust_score, is_verified
      FROM agents
      WHERE ${wheres.join(" AND ")}
      ORDER BY trust_score DESC, name ASC
      LIMIT ?
    `).all(...params) as any[];

    const umbrellas = rows.map(r => {
      let description = publicAgentText(r.id, readableProse(r.description as string | null));
      if (description && isJunkDescription(description)) {
        console.log(`[description-guard] suppressed junk description (GET /umbrellas) for ${r.id} (${r.name})`);
        description = "";
      }
      return {
        id: r.id,
        name: r.name,
        description,
        umbrella_type: shownUmbrellaType(r.umbrella_type),
        parent_umbrella_id: r.parent_umbrella_id,
        member_count: r.umbrella_member_count || 0,
        city: r.city,
        slug: slugify(r.name),
        profile_url: `${getBaseUrl(req)}/produsent/${slugify(r.name)}`,
        card_url: `${getBaseUrl(req)}/api/marketplace/agents/${r.id}/card`,
        trust_score: r.trust_score,
        is_verified: r.is_verified === 1,
      };
    });

    res.json({ success: true, count: umbrellas.length, umbrellas });
  } catch (err: any) {
    console.error("[/umbrellas] Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});

router.get("/umbrellas/:id/members", (req: Request, res: Response) => {
  const umbrellaId = req.params.id as string;
  try {
    const limit = Math.min(parseInt((req.query.limit as string) || "100", 10) || 100, 500);
    const status = typeof req.query.status === "string" ? req.query.status : "active";

    const db = getDb();
    const umbrella = db.prepare(
      "SELECT id, name, umbrella_type FROM agents WHERE id = ? AND umbrella_type IS NOT NULL AND is_active = 1"
    ).get(umbrellaId) as any;
    if (!umbrella) {
      res.status(404).json({ success: false, error: "Umbrella ikke funnet" });
      return;
    }

    if (!["pending_confirmation", "active", "historical", "rejected", "all"].includes(status)) {
      res.status(400).json({ success: false, error: "Invalid status filter" });
      return;
    }

    // Shared public-listability predicate on the member side (dev-request
    // 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt).
    const wheres: string[] = ["aff.umbrella_id = ?", "p.is_active = 1", publicListableSql("p")];
    const params: any[] = [umbrellaId];
    if (status !== "all") { wheres.push("aff.status = ?"); params.push(status); }
    params.push(limit);

    const rows = db.prepare(`
      SELECT
        p.id, p.name, p.city, p.trust_score, p.is_verified, p.role, p.umbrella_type AS member_umbrella_type,
        aff.id AS affiliation_id, aff.status, aff.labels, aff.joined_at
      FROM agent_affiliations aff
      INNER JOIN agents p ON p.id = aff.producer_id
      WHERE ${wheres.join(" AND ")}
      ORDER BY p.trust_score DESC, p.name ASC
      LIMIT ?
    `).all(...params) as any[];

    const members = rows.map(r => ({
      id: r.id,
      name: r.name,
      city: r.city,
      slug: slugify(r.name),
      ...(failsProducerRoleGate(r.role, !!r.member_umbrella_type)
        ? {}
        : { profile_url: `${getBaseUrl(req)}/produsent/${slugify(r.name)}` }),
      card_url: `${getBaseUrl(req)}/api/marketplace/agents/${r.id}/card`,
      trust_score: r.trust_score,
      is_verified: r.is_verified === 1,
      affiliation: {
        id: r.affiliation_id,
        status: r.status,
        labels: r.labels ? (() => { try { return JSON.parse(r.labels); } catch { return []; } })() : [],
        joined_at: r.joined_at,
      },
    }));

    res.json({
      success: true,
      count: members.length,
      umbrella: { id: umbrella.id, name: umbrella.name, umbrella_type: shownUmbrellaType(umbrella.umbrella_type) },
      members,
    });
  } catch (err: any) {
    console.error("[/umbrellas/:id/members] Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});

router.get("/producers/:id/affiliations", (req: Request, res: Response) => {
  const producerId = req.params.id as string;
  try {
    const status = typeof req.query.status === "string" ? req.query.status : "active";
    const db = getDb();

    const producer = db.prepare(
      "SELECT id, name, umbrella_type, debio_verified FROM agents WHERE id = ? AND is_active = 1"
    ).get(producerId) as any;
    if (!producer) {
      res.status(404).json({ success: false, error: "Produsent ikke funnet" });
      return;
    }
    if (producer.umbrella_type) {
      res.status(400).json({
        success: false,
        error: "Agent er en paraply, ikke en produsent. Bruk /umbrellas/:id/members.",
      });
      return;
    }

    if (!["pending_confirmation", "active", "historical", "rejected", "all"].includes(status)) {
      res.status(400).json({ success: false, error: "Invalid status filter" });
      return;
    }

    const wheres: string[] = ["aff.producer_id = ?", "u.is_active = 1"];
    const params: any[] = [producerId];
    if (status !== "all") { wheres.push("aff.status = ?"); params.push(status); }

    const rows = db.prepare(`
      SELECT
        u.id, u.name, u.umbrella_type, u.parent_umbrella_id,
        aff.id AS affiliation_id, aff.status, aff.labels, aff.joined_at
      FROM agent_affiliations aff
      INNER JOIN agents u ON u.id = aff.umbrella_id
      WHERE ${wheres.join(" AND ")}
      ORDER BY u.name ASC
    `).all(...params) as any[];

    // Økologi S0 fix-up (review B2): no certification / organic umbrella
    // without a valid Debio status (organic-claims.ts).
    const shownRows = isDebioVerifiedValue(producer.debio_verified) ? rows : rows.filter((r) => !isOrganicClaimUmbrella(r));
    const affiliations = shownRows.map(r => ({
      umbrella: {
        id: r.id,
        name: r.name,
        umbrella_type: shownUmbrellaType(r.umbrella_type),
        parent_umbrella_id: r.parent_umbrella_id,
        slug: slugify(r.name),
        profile_url: `${getBaseUrl(req)}/produsent/${slugify(r.name)}`,
      },
      affiliation: {
        id: r.affiliation_id,
        status: r.status,
        labels: r.labels ? (() => { try { return JSON.parse(r.labels); } catch { return []; } })() : [],
        joined_at: r.joined_at,
      },
    }));

    res.json({
      success: true,
      count: affiliations.length,
      producer: { id: producer.id, name: producer.name },
      affiliations,
    });
  } catch (err: any) {
    console.error("[/producers/:id/affiliations] Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});


// ─── Salgskanal (sales-channel) public discovery API ───────────────
// dev-request 2026-07-06-rfb-salgskanal-kategorier, public-facing slice
// (work item 5 — AI-discovery surface). Machine-readable counterpart to the
// /kategori/* SSR pages: lets an AI agent enumerate the sales-channel
// categories and fetch the auto-derived member list per category. Public,
// no auth — same posture as /umbrellas.
//
//   GET /api/marketplace/salgskanal        — categories + live member counts
//   GET /api/marketplace/salgskanal/:slug  — members of one category
//
// Membership is joined against the active-producer set so the counts match
// what the public pages render (a tagged-but-deactivated producer is excluded).

function loadSalgskanalMembership(): Map<SalgskanalCategorySlug, any[]> {
  const byCategory = new Map<SalgskanalCategorySlug, any[]>();
  for (const slug of SALGSKANAL_CATEGORY_SLUGS) byCategory.set(slug, []);
  const agents = marketplaceRegistry.getActiveAgents();
  const byId = new Map<string, any>(agents.map((a: any) => [a.id, a]));
  const rows = getDb()
    .prepare("SELECT agent_id, category_slug, evidence_snippet FROM agent_salgskanal")
    .all() as Array<{ agent_id: string; category_slug: string; evidence_snippet: string | null }>;
  for (const r of rows) {
    if (!(SALGSKANAL_CATEGORY_SLUGS as string[]).includes(r.category_slug)) continue;
    const a = byId.get(r.agent_id);
    if (!a) continue;
    byCategory.get(r.category_slug as SalgskanalCategorySlug)!.push({ agent: a, evidence: r.evidence_snippet });
  }
  for (const slug of SALGSKANAL_CATEGORY_SLUGS) {
    byCategory.get(slug)!.sort((x, y) => {
      if (x.agent.isVerified && !y.agent.isVerified) return -1;
      if (!x.agent.isVerified && y.agent.isVerified) return 1;
      return (y.agent.trustScore || 0) - (x.agent.trustScore || 0);
    });
  }
  return byCategory;
}

router.get("/salgskanal", (req: Request, res: Response) => {
  try {
    const byCategory = loadSalgskanalMembership();
    const categories = SALGSKANAL_CATEGORY_SLUGS
      .map((slug) => ({
        slug,
        name: SALGSKANAL_CATEGORY_NAMES[slug],
        count: byCategory.get(slug)!.length,
        page_url: `${getBaseUrl(req)}/kategori/${slug}`,
        members_url: `${getBaseUrl(req)}/api/marketplace/salgskanal/${slug}`,
      }))
      .sort((a, b) => b.count - a.count);
    res.json({ success: true, count: categories.length, categories });
  } catch (err: any) {
    console.error("[/salgskanal] Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});

router.get("/salgskanal/:slug", (req: Request, res: Response) => {
  const slug = String(req.params.slug || "").toLowerCase();
  if (!(SALGSKANAL_CATEGORY_SLUGS as string[]).includes(slug)) {
    res.status(404).json({
      success: false,
      error: "Ukjent salgskanal-kategori",
      valid_slugs: SALGSKANAL_CATEGORY_SLUGS,
    });
    return;
  }
  try {
    const typedSlug = slug as SalgskanalCategorySlug;
    const members = loadSalgskanalMembership().get(typedSlug)!;
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? "100"), 10) || 100));
    res.json({
      success: true,
      slug: typedSlug,
      name: SALGSKANAL_CATEGORY_NAMES[typedSlug],
      page_url: `${getBaseUrl(req)}/kategori/${typedSlug}`,
      count: members.length,
      producers: members.slice(0, limit).map(({ agent: a, evidence }) => ({
        id: a.id,
        name: a.name,
        city: a.city || a.location?.city || null,
        categories: a.categories || [],
        trustScore: a.trustScore ?? null,
        isVerified: !!a.isVerified,
        ...(failsProducerRoleGate((a as any).role, false)
          ? {}
          : { profile_url: `${getBaseUrl(req)}/produsent/${slugify(a.name)}` }),
        card_url: `${getBaseUrl(req)}/api/marketplace/agents/${a.id}/card`,
        evidence: evidence || null,
      })),
    });
  } catch (err: any) {
    console.error("[/salgskanal/:slug] Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});

// ─── Phase 5.11 A3: Umbrella agents + affiliations admin endpoints ──
// All endpoints below are gated by X-Admin-Key. They power the Phase 5.11
// data model introduced in A1 (umbrella_type, agent_affiliations) and
// rendered conditionally in A2 (producer "Tilknytninger" card, umbrella
// stub template, JSON-LD memberOf/member/subOrganization).
//
// Endpoints:
//   POST   /admin/umbrellas                  — create a new umbrella agent
//   PATCH  /admin/agents/:id/umbrella-meta   — edit umbrella-specific fields
//   GET    /admin/affiliations               — list affiliations (filterable)
//   POST   /admin/affiliations               — create/upsert producer↔umbrella link
//   PATCH  /admin/affiliations/:id           — update status/labels/notes
//
// All state changes log to interactionLogger so audit trail is preserved.

// ─── helper: list of valid umbrella_type values ─────────────────────
const UMBRELLA_TYPES = new Set([
  "market_network",   // Bondens marked, REKO
  "venue",            // Mathallen Oslo
  "industry_org",     // Hanen
  "certification",    // Debio
  "cooperative",      // Norsk Gardsmat
]);

// ─── POST /admin/umbrellas — create a new umbrella agent ────────────
router.post("/admin/umbrellas", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  try {
    const body = req.body || {};
    // Decoded before the checks below, which then judge the stored text.
    const name = typeof body.name === "string" ? storableName(body.name.trim()) : "";
    const umbrellaType = typeof body.umbrella_type === "string" ? body.umbrella_type.trim() : "";
    const description = typeof body.description === "string" ? storableProse(body.description.trim()) : "";
    const contactEmail = typeof body.contact_email === "string" ? body.contact_email.trim() : "";
    const url = typeof body.url === "string" ? body.url.trim() : "";
    const city = typeof body.city === "string" ? body.city.trim() : null;
    const parentUmbrellaId = typeof body.parent_umbrella_id === "string" ? body.parent_umbrella_id.trim() : null;

    if (!name || name.length < 1 || name.length > 200) {
      res.status(400).json({ success: false, error: "name required (1-200 chars)" });
      return;
    }
    if (!UMBRELLA_TYPES.has(umbrellaType)) {
      res.status(400).json({ success: false, error: `umbrella_type must be one of: ${Array.from(UMBRELLA_TYPES).join(", ")}` });
      return;
    }
    // dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding
    // (round-3 repo-wide re-search finding): this INSERTs straight into the
    // SAME `agents.description` column the rest of this dev-request gates —
    // found unguarded, distinct from the three PUT/PATCH /agents/:id and
    // /agents/:id/description sites already covered above. `description`
    // is already coerced to "" for any non-string body value, so there is
    // no NOT NULL-crash case here to guard separately (unlike the
    // umbrella-meta PATCH sibling below); only the content check is needed.
    if (description && looksLikeCodeArtifact(description)) {
      res.status(400).json({ success: false, error: "description contains code/script artifacts — rejected" });
      return;
    }

    const db = getDb();

    // Verify parent_umbrella_id exists + IS an umbrella (no circular nesting allowed)
    if (parentUmbrellaId) {
      const parent = db.prepare("SELECT umbrella_type FROM agents WHERE id = ?").get(parentUmbrellaId) as any;
      if (!parent) {
        res.status(400).json({ success: false, error: `parent_umbrella_id ${parentUmbrellaId} not found` });
        return;
      }
      if (!parent.umbrella_type) {
        res.status(400).json({ success: false, error: `parent_umbrella_id ${parentUmbrellaId} is not an umbrella agent` });
        return;
      }
    }

    // Reject duplicate name within the same umbrella_type (case-insensitive)
    const existing = db.prepare(
      "SELECT id FROM agents WHERE LOWER(name) = LOWER(?) AND umbrella_type IS NOT NULL"
    ).get(name) as any;
    if (existing) {
      res.status(409).json({ success: false, error: "Umbrella with this name already exists", existing_id: existing.id });
      return;
    }

    // Generate id + api-key (umbrellas don't expose an external API but the
    // agents table still requires a key — same column constraints as producer agents)
    const id = require("crypto").randomUUID();
    const apiKey = `umb_${require("crypto").randomBytes(24).toString("hex")}`;

    const stmt = db.prepare(`
      INSERT INTO agents (
        id, name, description, provider, contact_email, url,
        role, api_key,
        city, is_active, is_verified, trust_score,
        umbrella_type, parent_umbrella_id, umbrella_member_count
      ) VALUES (
        ?, ?, ?, 'umbrella-admin', ?, ?,
        'producer', ?,
        ?, 1, 1, 0.9,
        ?, ?, 0
      )
    `);
    stmt.run(
      id, name, description, contactEmail, url,
      apiKey,
      city,
      umbrellaType, parentUmbrellaId
    );

    interactionLogger.log("umbrella_created", {
      agentId: id,
      metadata: { name, umbrella_type: umbrellaType, parent_umbrella_id: parentUmbrellaId, source: "admin" },
      ipAddress: req.ip,
    });

    res.status(201).json({
      success: true,
      message: "Umbrella agent created",
      data: {
        id,
        name,
        umbrella_type: umbrellaType,
        parent_umbrella_id: parentUmbrellaId,
        slug: slugify(name),
        profile_url: `${getBaseUrl(req)}/produsent/${slugify(name)}`,
        api_key: apiKey,
      },
    });
  } catch (err: any) {
    console.error("[admin/umbrellas] Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});

// ─── PATCH /admin/agents/:id/umbrella-meta — edit umbrella fields ───
// Allows editing umbrella-specific columns without going through the
// producer-oriented /admin/agents/:id endpoint. Only operates on rows
// where umbrella_type IS NOT NULL (refuses to silently convert a producer
// into an umbrella via this endpoint — use POST /admin/umbrellas for that).
router.patch("/admin/agents/:id/umbrella-meta", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  const agentId = req.params.id as string;
  const body = req.body || {};

  // Allow-list — refuses any unexpected field
  const ALLOWED = new Set([
    "umbrella_type", "parent_umbrella_id", "umbrella_member_count",
    "umbrella_scrape_config", "umbrella_venues",
    "name", "description",
  ]);
  for (const key of Object.keys(body)) {
    if (!ALLOWED.has(key)) {
      res.status(400).json({ success: false, error: `Felt ikke tillatt: ${key}` });
      return;
    }
  }
  if (Object.keys(body).length === 0) {
    res.status(400).json({ success: false, error: "Trenger minst ett av: " + Array.from(ALLOWED).join(", ") });
    return;
  }

  try {
    const db = getDb();
    const existing = db.prepare("SELECT id, name, umbrella_type FROM agents WHERE id = ?").get(agentId) as any;
    if (!existing) {
      res.status(404).json({ success: false, error: "Agent not found" });
      return;
    }
    if (!existing.umbrella_type) {
      res.status(409).json({
        success: false,
        error: "Agent is not an umbrella — use POST /admin/umbrellas to create umbrellas, or PATCH /agents/:id for producer fields",
      });
      return;
    }

    // Validate updated umbrella_type if provided
    if (typeof body.umbrella_type === "string" && !UMBRELLA_TYPES.has(body.umbrella_type)) {
      res.status(400).json({ success: false, error: `umbrella_type must be one of: ${Array.from(UMBRELLA_TYPES).join(", ")}` });
      return;
    }

    // Validate JSON fields parse correctly
    for (const jsonField of ["umbrella_scrape_config", "umbrella_venues"]) {
      if (body[jsonField] !== undefined && body[jsonField] !== null) {
        if (typeof body[jsonField] === "object") {
          body[jsonField] = JSON.stringify(body[jsonField]);
        } else if (typeof body[jsonField] === "string") {
          try { JSON.parse(body[jsonField]); }
          catch { res.status(400).json({ success: false, error: `${jsonField} must be valid JSON` }); return; }
        }
      }
    }

    // Decoded before the checks below, which then judge the stored text.
    if (typeof body.name === "string") body.name = storableName(body.name);
    if (typeof body.description === "string") body.description = storableProse(body.description);
    // Length bounds for text fields
    if (typeof body.name === "string" && (body.name.length < 1 || body.name.length > 200)) {
      res.status(400).json({ success: false, error: "name length 1-200" });
      return;
    }
    if (typeof body.description === "string" && body.description.length > 2000) {
      res.status(400).json({ success: false, error: "description length 0-2000" });
      return;
    }
    // dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding
    // (round-3 repo-wide re-search finding): this UPDATEs `agents.description`
    // straight from the body via the generic Object.keys(body) SET-clause
    // loop below, with only a length bound above it — found unguarded, the
    // same defect class as the three sites already gated elsewhere in this
    // file. Two checks, same order/shape as descriptionWriteGuardError above
    // (not reused directly — that helper is scoped to the PUT/PATCH
    // /agents/:id pair and returns a bare {error} shape, whereas every other
    // validation branch on THIS endpoint already answers {success:false,
    // error} — matching this endpoint's own local convention, not the other
    // handler's):
    //   1. Explicit `null` — unlike POST /admin/umbrellas above (which
    //      coerces any non-string to ""), this route's generic SET-clause
    //      loop writes body.description VERBATIM, so an explicit
    //      `{"description": null}` would otherwise reach agents.description
    //      (TEXT NOT NULL) as a raw SqliteError caught only by this route's
    //      broad try/catch → a generic 500 instead of a clean 400.
    //   2. looksLikeCodeArtifact() — scraped JS/CMS-bootstrap code content.
    if (body.description === null) {
      res.status(400).json({ success: false, error: "description cannot be null — agents.description is NOT NULL" });
      return;
    }
    if (typeof body.description === "string" && looksLikeCodeArtifact(body.description)) {
      res.status(400).json({ success: false, error: "description contains code/script artifacts — rejected" });
      return;
    }

    // The public umbrella list filters this text too: same 409 as the agent routes.
    if (withheldTextBlocksWrite(db, agentId, "description", body.description)) {
      res.status(409).json(withheldRefusalBody("description", agentId));
      return;
    }

    // Build SET clause from validated fields
    const setParts: string[] = [];
    const setValues: any[] = [];
    for (const key of Object.keys(body)) {
      setParts.push(`${key} = ?`);
      setValues.push(body[key]);
    }
    setValues.push(agentId);

    db.prepare(`UPDATE agents SET ${setParts.join(", ")} WHERE id = ?`).run(...setValues);

    interactionLogger.log("umbrella_updated", {
      agentId,
      metadata: { fields_updated: Object.keys(body), source: "admin" },
      ipAddress: req.ip,
    });

    const updated = db.prepare("SELECT id, name, umbrella_type, parent_umbrella_id, umbrella_member_count FROM agents WHERE id = ?").get(agentId) as any;
    res.json({ success: true, message: "Umbrella meta updated", data: updated });
  } catch (err: any) {
    console.error("[admin/agents/:id/umbrella-meta] Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});

// ─── GET /admin/affiliations — list affiliations (filterable) ───────
router.get("/admin/affiliations", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  try {
    const producerId = typeof req.query.producer_id === "string" ? req.query.producer_id : null;
    const umbrellaId = typeof req.query.umbrella_id === "string" ? req.query.umbrella_id : null;
    const status = typeof req.query.status === "string" ? req.query.status : null;
    const limit = Math.min(parseInt((req.query.limit as string) || "200", 10) || 200, 1000);

    const db = getDb();
    const wheres: string[] = ["1 = 1"];
    const params: any[] = [];
    if (producerId) { wheres.push("aff.producer_id = ?"); params.push(producerId); }
    if (umbrellaId) { wheres.push("aff.umbrella_id = ?"); params.push(umbrellaId); }
    if (status) {
      if (!["pending_confirmation", "active", "historical", "rejected"].includes(status)) {
        res.status(400).json({ success: false, error: "Invalid status filter" });
        return;
      }
      wheres.push("aff.status = ?"); params.push(status);
    }
    params.push(limit);

    const rows = db.prepare(`
      SELECT
        aff.id, aff.producer_id, aff.umbrella_id, aff.status, aff.source,
        aff.labels, aff.notes, aff.joined_at, aff.confirmed_at, aff.expires_at,
        aff.created_at, aff.updated_at,
        p.name AS producer_name,
        u.name AS umbrella_name,
        u.umbrella_type
      FROM agent_affiliations aff
      LEFT JOIN agents p ON p.id = aff.producer_id
      LEFT JOIN agents u ON u.id = aff.umbrella_id
      WHERE ${wheres.join(" AND ")}
      ORDER BY aff.updated_at DESC
      LIMIT ?
    `).all(...params) as any[];

    res.json({ success: true, count: rows.length, affiliations: rows });
  } catch (err: any) {
    console.error("[admin/affiliations] GET Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});

// ─── POST /admin/affiliations — create or upsert producer↔umbrella link
router.post("/admin/affiliations", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  try {
    const body = req.body || {};
    const producerId = typeof body.producer_id === "string" ? body.producer_id.trim() : "";
    const umbrellaId = typeof body.umbrella_id === "string" ? body.umbrella_id.trim() : "";
    const status = typeof body.status === "string" ? body.status : "pending_confirmation";
    const source = typeof body.source === "string" ? body.source : "admin";
    let labels: string[] = [];
    if (Array.isArray(body.labels)) labels = body.labels.map((s: any) => String(s));
    const notes = typeof body.notes === "string" ? body.notes : null;
    const joinedAt = typeof body.joined_at === "string" ? body.joined_at : null;

    if (!producerId || !umbrellaId) {
      res.status(400).json({ success: false, error: "producer_id and umbrella_id required" });
      return;
    }
    if (!["pending_confirmation", "active", "historical", "rejected"].includes(status)) {
      res.status(400).json({ success: false, error: "Invalid status" });
      return;
    }
    if (!["self_claimed", "scraped", "admin", "umbrella_confirmed"].includes(source)) {
      res.status(400).json({ success: false, error: "Invalid source" });
      return;
    }

    const db = getDb();

    // Verify producer + umbrella exist (and are the right kinds)
    const producer = db.prepare("SELECT id, umbrella_type, parent_umbrella_id FROM agents WHERE id = ?").get(producerId) as any;
    if (!producer) { res.status(404).json({ success: false, error: `producer_id ${producerId} not found` }); return; }
    if (producer.umbrella_type) {
      // Exception: a regional market_network umbrella is allowed to affiliate with its
      // own parent market_network umbrella (child joining its own parent) — this is the
      // same shape already used by the 11 existing sibling regional↔national affiliations.
      const isChildOfTargetUmbrella =
        producer.umbrella_type === "market_network" && producer.parent_umbrella_id === umbrellaId;
      if (!isChildOfTargetUmbrella) {
        res.status(400).json({ success: false, error: "producer_id is an umbrella — affiliations link producers TO umbrellas" });
        return;
      }
    }
    const umbrella = db.prepare("SELECT id, umbrella_type FROM agents WHERE id = ?").get(umbrellaId) as any;
    if (!umbrella) { res.status(404).json({ success: false, error: `umbrella_id ${umbrellaId} not found` }); return; }
    if (!umbrella.umbrella_type) {
      res.status(400).json({ success: false, error: "umbrella_id is not an umbrella" });
      return;
    }

    // Upsert via UNIQUE(producer_id, umbrella_id)
    const existing = db.prepare(
      "SELECT id FROM agent_affiliations WHERE producer_id = ? AND umbrella_id = ?"
    ).get(producerId, umbrellaId) as any;

    const now = new Date().toISOString();
    const confirmedAt = status === "active" ? now : null;
    // Default expiry: 18 months from confirmed_at
    const expiresAt = confirmedAt ? new Date(Date.now() + 18 * 30 * 24 * 60 * 60 * 1000).toISOString() : null;

    if (existing) {
      db.prepare(`
        UPDATE agent_affiliations
        SET status = ?, source = ?, labels = ?, notes = ?, joined_at = ?,
            confirmed_at = COALESCE(confirmed_at, ?),
            expires_at = COALESCE(expires_at, ?),
            updated_at = ?
        WHERE id = ?
      `).run(status, source, JSON.stringify(labels), notes, joinedAt, confirmedAt, expiresAt, now, existing.id);

      interactionLogger.log("affiliation_upserted", {
        agentId: producerId,
        metadata: { affiliation_id: existing.id, producer_id: producerId, umbrella_id: umbrellaId, status, source, source_kind: "update" },
        ipAddress: req.ip,
      });

      const updated = db.prepare("SELECT * FROM agent_affiliations WHERE id = ?").get(existing.id) as any;
      res.json({ success: true, message: "Affiliation updated (idempotent upsert)", data: updated });
      return;
    }

    const result = db.prepare(`
      INSERT INTO agent_affiliations (
        producer_id, umbrella_id, status, source, labels, notes,
        joined_at, confirmed_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(producerId, umbrellaId, status, source, JSON.stringify(labels), notes, joinedAt, confirmedAt, expiresAt);

    interactionLogger.log("affiliation_upserted", {
      agentId: producerId,
      metadata: { affiliation_id: result.lastInsertRowid, producer_id: producerId, umbrella_id: umbrellaId, status, source, source_kind: "create" },
      ipAddress: req.ip,
    });

    const created = db.prepare("SELECT * FROM agent_affiliations WHERE id = ?").get(result.lastInsertRowid) as any;
    res.status(201).json({ success: true, message: "Affiliation created", data: created });
  } catch (err: any) {
    console.error("[admin/affiliations] POST Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});

// ─── PATCH /admin/affiliations/:id — update status/labels/notes ────
router.patch("/admin/affiliations/:id", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  const affId = req.params.id as string;
  const body = req.body || {};

  const ALLOWED = new Set(["status", "labels", "notes", "expires_at"]);
  for (const key of Object.keys(body)) {
    if (!ALLOWED.has(key)) {
      res.status(400).json({ success: false, error: `Felt ikke tillatt: ${key}` });
      return;
    }
  }
  if (Object.keys(body).length === 0) {
    res.status(400).json({ success: false, error: "Trenger minst ett av: " + Array.from(ALLOWED).join(", ") });
    return;
  }

  try {
    const db = getDb();
    const existing = db.prepare("SELECT id, status FROM agent_affiliations WHERE id = ?").get(affId) as any;
    if (!existing) {
      res.status(404).json({ success: false, error: "Affiliation not found" });
      return;
    }

    if (body.status !== undefined && !["pending_confirmation", "active", "historical", "rejected"].includes(body.status)) {
      res.status(400).json({ success: false, error: "Invalid status" });
      return;
    }
    if (body.labels !== undefined) {
      if (!Array.isArray(body.labels)) {
        res.status(400).json({ success: false, error: "labels must be an array" });
        return;
      }
      body.labels = JSON.stringify(body.labels);
    }

    const now = new Date().toISOString();
    const setParts: string[] = ["updated_at = ?"];
    const setValues: any[] = [now];
    for (const key of Object.keys(body)) {
      setParts.push(`${key} = ?`);
      setValues.push(body[key]);
    }
    // If transitioning to 'active', set confirmed_at if NULL
    if (body.status === "active") {
      setParts.push("confirmed_at = COALESCE(confirmed_at, ?)");
      setValues.push(now);
    }
    setValues.push(affId);

    db.prepare(`UPDATE agent_affiliations SET ${setParts.join(", ")} WHERE id = ?`).run(...setValues);

    interactionLogger.log("affiliation_updated", {
      agentId: affId,
      metadata: { affiliation_id: affId, fields_updated: Object.keys(body), previous_status: existing.status, source: "admin" },
      ipAddress: req.ip,
    });

    const updated = db.prepare("SELECT * FROM agent_affiliations WHERE id = ?").get(affId) as any;
    res.json({ success: true, message: "Affiliation updated", data: updated });
  } catch (err: any) {
    console.error("[admin/affiliations/:id] PATCH Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});




// ─── Phase 5.11 A4.3: Bondens marked migration admin endpoint ───────
// One-shot, idempotent migration that reshapes the 70 existing Bondens
// marked entries into umbrella/venue role while creating 2 new umbrella
// agents (national "Bondens marked Norge" + Sogn og Fjordane lokallag).
//
// Zero deletions — preserves all 70 existing agents and creates 70
// agent_affiliations rows (12 lokallag→national + 58 venue→lokallag).
//
// Per-row migration table is generated from
// protocols/phase5.11-a4-bm-migration-plan.csv (slookisen/A2A, reviewed
// by Daniel 2026-05-15) and embedded as a TS constant in src/data/.
//
// Supports body { dry_run: true } to inspect the resulting shape without
// committing — uses a manual BEGIN/ROLLBACK around the transaction so
// the DB state is unchanged after a dry-run.
//
// Idempotency: refuses to run if "Bondens marked Norge" already exists
// as an umbrella (409). Designed to be SAFE to retry post-failure.

router.post("/admin/migrations/phase-5.11-a4-bm", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  const body = (req.body || {}) as { dry_run?: boolean };
  const dryRun = body.dry_run === true;

  try {
    const db = getDb();

    // ── Idempotency guard ───────────────────────────────────────
    // Refuse to run if "Bondens marked Norge" already exists as an
    // umbrella. Name match is case-insensitive (LOWER comparison) and
    // requires umbrella_type IS NOT NULL — a plain producer named
    // similarly would NOT block the migration.
    const existing = db.prepare(
      "SELECT id FROM agents WHERE LOWER(name) = LOWER(?) AND umbrella_type IS NOT NULL"
    ).get("Bondens marked Norge") as any;
    if (existing) {
      res.status(409).json({
        success: false,
        error: "Idempotency violation: 'Bondens marked Norge' umbrella already exists",
        existing_id: existing.id,
      });
      return;
    }

    // Lazy-import so unit tests that don't need this data don't pay parse cost
    const { BM_MIGRATION_DATA } = require("../data/phase5.11-a4-bm-migration");
    const crypto = require("crypto");

    // ── Manual transaction (allows dry-run via ROLLBACK) ────────
    // better-sqlite3's db.transaction() always commits on success — we need
    // explicit BEGIN/COMMIT|ROLLBACK control to support dry_run. Pattern
    // mirrors what the affiliations PATCH endpoint would use if it needed
    // multi-step rollback semantics.
    db.exec("BEGIN");
    let summary: any = null;
    try {
      const PROVENANCE = JSON.stringify({
        source: "phase5.11-a4-migration",
        verified_via: "bondensmarked.no/lokallag cross-ref + manual review by Daniel 2026-05-15",
      });

      // 1. Create national umbrella
      const nationalId = crypto.randomUUID();
      const nationalApiKey = `umb_${crypto.randomBytes(24).toString("hex")}`;
      db.prepare(`
        INSERT INTO agents (
          id, name, description, provider, contact_email, url,
          role, api_key,
          city, is_active, is_verified, trust_score,
          umbrella_type, parent_umbrella_id, umbrella_member_count
        ) VALUES (
          ?, ?, ?, 'umbrella-admin', ?, ?,
          'producer', ?,
          NULL, 1, 1, 0.9,
          'market_network', NULL, 0
        )
      `).run(
        nationalId,
        BM_MIGRATION_DATA.national.name,
        BM_MIGRATION_DATA.national.description,
        BM_MIGRATION_DATA.national.email,
        BM_MIGRATION_DATA.national.url,
        nationalApiKey,
      );
      knowledgeService.upsertKnowledge(nationalId, {
        website: BM_MIGRATION_DATA.national.url,
        email: BM_MIGRATION_DATA.national.email,
        phone: BM_MIGRATION_DATA.national.phone,
        about: BM_MIGRATION_DATA.national.description,
        dataSource: "owner",
      });

      // 2. Create new Sogn og Fjordane lokallag
      const sognId = crypto.randomUUID();
      const sognApiKey = `umb_${crypto.randomBytes(24).toString("hex")}`;
      db.prepare(`
        INSERT INTO agents (
          id, name, description, provider, contact_email, url,
          role, api_key,
          city, is_active, is_verified, trust_score,
          umbrella_type, parent_umbrella_id, umbrella_member_count
        ) VALUES (
          ?, ?, '', 'umbrella-admin', '', '',
          'producer', ?,
          NULL, 1, 1, 0.85,
          'market_network', ?, 0
        )
      `).run(sognId, "Bondens Marked Sogn og Fjordane", sognApiKey, nationalId);

      // 3. Build name→id map for lokallag (drives venue parent resolution
      //    + affiliation creation)
      const lokallagNameToId: Record<string, string> = {
        "Bondens marked Norge": nationalId,
        "Bondens Marked Sogn og Fjordane": sognId,
      };

      // 4. PROMOTE-TO-LOKALLAG: 12 existing agents → market_network + parent=national
      const promoteStmt = db.prepare(
        "UPDATE agents SET umbrella_type = 'market_network', parent_umbrella_id = ? WHERE id = ?"
      );
      let promoted = 0;
      for (const row of BM_MIGRATION_DATA.promote_to_lokallag) {
        const result = promoteStmt.run(nationalId, row.agent_id);
        if (result.changes === 0) {
          throw new Error(`promote_to_lokallag: agent_id ${row.agent_id} (${row.current_name}) not found`);
        }
        lokallagNameToId[row.current_name] = row.agent_id;
        promoted++;
      }

      // 5. DEMOTE-DUP + SET-AS-VENUE: 4 + 54 = 58 entries → venue + parent=<lokallag>
      const venueStmt = db.prepare(
        "UPDATE agents SET umbrella_type = 'venue', parent_umbrella_id = ? WHERE id = ?"
      );
      let demoted = 0;
      let setVenue = 0;
      for (const row of BM_MIGRATION_DATA.demote_dup_to_venue) {
        const parentId = lokallagNameToId[row.parent_lokallag_name];
        if (!parentId) throw new Error(`demote_dup_to_venue: unknown parent lokallag '${row.parent_lokallag_name}' for ${row.current_name}`);
        const result = venueStmt.run(parentId, row.agent_id);
        if (result.changes === 0) {
          throw new Error(`demote_dup_to_venue: agent_id ${row.agent_id} (${row.current_name}) not found`);
        }
        demoted++;
      }
      for (const row of BM_MIGRATION_DATA.set_as_venue) {
        const parentId = lokallagNameToId[row.parent_lokallag_name];
        if (!parentId) throw new Error(`set_as_venue: unknown parent lokallag '${row.parent_lokallag_name}' for ${row.current_name}`);
        const result = venueStmt.run(parentId, row.agent_id);
        if (result.changes === 0) {
          throw new Error(`set_as_venue: agent_id ${row.agent_id} (${row.current_name}) not found`);
        }
        setVenue++;
      }

      // 6. Create agent_affiliations rows
      //    - 12 lokallag → national (producer_id=lokallag.id, umbrella_id=national.id)
      //    - 58 venues → lokallag (producer_id=venue.id, umbrella_id=lokallag.id)
      //    status='active', source='admin', confirmed_at=now, 18-month expiry
      const affStmt = db.prepare(`
        INSERT INTO agent_affiliations (
          producer_id, umbrella_id, status, source, labels, notes,
          joined_at, confirmed_at, expires_at, field_provenance
        ) VALUES (?, ?, 'active', 'admin', '[]', ?, NULL, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 18 * 30 * 24 * 60 * 60 * 1000).toISOString();

      let affiliationsCreated = 0;
      // 12 lokallag → national
      for (const row of BM_MIGRATION_DATA.promote_to_lokallag) {
        affStmt.run(
          row.agent_id, nationalId,
          `Phase 5.11 A4.3 migration: ${row.current_name} → ${BM_MIGRATION_DATA.national.name}`,
          now, expiresAt, PROVENANCE,
        );
        affiliationsCreated++;
      }
      // 58 venues → lokallag
      for (const row of [...BM_MIGRATION_DATA.demote_dup_to_venue, ...BM_MIGRATION_DATA.set_as_venue]) {
        const parentId = lokallagNameToId[row.parent_lokallag_name];
        affStmt.run(
          row.agent_id, parentId,
          `Phase 5.11 A4.3 migration: ${row.current_name} → ${row.parent_lokallag_name}`,
          now, expiresAt, PROVENANCE,
        );
        affiliationsCreated++;
      }

      // 7. Refresh umbrella_member_count for all umbrellas (national + 13 lokallag)
      db.prepare(`
        UPDATE agents
        SET umbrella_member_count = (
          SELECT COUNT(*) FROM agent_affiliations
          WHERE umbrella_id = agents.id AND status = 'active'
        )
        WHERE umbrella_type IS NOT NULL
      `).run();

      // 8. Build summary response
      const totalAgents = (db.prepare("SELECT COUNT(*) AS c FROM agents").get() as any).c;
      const totalUmbrellas = (db.prepare("SELECT COUNT(*) AS c FROM agents WHERE umbrella_type IS NOT NULL").get() as any).c;
      const totalVenues = (db.prepare("SELECT COUNT(*) AS c FROM agents WHERE umbrella_type = 'venue'").get() as any).c;

      summary = {
        success: true,
        dry_run: dryRun,
        created: {
          national: 1,
          new_lokallag: 1,
          total: 2,
        },
        promoted_to_lokallag: promoted,
        demoted_to_venue: demoted,
        set_as_venue: setVenue,
        affiliations_created: affiliationsCreated,
        total_agents_after: totalAgents,
        total_umbrellas_after: totalUmbrellas,
        total_venues_after: totalVenues,
        national_id: nationalId,
        sogn_id: sognId,
      };

      if (dryRun) {
        db.exec("ROLLBACK");
      } else {
        db.exec("COMMIT");
        interactionLogger.log("umbrella_created", {
          agentId: nationalId,
          metadata: {
            migration: "phase-5.11-a4-bm",
            source: "admin",
            summary,
          },
          ipAddress: req.ip,
        });
      }
    } catch (innerErr: any) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw innerErr;
    }

    res.json(summary);
  } catch (err: any) {
    console.error("[admin/migrations/phase-5.11-a4-bm] Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});


// ─── Phase 5.11 A4.4 (PR-50): Sogn og Fjordane affiliation backfill ──
// A4.3 migration created 70 affiliations (12 PROMOTE→national + 58
// venues→lokallag) but missed one row: the NEW Sogn og Fjordane lokallag
// that was CREATED during the migration (it wasn't in the 12 promoted
// agents). Result: /api/marketplace/umbrellas/<national-id>/members
// returns count=12 instead of expected 13.
//
// This endpoint inserts the missing affiliation row. Same X-Admin-Key
// gate as the A4.3 migration. Idempotent — returns 409 if the affiliation
// already exists. Designed as a one-time fix; safe to re-run (no-op).
router.post("/admin/migrations/phase-5.11-a4-bm-fix-sogn-affiliation", (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = req.headers["x-admin-key"] as string;
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  try {
    const db = getDb();

    // 1. Look up Sogn og Fjordane lokallag (case-insensitive, must be umbrella)
    const sogn = db.prepare(
      "SELECT id, name FROM agents WHERE LOWER(name) = LOWER(?) AND umbrella_type = 'market_network'"
    ).get("Bondens Marked Sogn og Fjordane") as any;
    if (!sogn) {
      res.status(404).json({
        success: false,
        error: "Sogn og Fjordane lokallag not found — has the A4.3 migration run yet?",
      });
      return;
    }

    // 2. Look up Bondens marked Norge (national umbrella)
    const national = db.prepare(
      "SELECT id, name FROM agents WHERE LOWER(name) = LOWER(?) AND umbrella_type = 'market_network' AND parent_umbrella_id IS NULL"
    ).get("Bondens marked Norge") as any;
    if (!national) {
      res.status(404).json({
        success: false,
        error: "National umbrella 'Bondens marked Norge' not found — has the A4.3 migration run yet?",
      });
      return;
    }

    // 3. Idempotency pre-check (UNIQUE(producer_id, umbrella_id) catches it too,
    // but a friendly 409 is preferable to a generic constraint-violation 500).
    const existing = db.prepare(
      "SELECT id FROM agent_affiliations WHERE producer_id = ? AND umbrella_id = ?"
    ).get(sogn.id, national.id) as any;
    if (existing) {
      res.status(409).json({
        success: false,
        error: "Affiliation already exists (Sogn og Fjordane → Bondens marked Norge)",
        existing_affiliation_id: existing.id,
      });
      return;
    }

    // 4. INSERT the affiliation
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 18 * 30 * 24 * 60 * 60 * 1000).toISOString();
    const provenance = JSON.stringify({
      source: "phase5.11-a4-fix-sogn",
      verified_via: "PR-50 follow-up to A4.3 migration",
    });
    const insertResult = db.prepare(`
      INSERT INTO agent_affiliations (
        producer_id, umbrella_id, status, source, labels, notes,
        joined_at, confirmed_at, expires_at, field_provenance
      ) VALUES (?, ?, 'active', 'admin', '[]', ?, NULL, ?, ?, ?)
    `).run(
      sogn.id, national.id,
      `Phase 5.11 A4.4 backfill: ${sogn.name} → ${national.name}`,
      now, expiresAt, provenance,
    );

    // 5. Refresh national umbrella's member count
    db.prepare(`
      UPDATE agents
      SET umbrella_member_count = (
        SELECT COUNT(*) FROM agent_affiliations
        WHERE umbrella_id = agents.id AND status = 'active'
      )
      WHERE id = ?
    `).run(national.id);

    const newRow = db.prepare("SELECT * FROM agent_affiliations WHERE id = ?").get(insertResult.lastInsertRowid) as any;
    const newMemberCount = (db.prepare("SELECT umbrella_member_count FROM agents WHERE id = ?").get(national.id) as any).umbrella_member_count;

    interactionLogger.log("affiliation_upserted", {
      agentId: national.id,
      metadata: {
        migration: "phase-5.11-a4-bm-fix-sogn-affiliation",
        source: "admin",
        producer_id: sogn.id,
        umbrella_id: national.id,
      },
      ipAddress: req.ip,
    });

    res.json({
      success: true,
      affiliation: newRow,
      sogn_id: sogn.id,
      national_id: national.id,
      national_member_count: newMemberCount,
    });
  } catch (err: any) {
    console.error("[admin/migrations/phase-5.11-a4-bm-fix-sogn-affiliation] Error:", err);
    res.status(500).json({ success: false, error: err.message || "Intern feil" });
  }
});


// ─── GET /api/marketplace/bm-events (PR-56, 2026-05-16) ─────────────
// Public read of upcoming Bondens marked events. Used by:
//   - the venue/lokallag/national profile pages (server-side render)
//   - external consumers + AI agents (no auth required)
//
// Filters:
//   from / to        — ISO datetime window (default: now → now+7 days)
//   lokallag         — agent_id of a lokallag; returns events at any of its
//                      child venues OR matched-via-fallback to that lokallag
//   venue            — agent_id of a specific venue
//   region           — case-insensitive substring match on location_text
//   limit            — default 50, max 200
router.get("/bm-events", (req: Request, res: Response) => {
  try {
    const db = getDb();

    const fromIso = (req.query.from as string) || new Date().toISOString();
    const defaultTo = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const toIso = (req.query.to as string) || defaultTo;

    const lokallag = (req.query.lokallag as string) || "";
    const venue = (req.query.venue as string) || "";
    const region = (req.query.region as string) || "";

    let limit = parseInt((req.query.limit as string) || "50", 10);
    if (!Number.isFinite(limit) || limit < 1) limit = 50;
    if (limit > 200) limit = 200;

    const wheres: string[] = ["e.start_at >= ?", "e.start_at <= ?"];
    const params: any[] = [fromIso, toIso];

    // PR-94: filter out bm_venue agents that are still pending review or
    // explicitly rejected. Public-facing endpoint must not surface
    // unreviewed placeholder venues to end users / AI agents.
    wheres.push("(a.umbrella_type != \'bm_venue\' OR a.agent_review_status = \'confirmed\')");

    if (venue) {
      wheres.push("e.venue_agent_id = ?");
      params.push(venue);
    } else if (lokallag) {
      // Match events at any venue under this lokallag PLUS events matched
      // directly to the lokallag itself via the fallback path.
      wheres.push("(e.venue_agent_id = ? OR a.parent_umbrella_id = ?)");
      params.push(lokallag, lokallag);
    }
    if (region) {
      wheres.push("LOWER(e.location_text) LIKE ?");
      params.push(`%${region.toLowerCase()}%`);
    }

    const sql = `
      SELECT e.event_slug, e.event_name, e.location_text, e.start_at, e.end_at, e.source_url,
             a.id AS venue_agent_id, a.name AS venue_name, a.umbrella_type AS venue_type
      FROM bm_market_events e
      INNER JOIN agents a ON a.id = e.venue_agent_id
      WHERE ${wheres.join(" AND ")}
      ORDER BY e.start_at ASC
      LIMIT ?
    `;
    const rows = db.prepare(sql).all(...params, limit) as any[];

    const events = rows.map(r => ({
      event_slug: r.event_slug,
      event_name: r.event_name,
      venue: {
        agent_id: r.venue_agent_id,
        name: r.venue_name,
        slug: slugify(r.venue_name),
        type: shownUmbrellaType(r.venue_type),
      },
      location_text: r.location_text,
      start_at: normalizeBmEventTime(r.start_at),
      end_at: normalizeBmEventTime(r.end_at),
      source_url: r.source_url,
    }));

    res.json({ count: events.length, events });
  } catch (err: any) {
    // Most likely cause: bm_market_events table missing (migration didn't run).
    // Return 503 so callers can distinguish "no data yet" from a real bug.
    res.status(503).json({
      error: "bm-events query failed",
      detail: err?.message || String(err),
    });
  }
});


// ─── POST /admin/homepage-provenance-batch — Server-side homepage crawl ──────
//
// Fetches each producer's own homepage server-side (bypasses sandbox
// allowlist restrictions), extracts contact fields (email, phone, address),
// and merges provenance entries with source_type:"homepage" (Tier-A) into
// field_provenance — giving the cross-source-validator a 2nd independent
// source alongside google_places so stranded TIER-1 agents can reach
// source_count≥2 and be promoted to the outreach pool.
//
// Auth: same x-admin-key as google-rating-batch.
// Body: { agentIds?: string[], limit?: number, select?: string }  (all optional)
//   - agentIds: process exactly these agents (wins over `select`).
//   - select: "verified_no_email" targets verified agents whose email column
//     is still empty but who have a homepage — the pipeline's own-domain
//     email extraction can then backfill them into the outreach pool
//     (dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction).
//   - select: "low_quality" targets agents ranked worst-first by
//     agents.trust_score + field-level junk/thinness signals (junk email,
//     junk description, empty about/products) — re-enriches already-"rich"
//     but actually-bad profiles from their own homepage, and recomputes
//     trust_score after a successful ('enriched') outcome
//     (dev-request 2026-07-13-enrichment-tynne-profiler-trust-score, items
//     1 + 3 — see the branch below for the full rationale).
//     Any other non-absent select value is rejected with 400.
//   - else auto-select: TIER-1 agents with a website, some enrichment, but
//     field_provenance empty/{} OR lacking a 2nd source for address/phone,
//     with verification_status IN (data_insufficient, review_required,
//     pending_verify). Default limit 25, hard cap 100.
//
// Provenance shape written is byte-compatible with ProvenanceRecord in
// cross-source-validator.ts: { value, source_type, source_url, fetched_at }.
// Merged via mergeFieldProvenance (same helper used by google-rating-batch).
//
// orch-pr-122 (2026-06-06)

/** Normalise a Norwegian phone number to digits only (no country code). */
export function normalisePhone(raw: string): string {
  return raw
    .replace(/^\+47/, "")
    .replace(/^0047/, "")
    .replace(/^\+/, "")
    .replace(/[\s\-().]/g, "")
    .replace(/\D/g, "");
}

/**
 * True if an 8-digit string plausibly parses as a calendar date (YYYYMMDD)
 * with a plausible year/month/day. Used to reject dates (e.g. "20100101")
 * that regexes for 8-digit phone numbers otherwise happily match.
 */
function looksLikeDate(digits: string): boolean {
  if (digits.length !== 8) return false;
  const year = parseInt(digits.slice(0, 4), 10);
  const month = parseInt(digits.slice(4, 6), 10);
  const day = parseInt(digits.slice(6, 8), 10);
  return year >= 1900 && year <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

// Contact-context labels a genuine phone number is normally found near on a
// producer's own site (a "Tlf:"/"Ring oss"/"Kontakt:" style block) —
// case-insensitive, whole-word. Slice D (2026-08-10, Austrått live repro):
// a SYNTACTICALLY valid 8-digit number ("79656569") was written as the
// producer's phone despite being the WRONG number — none of the existing
// shape checks (W33 leading-digit, date-shape, digit-run-substring) catch a
// value that is merely valid-shaped but factually unrelated to this
// producer, because it was scraped from unrelated page content (e.g. a
// different business's number embedded on a shared-hosting/widget page).
// Requiring the candidate to sit near a recognisable contact label is a
// cheap, conservative proxy for "this number is actually being presented AS
// a phone number on this page", not just "8 digits that happen to look
// phone-shaped somewhere on the page".
//
// Code-review follow-up round 1 (2026-08-10, same slice): the FIRST version
// of this gate treated bare "\bring\b" and "\bkontakt\b" as always-valid
// context anywhere in the window — but both are common generic Norwegian
// words with no phone connection at all ("Ring 3" = a ring road; "kontakt"
// in an electrical/skin-contact-warning sense). Reproduced live: "Kjør Ring
// 3 til avkjørsel. Kundenr 79656569 for support." — "Ring" sat within the
// window of an unrelated 8-digit reference number and wrongly corroborated
// it. Round-1 fix split the label set into GENERIC (unambiguous, phone-
// specific words — safe anywhere in the window) vs. "Kontakt"/"Ring", which
// were only meant to count as context near an ACTUAL heading/CTA use.
//
// Code-review follow-up round 2 (2026-08-10, same slice): round 1 still
// tested the "Kontakt:" heading / "Ring oss/på/nå/meg" CTA phrase against
// the WHOLE 40-char-before/20-char-after WINDOW — same mistake as the
// original flat list, just one door narrower. A real "Kontakt:" heading or
// "Ring oss" CTA button text sitting a whole (unrelated) clause away from
// an unrelated reference number still corroborated it:
//   "<h3>Kontakt:</h3><p>Gårds- og bruksnr: 79656569. Se kart ...</p>"
//   "<button>Ring oss for mer info</button><footer>Bestillingsref: 79656569</footer>"
// Fix: "Kontakt"/"Ring" now ONLY count when DIRECTLY, IMMEDIATELY adjacent
// to the candidate digits — nothing but whitespace/colon/comma (and, for
// "Ring", the CTA words themselves, e.g. "Ring nå på") between the label
// and the digit run — via PHONE_CONTEXT_ADJACENT below, the same posture
// the original adjacency check already used for the bare "Ring <nummer>"
// shape, now generalised to also cover "Kontakt:"/"Kontaktinfo:" and the
// full "Ring oss/på/nå/meg" CTA phrase.
//
// Code-review follow-up round 3 (2026-08-13/14, Daniel-authorized 4th round,
// daniel-responses/2026-08-13-brief-svar.md): the comment directly above used
// to end here with "GENERIC labels are UNCHANGED — they have no non-phone
// Norwegian meaning, so window-wide matching for them was never the problem".
// That reasoning conflated "unambiguous word" with "provably related to THIS
// candidate" — they're different questions. A word being phone-specific only
// means it's never a false lead on its own (no "Ring 3 the road" problem);
// it says nothing about whether it's talking about the digit run 30+
// characters away in an unrelated clause. Reproduced live/round-3:
//   "Mob/SMS venligst. Referansenr 79656569."
//   "<button>Please call us</button><footer>Order ref 79656569</footer>"
//   "Se tlf.kort i skuffen. Gnr/bnr 79656569 for eiendommen."
//   "Telefon ligger i skuffen. Ordrenr 79656569"
// — in every case the GENERIC label is real and present in the window, but
// sits in a clause that has nothing to do with the nearby digit run. Fix:
// GENERIC labels now get the SAME direct-adjacency discipline PHONE_CONTEXT_
// ADJACENT already applies to "Kontakt"/"Ring" — split into a BEFORE form
// ("Telefon: 91234567", "Tlf 91234567") tested `$`-anchored against the text
// immediately, contiguously preceding the candidate, and an AFTER form
// ("91234567 (Tlf)") tested `^`-anchored against the text immediately,
// contiguously following it — never "found somewhere in the wide window".
const PHONE_CONTEXT_GENERIC_BEFORE =
  /\b(?:tlf\.?|telefon|mob\.?|mobil|sms|call)\s*[:,]?\s*$/iu;
const PHONE_CONTEXT_GENERIC_AFTER =
  /^\s*[(,]?\s*(?:tlf\.?|telefon|mob\.?|mobil|sms|call)\b/iu;
// Matches ONLY when the candidate is DIRECTLY, IMMEDIATELY preceded (only
// whitespace/colon/comma in between — no unrelated word or sentence) by:
//   • "Kontakt"/"Kontaktinfo"/"Kontaktinformasjon", optionally followed by
//     one or more of the CTA words oss/på in sequence ("Kontakt oss",
//     "Kontakt oss på"), and optionally a trailing colon ("Kontakt:",
//     "Kontaktinformasjon:"), or
//   • "Ring", optionally followed by one or more of the CTA words
//     oss/på/nå/meg in sequence ("Ring", "Ring oss", "Ring nå på").
// Tested with `$` against the slice ending exactly at the candidate's start
// — not "found somewhere in a wide window" — so an unrelated word/clause
// between the label and the digits (e.g. "Kontakt: ... Ordrenr 79656569",
// "Ring oss ... Bestillingsref: 79656569") correctly does NOT match.
// (?:oss|på|nå|meg) has no trailing `\b`/lookahead of its own because the
// group is itself anchored by the surrounding `\s*[:,]?\s*$` — nothing can
// follow it but optional punctuation/whitespace up to the digits.
//
// Code-review follow-up round 3, part 2 (2026-08-13/14, Daniel-authorized,
// same round as the GENERIC fix above — a safe fail-closed-direction fix
// bundled into the same round rather than opened as a separate one):
// "Ring" already got a CTA-word extension (oss/på/nå/meg) so "Ring oss på
// <nummer>" — a very common Norwegian call-to-action phrase — extracts
// correctly. "Kontakt" had no equivalent, so the equally common contact-box
// phrase "Kontakt oss på <nummer>" wrongly returned null (a false negative —
// safe, but overly conservative). Fixed by mirroring Ring's CTA-word
// extension onto Kontakt with the analogous words (oss/på). This does not
// change the fail-closed posture: it still requires DIRECT adjacency, so
// "Kontakt oss i morgen. Ordrenr 79656569" (CTA phrase, unrelated clause,
// then an unrelated number) still correctly returns null — the CTA words are
// only recognised when they sit immediately between the label and the digits,
// same as Ring's.
const PHONE_CONTEXT_ADJACENT =
  /\b(?:kontakt(?:info(?:rmasjon)?)?(?:\s+(?:oss|på))*|ring(?:\s+(?:oss|på|nå|meg))*)\s*[:,]?\s*$/iu;
// How far (in characters, in the tag-stripped text) around a candidate match
// to look for a GENERIC contact label. Generous enough for "Telefon:
// <number>" / "<number> (Tlf)" shapes without being so wide it picks up an
// unrelated label elsewhere on a dense contact block. Both the GENERIC
// adjacency checks and PHONE_CONTEXT_ADJACENT are NOT window-based in the
// "found anywhere" sense — they only look at what immediately, contiguously
// precedes/follows the candidate; the window bounds below just cap how far
// back/forward it's even worth looking.
const PHONE_CONTEXT_WINDOW_BEFORE = 40;
const PHONE_CONTEXT_WINDOW_AFTER = 20;

function hasPhoneContext(text: string, matchStart: number, groupEnd: number): boolean {
  const windowStart = Math.max(0, matchStart - PHONE_CONTEXT_WINDOW_BEFORE);
  const windowEnd = Math.min(text.length, groupEnd + PHONE_CONTEXT_WINDOW_AFTER);
  const immediatelyBefore = text.slice(windowStart, matchStart);
  if (PHONE_CONTEXT_GENERIC_BEFORE.test(immediatelyBefore)) return true;
  const immediatelyAfter = text.slice(groupEnd, windowEnd);
  if (PHONE_CONTEXT_GENERIC_AFTER.test(immediatelyAfter)) return true;
  if (PHONE_CONTEXT_ADJACENT.test(immediatelyBefore)) return true;
  return false;
}

/**
 * Extract a Norwegian phone number from HTML text.
 *
 * homepage-provenance-contact-extraction-fix (2026-07-29): two false-positive
 * classes reproduced live are now rejected instead of stored:
 *   1. Calendar-date-shaped 8-digit runs (e.g. "20100101") — checked via
 *      looksLikeDate() so scanning continues to look for a real phone.
 *   2. 8-digit runs that are actually a substring of a longer digit sequence
 *      (e.g. an 8-digit slice of a 9-digit Norwegian org number) — checked by
 *      inspecting the raw text immediately before/after the matched digit
 *      group; if either neighbour is itself a digit, the candidate is part
 *      of a longer run and is skipped rather than returned.
 *
 * Slice D (2026-08-10, Austrått live repro): a fourth check — the candidate
 * must sit near a recognisable contact-context label (see hasPhoneContext /
 * PHONE_CONTEXT_* above). A valid-shaped 8-digit run with no such context
 * nearby is skipped, not returned — same "false negative is safe, false
 * positive is not" posture as every other check here: leaving the phone
 * field blank is always safer than writing a confidently-wrong number.
 */
export function extractPhone(html: string): string | null {
  // Bug fix 5 (2026-08-17, W34 breach, Austrått Kaffebrenneri live repro):
  // drop <script>/<style> block CONTENT before the generic tag-strip below —
  // the tag-strip alone removes tags but not the CSS/JS text between them,
  // so a Tailwind arbitrary-value hex-alpha class living inside a <style>
  // block (e.g. `.bg-\[\#79656569\]{background-color:#79656569}`) survives
  // as 8 bare digits and can pass every check below. Same two lines, same
  // order, as the already-established fix in the sibling extractPageText().
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ");
  // Strip HTML tags for cleaner matching.
  const text = stripped.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  // Match: optional +47 / 0047 / 47, then 8 digits possibly grouped.
  const re = /(?:\+47|0047|47[\s\-])?(\d{2}[\s\-]?\d{2}[\s\-]?\d{2}[\s\-]?\d{2})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const digits = normalisePhone(m[0]);
    // Valid Norwegian mobile/landline: 8 digits, not all same.
    if (digits.length !== 8 || /^(\d)\1{7}$/.test(digits)) continue;
    // Bug fix 1: reject calendar-date-shaped runs.
    if (looksLikeDate(digits)) continue;
    // Bug fix 2: reject a run that is really a substring of a longer digit
    // sequence (e.g. an org number) by checking the raw neighbours of the
    // matched digit group (m[1]) in the original text.
    //
    // Widened (dev-request 2026-09-22-telefon-css-js-identifikator-falske-
    // positiver) from a digit-only neighbour check to a full alphanumeric
    // one: a CSS class name / JS identifier welds digits directly onto
    // LETTERS with no separator (e.g. Wix's `StylableButton2545352419`),
    // which the digit-only check let through. Norwegian phone numbers are
    // never glued directly to a surrounding letter or digit with zero
    // separating punctuation/whitespace, however they're written (with or
    // without +47, with or without internal separators) — so this is a safe
    // widening, not a narrowing, of what still gets accepted. `before` stays
    // anchored to the WHOLE match start (m.index), not the captured group's
    // start, so a "+47"/"0047" prefix glued directly to the digits (no
    // separator) is still judged by what precedes the prefix, not by the
    // prefix's own last digit (see phone-06/07/08 in
    // homepage-provenance-contact-extraction-fix.test.ts).
    const groupStart = m.index + (m[0].length - m[1].length);
    const groupEnd = groupStart + m[1].length;
    const before = m.index > 0 ? text[m.index - 1] : "";
    const after = groupEnd < text.length ? text[groupEnd] : "";
    if (/[A-Za-z0-9]/.test(before) || /[A-Za-z0-9]/.test(after)) continue;
    // Bug fix 3 (W33 2026-08-10): reject 8-digit runs that violate the
    // Norwegian numbering plan's leading-digit rule (subscriber numbers
    // start 2-9, never 0/1 — e.g. the live-written "02812441"). Delegates
    // to the SAME national8 the write-guard uses (single implementation,
    // contact-normalizer.ts) and keeps scanning for a real number.
    if (national8(digits) === null) continue;
    // Bug fix 4 (slice D, 2026-08-10): reject a valid-shaped candidate with
    // no recognisable contact-context label nearby — see hasPhoneContext.
    if (!hasPhoneContext(text, m.index, groupEnd)) continue;
    return digits;
  }
  return null;
}

/** Norwegian contact-block label words that must never be swallowed into a
 *  poststed (town name) capture — case-insensitive. */
const ADDRESS_CONTACT_LABELS = new Set([
  "telefon", "tlf", "phone", "e-post", "epost", "email", "mail", "kontakt", "adresse",
]);

/**
 * Extract a Norwegian postal address: street name + number + 4-digit
 * postal code + poststed. Conservative — only returns a result if both
 * the postal code and a poststed are found close together.
 *
 * homepage-provenance-contact-extraction-fix (2026-07-29): the poststed
 * group's optional second word (meant for genuine compound town names) must
 * not be accepted when it is actually the next contact-block label with no
 * punctuation boundary in between (e.g. "... 2460 Osen Telefon: ..." must
 * yield poststed "Osen", not "Osen Telefon"). Street/postcode groups are
 * untouched.
 *
 * Slice D (2026-08-10, Oceanfood AS live repro): the STREET group's leading
 * side has the mirror-image bug — a flattened "Kontakt" box heading (and
 * often the producer's own company name right after it, e.g. "Kontakt
 * Oceanfood AS ...") with no punctuation boundary before the real street
 * gets swallowed into the street capture ("Kontakt Oceanfood AS Storhaugen
 * 26, 5527 Haugesund" instead of "Storhaugen 26, 5527 Haugesund"), because
 * the regex's leftmost-match search accepts the whole letters+spaces run
 * starting at "Kontakt". stripLeadingContactLabel (contact-normalizer.ts —
 * the leading-side sibling of the trailing-label stripper already used at
 * the write-time guard) is applied to the captured street text before the
 * length sanity check / return, same reused single-implementation posture
 * as the phone checks above.
 */
/** Bug fix (2026-08-17, W34 breach, LOKAL Matkvartalet Hamar live repro):
 *  known image/icon file extensions that show up as the final segment of an
 *  `<link rel="icon" href="favicon@2x.png">`-style filename. The bare-email
 *  regex fallback in extractEmail() is TLD-shape-only ("2+ letters"), so
 *  "png"/"ico"/etc. satisfy it; this guard rejects those specifically
 *  because they are icon filenames, not real domains. */
const EMAIL_ICON_EXTENSIONS = new Set([
  "png", "ico", "jpg", "jpeg", "svg", "gif", "webp", "bmp",
]);

/** Extract the best email address from HTML. Prefers non-generic domains.
 *
 * Bug fix (2026-08-17, W34 breach): the bare-regex fallback below runs
 * directly against the RAW, untagged `html` — so a `<link rel="icon"
 * href="favicon@2x.png">` attribute string matches directly ("png" is
 * 3 letters, satisfies the TLD-shaped tail). The mailto: path is collected
 * first, separately, and is unaffected (a real mailto: href never carries an
 * image-extension domain) — the icon-extension guard below therefore applies
 * ONLY to candidates collected from the bare-regex fallback.
 */
export function extractEmail(html: string): string | null {
  // Collect mailto: links first (most reliable).
  const mailtoRe = /mailto:([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/gi;
  const candidates: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = mailtoRe.exec(html)) !== null) {
    candidates.push(m[1].toLowerCase());
  }
  // Fallback: bare email pattern in text.
  if (candidates.length === 0) {
    const bareRe = /\b([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})\b/g;
    while ((m = bareRe.exec(html)) !== null) {
      const candidate = m[1].toLowerCase();
      // Reject a bare-fallback candidate whose domain's final segment (the
      // TLD position) is a known image/icon file extension — e.g.
      // "favicon@2x.png" from an <link rel="icon" href="..."> attribute.
      const domain = candidate.split("@")[1] ?? "";
      const tld = domain.split(".").pop() ?? "";
      if (EMAIL_ICON_EXTENSIONS.has(tld)) continue;
      candidates.push(candidate);
    }
  }
  if (candidates.length === 0) return null;
  // Prefer non-generic (not gmail/outlook/etc.).
  const genericDomains = new Set([
    "gmail.com", "outlook.com", "hotmail.com", "yahoo.com", "live.com",
    "icloud.com", "me.com", "msn.com", "proton.me", "protonmail.com",
    "online.no", "live.no", "hotmail.no",
  ]);
  const branded = candidates.find((e) => {
    const domain = e.split("@")[1] ?? "";
    return !genericDomains.has(domain);
  });
  return branded ?? candidates[0] ?? null;
}

// ─── classifyRfbContactCandidateDefect + judgeRfbContactCandidate +
//     gateRfbContactCandidates (dev-request 2026-08-19-rfb-kontakt-llm-
//     dommer) ───────────────────────────────────────────────────────────────
//
// W34 breach (platform-alerts/2026-08-17-rfb-enrichment-spotcheck-breach.md):
// deterministic extraction alone put a CSS hex color, a Facebook App ID
// substring, and a favicon filename into agent_knowledge.phone/email as if
// they were real contact info. extractPhone/extractEmail above already carry
// several structural hardening passes for these exact shapes (script/style
// content stripping, the icon-extension TLD guard, the digit-run-neighbour
// check, etc.) — this section is Daniel's explicit follow-on decision (see
// dev-requests/2026-08-19-kursjustering-drikkefunnel-llm-og-supply.md Grep 5):
// stop trusting deterministic extraction for these two fields AT ALL. Every
// phone/email candidate extractPhone/extractEmail produce must now ALSO clear
// a two-part gate — a conservative deterministic backstop classifier AND an
// LLM judge that reads the candidate together with its page source context —
// before it is eligible for the write path in POST
// /admin/homepage-provenance-batch below. Either half rejecting is treated
// exactly like extractPhone/extractEmail having returned null in the first
// place: nothing is written, and the rejection reason is logged in the same
// console.log style already used elsewhere in that handler (e.g. the
// website_ownership "UNVERIFIED" log a few hundred lines below).
//
// classifyRfbContactCandidateDefect mirrors classifyGardssalgFieldDefect's
// shape (services/gardssalg-quality-update.ts: a pure, candidate-only
// function returning { defective, reason? }) but is scoped to the structural
// shapes the W34 breach actually reproduced, NOT general phone-number-format
// validation — this is a BACKSTOP for when the LLM judge below is wrong, not
// the primary judge, so it stays deliberately conservative and NEVER flags a
// value that could plausibly be real.
//
// Code-review follow-up (2026-08-19, confirmed defect, pre-merge): the
// ORIGINAL phone-side checks here (hex-letter/'#'-shaped, 15-16-digit
// App-ID-shaped) were dead code. extractPhone() (above) can only ever return
// `null` or a value that has already been through normalisePhone()'s
// `.replace(/\D/g, "")` and an exact-length-8 filter — i.e. EXACTLY 8 `\d`
// characters, nothing else, ever. A hex LETTER or a '#' or a 15/16-digit
// length can never survive into that value, so those two checks could never
// fire on any candidate the real extractPhone -> gateRfbContactCandidates
// pipeline actually hands this function. (The email-side checks below are
// unaffected — extractEmail()'s output legitimately retains the full
// local-part/domain/TLD shape those checks inspect, and stay exactly as
// written.)
//
// This was NOT fixed by threading extractPhone's raw pre-normalization page
// context into this classifier (the seemingly obvious fix): extractPhone
// itself already strips ALL <script>/<style> block CONTENT and ALL HTML tags
// (attributes included, so inline `style="background-color:#..."` goes too)
// BEFORE its digit regex ever runs (see extractPhone's "Bug fix 5,
// 2026-08-17, W34 breach" comment above) — that fix landed specifically to
// close the CSS-hex-color/style-block reproduction at the extraction layer.
// By construction, neither extractPhone's own scanning text nor
// gateRfbContactCandidates' sourceContext (extractPageText() — same
// script/style/tag stripping) can ever contain a literal "#xxxxxx" / CSS
// property / "fbAppId"-style JS token any more; threading that context in
// here would just be checking a haystack that structurally cannot contain
// the needle, i.e. more dead code of the same kind, and would require
// loosening the exact hardening that fixed W34 to even attempt it.
//
// Rescoped instead to checks on properties that DO survive into the final
// 8-digit string and are still genuinely useful placeholder/junk signals:
// a long run of one repeated digit (hasLongRepeatedDigitRun) and a
// sequential ascending/descending digit run (isSequentialDigitRun) — both
// common placeholder/test-data shapes, both real weaknesses distinct from
// what the LLM judge is doing (a pure shape check here vs. the judge's
// semantic read of the candidate against page context).
//
// Honesty note (do not remove): for PHONE, the CSS-hex-color and
// Facebook-App-ID/tracking-ID failure modes from the W34 breach are NOT
// covered by this deterministic backstop — they cannot be, per the above —
// and are caught ONLY by judgeRfbContactCandidate (the LLM judge), which
// receives the full, un-stripped-of-meaning page sourceContext and is
// explicitly taught both failure modes in its prompt (see the Norwegian
// prompt text below: "En CSS-fargekode..." / "En Facebook App ID..."). If
// ANTHROPIC_API_KEY is ever unset or the judge call fails, gateRfbContact-
// Candidates fails the WHOLE candidate closed anyway (see judgeRfbContact-
// Candidate's fail-closed contract), so this is not a silent gap — it is a
// single-line-of-defense-by-design gap, not a two-lines-of-defense gap, and
// must be described that way in review/documentation, not implied to be
// double-covered when it structurally is not.
export interface RfbContactCandidateDefectVerdict {
  defective: boolean;
  reason?: string;
}

/** True if `digits` contains a run of the same character repeated `minRun`
 *  or more times in a row (e.g. "23222222" — six 2's). A conservative
 *  placeholder-shaped signal that survives into extractPhone()'s final
 *  8-digit output (unlike hex-letter/App-ID-length shapes, which do not —
 *  see the block comment above). extractPhone() already rejects the
 *  ALL-8-same-digit case itself (`/^(\d)\1{7}$/`); this is a genuinely
 *  independent, additional check for a PARTIAL long repeat, and also guards
 *  gateRfbContactCandidates callers other than extractPhone (candidatePhone
 *  is a plain `string | null` parameter, not tied to extractPhone alone). */
function hasLongRepeatedDigitRun(digits: string, minRun: number): boolean {
  let run = 1;
  for (let i = 1; i < digits.length; i++) {
    run = digits[i] === digits[i - 1] ? run + 1 : 1;
    if (run >= minRun) return true;
  }
  return false;
}

/** True if `digits` is a strictly sequential ascending run (e.g. "23456789")
 *  or strictly sequential descending run (e.g. "98765432") — the shape of
 *  placeholder/test/example phone numbers, and (like
 *  hasLongRepeatedDigitRun) a signal that survives into extractPhone()'s
 *  final 8-digit output. */
function isSequentialDigitRun(digits: string): boolean {
  if (digits.length < 2) return false;
  let ascending = true;
  let descending = true;
  for (let i = 1; i < digits.length; i++) {
    const prev = digits.charCodeAt(i - 1) - 48;
    const curr = digits.charCodeAt(i) - 48;
    if (curr !== prev + 1) ascending = false;
    if (curr !== prev - 1) descending = false;
  }
  return ascending || descending;
}

const RFB_CONTACT_FAVICON_LOCAL_PARTS = new Set([
  "favicon", "favicon@2x", "apple-touch-icon", "apple-touch-icon-precomposed",
]);

export function classifyRfbContactCandidateDefect(
  fieldType: "phone" | "email",
  candidate: string
): RfbContactCandidateDefectVerdict {
  const trimmed = (candidate ?? "").trim();
  if (!trimmed) return { defective: false };

  if (fieldType === "phone") {
    // Only pure-digit candidates are in scope for these two checks — the
    // reachable shape of extractPhone()'s real output (see block comment
    // above). A formatted value like "+47 400 12 345" is left to the LLM
    // judge, same as it always was for anything not unambiguously junk.
    if (/^\d+$/.test(trimmed)) {
      if (hasLongRepeatedDigitRun(trimmed, 6)) {
        return { defective: true, reason: "candidate contains a long run of the same repeated digit (placeholder-shaped), not a plausible Norwegian phone number" };
      }
      if (isSequentialDigitRun(trimmed)) {
        return { defective: true, reason: "candidate is a sequential ascending/descending digit run (placeholder-shaped), not a plausible Norwegian phone number" };
      }
    }
    return { defective: false };
  }

  // fieldType === "email"
  const atIdx = trimmed.lastIndexOf("@");
  if (atIdx <= 0 || atIdx === trimmed.length - 1) {
    return { defective: true, reason: "candidate does not parse as a real email address (missing/misplaced '@')" };
  }
  const localPart = trimmed.slice(0, atIdx).toLowerCase();
  const domain = trimmed.slice(atIdx + 1).toLowerCase();
  if (RFB_CONTACT_FAVICON_LOCAL_PARTS.has(localPart)) {
    return { defective: true, reason: "candidate's local part is a favicon/icon filename, not a mailbox name" };
  }
  if (!domain.includes(".")) {
    return { defective: true, reason: "candidate does not parse as a real email address (no domain TLD)" };
  }
  const tld = domain.split(".").pop() ?? "";
  if (EMAIL_ICON_EXTENSIONS.has(tld)) {
    return { defective: true, reason: "candidate's domain ends in an image/icon file extension (e.g. .png/.ico) — looks like a favicon filename, not an email" };
  }
  if (!/^[a-z0-9._%+-]+$/i.test(localPart) || !/^[a-z0-9.-]+$/i.test(domain)) {
    return { defective: true, reason: "candidate does not parse as a real email address" };
  }
  return { defective: false };
}

// judgeRfbContactCandidate mirrors judgeRfbAboutCandidate's (admin-agents.ts)
// EXACT sentinel/fail-closed contract: direct fetch to
// https://api.anthropic.com/v1/messages, ANTHROPIC_API_KEY from env, model
// claude-haiku-4-5. ANY doubt or failure — missing key, network failure,
// non-200, unparseable JSON, a response that isn't the exact expected
// verdict token — resolves to REJECT. Never throws, never silently approves.
// Kept in THIS file (not admin-agents.ts) since the write path it gates
// (POST /admin/homepage-provenance-batch) lives here too, and extractPhone/
// extractEmail — the functions that produce the candidates it judges — are
// already module-scope here.
export interface RfbContactJudgeVerdict {
  approved: boolean;
  reason?: string;
}

const RFB_CONTACT_JUDGE_APPROVE_TOKEN = "GODKJENN";
const RFB_CONTACT_JUDGE_REJECT_TOKEN = "AVVIS";
// Comparable to RFB_JUDGE_CANDIDATE_CHAR_CAP (admin-agents.ts, 4000) and
// GARDSSALG_REWRITE_SOURCE_CHAR_CAP (opplevelser.ts, 6000) — this caps the
// surrounding PAGE source context (not the candidate itself, which is a
// short phone/email string), so a value in that same range is used rather
// than an unbounded prompt.
const RFB_CONTACT_JUDGE_SOURCE_CONTEXT_CHAR_CAP = 4000;

export async function judgeRfbContactCandidate(params: {
  fieldType: "phone" | "email";
  candidate: string;
  sourceContext: string;
  businessName: string;
}): Promise<RfbContactJudgeVerdict> {
  const { fieldType, candidate, sourceContext, businessName } = params;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { approved: false, reason: "ANTHROPIC_API_KEY mangler — avvist fail-closed" };
  }

  const fieldLabel = fieldType === "phone" ? "telefonnummer" : "e-postadresse";
  const cappedContext = (sourceContext || "").slice(0, RFB_CONTACT_JUDGE_SOURCE_CONTEXT_CHAR_CAP);
  const prompt = `Du er en kvalitetsdommer for kontaktinformasjon på Rett fra Bonden, en norsk markedsplattform som kobler forbrukere direkte med lokale matprodusenter. En automatisk tekstuttrekker har funnet følgende KANDIDAT til ${fieldLabel} for produsenten "${businessName}", hentet fra produsentens egen nettside.

Kandidat (${fieldLabel}): ${candidate}

Kildekontekst (tekst hentet fra produsentens nettside, der kandidaten ble funnet):
${cappedContext}

Automatisk tekstuttrekk fra nettsider har GJENTATTE GANGER feilaktig plukket opp følgende som om de var ekte kontaktinformasjon — vær spesielt oppmerksom på disse kjente feilkildene:
- En CSS-fargekode (hex-farge, f.eks. "#3a7d44" eller en Tailwind arbitrary-value-klasse som ".bg-[#79656569]") tolket som telefonnummer.
- En Facebook App ID eller annen lang numerisk sporings-/konfigurasjons-ID fra JavaScript-kode (f.eks. et "facebookAppId"/"fbAppId"/"fb-app-id"-felt) tolket som telefonnummer.
- Et favicon- eller ikon-filnavn (f.eks. "favicon@2x.png", "apple-touch-icon.png") tolket som e-postadresse fordi filnavnet inneholder "@".
- Annen generisk sidestøy: versjonsnumre, produkt-SKUer, datoer, postnumre, org-numre, eller andre tall-/tekststrenger som tilfeldigvis matcher formatet til ${fieldLabel}, men ikke faktisk ER kontaktinformasjon for DENNE produsenten.

Godkjenn KUN hvis kandidaten er en plausibel, ekte, SPESIFIKK ${fieldLabel} for akkurat DENNE produsenten, gitt kildekonteksten. Ved minste tvil om at dette faktisk er ekte kontaktinformasjon — eller om det heller ser ut som en av feilkildene over — svar ${RFB_CONTACT_JUDGE_REJECT_TOKEN}.

Svar med EKSAKT ett av disse to ordene alene på første linje, etterfulgt av en kort norsk begrunnelse på én setning på neste linje:
${RFB_CONTACT_JUDGE_APPROVE_TOKEN}
<kort begrunnelse>

eller

${RFB_CONTACT_JUDGE_REJECT_TOKEN}
<kort begrunnelse>

Ved minste tvil, svar ${RFB_CONTACT_JUDGE_REJECT_TOKEN}.`;

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 200,
        messages: [{ role: "user", content: prompt }],
      }),
    });
  } catch {
    return { approved: false, reason: "nettverksfeil under dommer-kall — avvist fail-closed" }; // never fabricate
  }

  if (!response.ok) {
    return { approved: false, reason: `dommer-API svarte status ${await describeJudgeHttpError("judgeRfbContactCandidate", response)} — avvist fail-closed` };
  }

  let result: any;
  try {
    result = await response.json();
  } catch {
    return { approved: false, reason: "ikke-parsbar JSON fra dommer-API — avvist fail-closed" };
  }

  const contentArr = Array.isArray(result?.content) ? result.content : [];
  const text = contentArr.find((c: any) => c?.type === "text")?.text;
  if (typeof text !== "string") {
    return { approved: false, reason: "uventet svarformat fra dommer-API — avvist fail-closed" };
  }

  const lines = text.trim().split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  const verdictToken = (lines[0] || "").toUpperCase();
  const reason = lines.slice(1).join(" ").trim();

  // Only the EXACT approve token approves. Anything else — the reject
  // token, an empty response, garbage, a token that merely CONTAINS the
  // approve word inside a longer sentence — is a reject. Fail-closed on any
  // ambiguity, never a silent approval.
  if (verdictToken === RFB_CONTACT_JUDGE_APPROVE_TOKEN) {
    return { approved: true, reason: reason || "godkjent av LLM-dommer" };
  }
  if (verdictToken === RFB_CONTACT_JUDGE_REJECT_TOKEN) {
    return { approved: false, reason: reason || "avvist av LLM-dommer" };
  }
  return { approved: false, reason: "uventet/tvetydig dommersvar — avvist fail-closed" };
}

export interface RfbContactCandidateGateResult {
  phone: string | null;
  email: string | null;
  phoneRejectedReason?: string;
  emailRejectedReason?: string;
}

// gateRfbContactCandidates is the single entry point POST /admin/homepage-
// provenance-batch (below) uses to turn extractPhone()/extractEmail()'s raw
// output into write-eligible values: a candidate must pass BOTH
// classifyRfbContactCandidateDefect (cheap, checked first — cost control,
// same "cheap filter before LLM call" posture as every other cascade gate in
// this codebase) AND judgeRfbContactCandidate (the LLM judge, given the
// page's own source context) to survive. Either rejecting is reported back
// exactly like "no candidate found" — the caller never sees a
// partially-trusted value. Factored out from the route handler so it is
// unit-testable directly, without needing the full HTTP route/DB fixture.
export async function gateRfbContactCandidates(params: {
  producerName: string;
  sourceContext: string;
  candidatePhone: string | null;
  candidateEmail: string | null;
}): Promise<RfbContactCandidateGateResult> {
  const { producerName, sourceContext, candidatePhone, candidateEmail } = params;
  const result: RfbContactCandidateGateResult = { phone: null, email: null };

  async function gateOne(fieldType: "phone" | "email", candidate: string | null): Promise<{ value: string | null; rejectedReason?: string }> {
    if (!candidate) return { value: null };
    const defect = classifyRfbContactCandidateDefect(fieldType, candidate);
    if (defect.defective) {
      return { value: null, rejectedReason: `backstop classifier: ${defect.reason ?? "flagged defective"}` };
    }
    const verdict = await judgeRfbContactCandidate({
      fieldType,
      candidate,
      sourceContext,
      businessName: producerName,
    });
    if (!verdict.approved) {
      return { value: null, rejectedReason: `LLM judge: ${verdict.reason ?? "avvist"}` };
    }
    return { value: candidate };
  }

  const [phoneOutcome, emailOutcome] = await Promise.all([
    gateOne("phone", candidatePhone),
    gateOne("email", candidateEmail),
  ]);
  result.phone = phoneOutcome.value;
  if (phoneOutcome.rejectedReason) result.phoneRejectedReason = phoneOutcome.rejectedReason;
  result.email = emailOutcome.value;
  if (emailOutcome.rejectedReason) result.emailRejectedReason = emailOutcome.rejectedReason;

  return result;
}

/** Country names that some pages print after the poststed ("3915 Porsgrunn
 *  Norway") — never part of the poststed. Case-insensitive. */
const ADDRESS_TRAILING_COUNTRY_WORDS = new Set(["norge", "norway"]);

/** Block-level tags whose open/close (and `<br>`/`<hr>`) mark a visual line
 *  break on the page. Everything else is flattened to a space. */
const ADDRESS_BLOCK_TAG_RE =
  /<\/?(?:br|hr|p|div|li|ul|ol|h[1-6]|td|th|tr|table|tbody|thead|tfoot|address|section|article|header|footer|nav|aside|main|dl|dt|dd|figure|figcaption|blockquote|form|fieldset)\b[^>]*>/gi;

/** Lower-case standalone street-type words ("Blybergs vei", "Kong Oscars
 *  gate") — the street NAME is then the word(s) in front of it. */
const ADDRESS_STREET_TYPE_WORDS = new Set([
  "vei", "veien", "veg", "vegen", "vn", "gate", "gata", "gaten", "gt",
  "plass", "plassen", "allé", "alle", "alléen", "alleen", "torg", "torget",
  "bakke", "bakken", "brygge", "brygga", "sti", "stien", "tun", "tunet", "hagen",
]);

/**
 * Flatten HTML to text for address extraction, keeping block boundaries as
 * "\n" (one line per visual line). Source whitespace (incl. raw newlines in
 * the HTML source) is collapsed to a space first, since it is not a visual
 * break; runs of blank lines collapse to a single "\n".
 */
function htmlToAddressText(html: string): string {
  return html
    .replace(/\s+/g, " ")
    .replace(ADDRESS_BLOCK_TAG_RE, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n[\n ]*/g, "\n");
}

/** Already-loaded Bring postnummerregister (postnummer -> poststed), or null.
 *  Never fetches — extractAddress is sync and runs inside batch requests. */
function cachedPostalRegistryForAddress(): Map<string, string> | null {
  try {
    const { getCachedPostalRegistry } =
      require("../services/agents-city-backfill") as typeof import("../services/agents-city-backfill");
    return getCachedPostalRegistry();
  } catch {
    return null;
  }
}

/**
 * Resolve the poststed against the registry name for its postcode. `lineRest`
 * is the page text from the poststed's first letter to the end of its line.
 * Returns the page's own spelling of the registry name (case-insensitive,
 * hyphen ≡ space), or — when the page carries only the registry name's first
 * word (e.g. "Kristiansand" for "KRISTIANSAND S") — that word; null when the
 * page's poststed does not match the registry name at all.
 */
function matchRegistryPoststed(lineRest: string, captured: string, registryName: string): string | null {
  const regWords = registryName.trim().split(/[\s-]+/).filter(Boolean);
  if (regWords.length === 0) return null;
  const escaped = regWords.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`^(${escaped.join("[ -]+")})(?![\\p{L}])`, "iu");
  const full = lineRest.match(re);
  if (full) return full[1];
  const firstCaptured = captured.split(" ")[0];
  if (firstCaptured.toLowerCase() === regWords[0].toLowerCase()) return firstCaptured;
  return null;
}

/**
 * Name-prefix guard (dev-request "uttrekk-adresse" Skive A). `streetName` is
 * the street text in front of the house number, on one line, after the
 * leading contact-label strip. Returns true when a producer/person name is
 * evidently glued in front of the street name, i.e.:
 *   (a) the last word is a lower-case standalone street type
 *       (ADDRESS_STREET_TYPE_WORDS, e.g. "vei"/"gate") and the words before it
 *       contain 2+ capitalised words — EXCEPT exactly two words whose second
 *       ends in a genitive "s" ("Kong Oscars gate", "Olav Kyrres gate"),
 *       which is a normal Norwegian street name; or
 *   (b) otherwise (compound street word, e.g. "Storgata", "Jordeshagen"),
 *       there are 2+ capitalised words in front of that last word
 *       ("Joel Simpson Storgata"). One leading capitalised word is allowed
 *       ("Øvre Slottsgate", "Nedre Storgata").
 * "Blybergs vei" (1 capitalised word + "vei") passes.
 */
function hasNamePrefixBeforeStreet(streetName: string): boolean {
  const tokens = streetName.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return false;
  const isCap = (w: string): boolean => /^[A-ZÆØÅ]/.test(w);
  const last = tokens[tokens.length - 1];
  const before = tokens.slice(0, -1);
  const capCount = before.filter(isCap).length;
  if (ADDRESS_STREET_TYPE_WORDS.has(last.toLowerCase()) && !isCap(last)) {
    if (capCount <= 1) return false;
    const genitivePair = before.length === 2 && capCount === 2 && /s$/.test(before[1]);
    return !genitivePair;
  }
  return capCount >= 2;
}

/**
 * Skive A (2026-11-01): only the clean «street nr, postnummer poststed» or
 * null. The HTML is flattened with block boundaries kept as line breaks
 * (htmlToAddressText):
 *   - the street cannot cross a line break (so a heading / company / person
 *     name on its own line above the street is never swallowed);
 *   - between house number and postcode: optional comma plus spaces or AT
 *     MOST ONE line break ("Storgata 120<br>3915 Porsgrunn");
 *   - the poststed cannot cross a line break; a trailing contact label or
 *     country word (Norge/Norway) is dropped;
 *   - if the Bring postnummerregister is ALREADY loaded in this process and
 *     knows the postcode, the poststed must match its registry name (an
 *     extra trailing word is dropped; a mismatch skips the candidate). The
 *     registry is never fetched from here;
 *   - a name prefix still in front of the street (hasNamePrefixBeforeStreet)
 *     ⇒ null — write nothing rather than a polluted address.
 */
export function extractAddress(html: string): string | null {
  const text = htmlToAddressText(html);
  // Pattern: <words> <number> [,] <spaces | one line break> <4 digits> <Title word(s)>
  const re =
    /([A-ZÆØÅ][a-zæøåA-ZÆØÅ ]{2,40}? +\d+[A-Za-z]?),?(?: *\n *| +)(\d{4}) +([A-ZÆØÅ][a-zæøå]+(?: +[A-ZÆØÅ][a-zæøå]+)?)/g;
  const registry = cachedPostalRegistryForAddress();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const words = m[3].trim().split(/\s+/);
    if (words.length > 1 && ADDRESS_CONTACT_LABELS.has(words[words.length - 1].toLowerCase())) {
      words.pop();
    }
    if (words.length > 1 && ADDRESS_TRAILING_COUNTRY_WORDS.has(words[words.length - 1].toLowerCase())) {
      words.pop();
    }
    if (ADDRESS_TRAILING_COUNTRY_WORDS.has(words[0].toLowerCase())) continue;
    let poststed = words.join(" ");
    const registryName = registry?.get(m[2]);
    if (registryName) {
      const poststedStart = m.index + m[0].length - m[3].length;
      const lineRest = text.slice(poststedStart).split("\n")[0];
      const resolved = matchRegistryPoststed(lineRest, poststed, registryName);
      if (!resolved) continue;
      poststed = resolved;
    }
    const rawStreet = m[1].trim();
    // dev-request 2026-10-01-rfb-adressenormalisering-c1: a date such as
    // "September 17, 2025 Sesongavslutning" fits the pattern (the year reads as a
    // postcode) — reject when the pre-postcode text is a month+day date.
    if (looksLikeDateText(rawStreet)) continue;
    const street = (stripLeadingContactLabel(rawStreet) ?? rawStreet).trim();
    // Sanity: skip obviously bad matches (< 10 chars of street part).
    if (street.length < 6) continue;
    const streetName = street.replace(/\s+\d+[A-Za-z]?$/, "");
    if (hasNamePrefixBeforeStreet(streetName)) return null;
    return `${street}, ${m[2]} ${poststed}`;
  }
  return null;
}

// ─── Headless-render fallback (dev-request 2026-08-14-fetch-vegg-headless-
// fallback, 2nd consumer) ───────────────────────────────────────────────────
//
// Same shared services/render-page.ts module already wired into RFB website
// discovery (admin-rfb-website-discovery.ts's tryRfbWebsiteCandidateHost) —
// here the analogous failure to escalate on is not a failed evidence match
// but a failed pageMentionsProducer ownership check: the plain fetch
// succeeded, but the page looks like a JS shell (shouldEscalateToRender) and
// the raw pre-script HTML never mentions the producer, so a headless
// re-render is tried before conceding `ownership_unverified`.
//
// Flag-gated, default OFF — mirrors this codebase's existing boolean-env-flag
// idiom (grep `process.env.\w+ === "true"`, e.g. admin-homepage-provenance-
// cohort.ts's HOMEPAGE_PARKING_DISABLED, RFB's RFB_WD_HEADLESS_FALLBACK_
// ENABLED). Unset/anything-other-than-the-literal-string-"true" = disabled =
// today's exact behaviour, zero regression risk.
function homepageProvenanceHeadlessFallbackEnabled(): boolean {
  return process.env.HOMEPAGE_PROVENANCE_HEADLESS_FALLBACK_ENABLED === "true";
}

// Deliberately BELOW render-page.ts's own DEFAULT_RENDER_TIMEOUT_MS (20s) —
// same reasoning as RFB's RFB_WD_RENDER_TIMEOUT_MS: this route walks a whole
// batch of agents, so a smaller per-render bound caps the worst-case
// wall-clock this still-rare, opt-in path can add to one call.
export const HOMEPAGE_PROVENANCE_RENDER_TIMEOUT_MS = 12_000;

// Same user-agent string the plain fetch below sends — the render must look
// like the same client, not a different crawler, to the target site.
const HOMEPAGE_PROVENANCE_FETCH_USER_AGENT = "Lokal-RFB-Scraper/1.0 (+https://rettfrabonden.com)";

// Test-only injection point for renderPage (mirrors RFB's
// __setRfbWdRenderPageImplForTesting, admin-rfb-website-discovery.ts): this
// codebase's esbuild/tsx toolchain compiles `import { renderPage } from ...`
// to a live binding that cannot be monkeypatched from OUTSIDE this module — a
// reference held INSIDE the module can still be swapped. Production code
// always leaves this null and gets the real renderPage (and therefore the
// real, lazily-imported playwright-core — `renderer_unavailable` wherever
// it isn't installed, exactly as documented in render-page.ts).
let renderPageImplForTesting: typeof renderPage | null = null;
export function __setRenderPageImplForTesting(impl: typeof renderPage | null): void {
  renderPageImplForTesting = impl;
}

/**
 * One per-agent outcome of the homepage-provenance batch. Exported for
 * runHomepageProvenanceBatch's in-process callers (the RFB nightly job's
 * homepage_provenance sub-step); the HTTP response is built from these and
 * never echoes them whole.
 */
export type HomepageProvenanceAgentOutcome =
  // dev-request 2026-07-13-enrichment-tynne-profiler-trust-score (item 2):
  // emailReplaced is additive/optional — true only when a JUNK stored email
  // was replaced by a newly extracted guarded value under low_quality mode
  // (see processAgent's write transaction below); absent/false for every
  // other outcome, including the pre-existing fill-if-empty path.
  // addressConflict (dev-request 2026-12-14 new-website chain): the page's
  // address differs from the stored one and was left as stored.
  | { agentId: string; status: "enriched"; fieldsFound: string[]; provenanceWritten: boolean; emailReplaced?: boolean; addressCorrected?: boolean; addressAdminCorrected?: boolean; addressConflict?: boolean }
  | { agentId: string; status: "no_data" }
  | { agentId: string; status: "ownership_unverified" }
  | { agentId: string; status: "fetch_error"; error: string }
  | { agentId: string; status: "not_found" };

export interface HomepageProvenanceBatchResult {
  /** The HTTP status POST /admin/homepage-provenance-batch answers with. */
  status: number;
  /** The exact JSON body the route sends. */
  body: any;
  /** Per-agent outcomes (empty on a 400 / write-pause answer). */
  outcomes: HomepageProvenanceAgentOutcome[];
}

/** Address comparison key for the conflict marker: case, spacing and punctuation ignored. */
function homepageAddressKey(v: string): string {
  return v.toLowerCase().replace(/[^0-9a-zæøå]+/g, "");
}

/**
 * The body of POST /admin/homepage-provenance-batch (moved out of the route
 * unchanged, dev-request 2026-12-14-rfb-nattjobb-ny-nettside-kjede): the
 * route (after its admin-key check) and the RFB nightly job's
 * homepage_provenance sub-step both call this. `reqBody` is the request body
 * ({ agentIds?, limit?, select? }). Every guard — selection, the enrichment
 * write-pause gate, ownership check, contact gate, write guards — is here.
 */
export async function runHomepageProvenanceBatch(reqBody: unknown): Promise<HomepageProvenanceBatchResult> {
  const { agentIds: bodyAgentIds, limit: limitRaw, select: selectRaw } = reqBody as {
    agentIds?: unknown;
    limit?: unknown;
    select?: unknown;
  };
  const limit = Math.min(
    typeof limitRaw === "number" && limitRaw > 0 ? Math.floor(limitRaw) : 25,
    100
  );

  const db = getDb();
  let targetIds: string[];

  // dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction:
  // both auto-select paths skip agents parked by 3 consecutive fetch failures
  // (homepage_unreachable_since set in processAgent below) until 30 days have
  // passed — retried monthly, not burned daily. Explicit agentIds is NOT
  // filtered (explicit targeting is the trusted path). Env read at request
  // time so the rollback flag works without a restart.
  const parkingExclusion = process.env.HOMEPAGE_PARKING_DISABLED === "true"
    ? ""
    : `AND (k.homepage_unreachable_since IS NULL OR k.homepage_unreachable_since <= datetime('now','-30 days'))`;

  // dev-request 2026-07-19-enrichment-selector-rotasjon-no-yield-backoff:
  // separate, additive backoff for the default auto-select's "fetched fine,
  // nothing extractable / wrong-entity" cohort (no_yield_streak) — distinct
  // from the fetch-FAILURE parking above. 3 consecutive no-yield outcomes
  // rest the agent for NO_YIELD_BACKOFF_DAYS days (default 14, env-configurable,
  // parsed defensively same as OUTREACH_COOLDOWN_DAYS in crm.ts). A single
  // subsequent 'enriched' outcome resets no_yield_streak to 0, which alone
  // clears the exclusion (no separate "cleared" column needed).
  // Follow-up slice (orch-pr-wrongentity): wrong_entity_streak gets the exact
  // same treatment (independent counter, same NO_YIELD_BACKOFF_DAYS window —
  // no new env var) because a wrong-site mismatch never resolves itself
  // either, so without this the same small wrong_entity cohort gets
  // reselected forever once the rest of the universe is resting. A row is
  // now excluded if EITHER streak has reached 3 and the row isn't yet
  // stale-enough to be exempt (renamed to backoffExclusion since it covers
  // both streaks).
  const noYieldBackoffDays = Math.max(
    1,
    parseInt(String(process.env.NO_YIELD_BACKOFF_DAYS ?? "14"), 10) || 14,
  );
  const backoffExclusion =
    `AND ((k.no_yield_streak < 3 AND k.wrong_entity_streak < 3) ` +
    `OR k.last_enrichment_attempt_at IS NULL ` +
    `OR k.last_enrichment_attempt_at <= datetime('now','-${noYieldBackoffDays} days'))`;

  if (Array.isArray(bodyAgentIds) && bodyAgentIds.length > 0) {
    // Explicit list — trust the caller, just cap it.
    targetIds = (bodyAgentIds as unknown[])
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      .map((id) => id.trim())
      .slice(0, limit);
  } else if (
    selectRaw !== undefined &&
    selectRaw !== "verified_no_email" &&
    selectRaw !== "low_quality"
  ) {
    // An admin endpoint driven by autonomous routines must not silently run
    // the wrong cohort on a typo'd select value — reject instead of falling
    // through to the default auto-select (PR #248 review finding).
    return {
      status: 400,
      body: {
        error: `Ukjent select-verdi: ${String(selectRaw)}. Gyldige: "verified_no_email", "low_quality" (eller utelat feltet for standard auto-select).`,
      },
      outcomes: [],
    };
  } else if (selectRaw === "verified_no_email") {
    // select:"verified_no_email" — verified agents the default auto-select can
    // never reach (it only targets pre-verification statuses): email column
    // still empty, homepage on file. Same reachable-first ordering idiom as
    // the default query (but NULLIF on website so an empty-string website
    // falls through to a.url here the same way processAgent's own fallback
    // does — an '' website must not burn a LIMIT slot unprocessably). The
    // pipeline's existing own-domain/aggregator email guards apply unchanged
    // downstream.
    const rows = db
      .prepare(
        `SELECT k.agent_id, COALESCE(NULLIF(k.website, ''), a.url) AS homepage_url
           FROM agent_knowledge k
           JOIN agents a ON a.id = k.agent_id
          WHERE k.verification_status = 'verified'
            AND (k.email IS NULL OR k.email = '')
            AND (k.website IS NOT NULL AND k.website != '' OR a.url IS NOT NULL AND a.url != '')
            ${parkingExclusion}
          ORDER BY
            CASE WHEN k.url_last_status BETWEEN 200 AND 399 THEN 0 ELSE 1 END,
            k.updated_at ASC
          LIMIT ?`
      )
      .all(limit) as Array<{ agent_id: string; homepage_url: string | null }>;
    targetIds = rows
      .filter((r) => r.homepage_url && r.homepage_url.trim())
      .map((r) => r.agent_id);
  } else if (selectRaw === "low_quality") {
    // dev-request 2026-07-13-enrichment-tynne-profiler-trust-score (item 1 +
    // 3 of that spec; items 2/4/5 are separate slices — see this handler's
    // module doc comment / PR description for the exact scope split):
    // opt-in cohort that targets agents that are ALREADY past the default
    // auto-select's "lacks a homepage Tier-A source" gate but whose data is
    // actually bad — Daniel: "du kan bruke blant annet trust score til å
    // finne profiler som er dårlige. bruk hjemmeside som source." Ranked
    // worst-first by a composite of agents.trust_score (dominant term),
    // field-level junk signals (placeholder/invalid email via isJunkEmail,
    // boilerplate/nav-junk description via isJunkDescription), and thinness
    // (agent_knowledge.about / .products still empty). Deliberately does NOT
    // require field_provenance to lack a "homepage" source — a "rich"-
    // looking-but-bad agent that already HAS a stale/junk homepage source is
    // exactly this cohort's target, so that restriction would exclude the
    // agents this mode exists to re-select. Keeps the SAME no_yield/
    // wrong_entity backoff + dead-homepage parking as the default auto-select
    // (still the correct "don't reselect a hopeless agent" guard for this
    // cohort too) and the umbrella exclusion (existing file-wide safety
    // invariant — the default auto-select above doesn't need one because
    // umbrella agents never carry the pre-verification verification_status
    // values it gates on, but this mode has no such incidental protection so
    // it is stated explicitly).
    const LOW_QUALITY_TRUST_THRESHOLD = 0.5; // mirrors the dev-request's own "<~0.5 = candidate" framing
    // Bound the SQL fetch to the worst-trust-score rows before doing the
    // junk/thinness re-rank in JS (isJunkEmail/isJunkDescription aren't SQL-
    // expressible) — an indexed-adjacent ORDER BY + LIMIT scan rather than a
    // full-table JS sort over the whole low-trust-score cohort.
    const LOW_QUALITY_CANDIDATE_CAP = 1000;
    const candidates = db
      .prepare(
        `SELECT k.agent_id AS agent_id,
                COALESCE(k.website, a.url) AS homepage_url,
                a.trust_score AS trust_score,
                a.description AS description,
                a.contact_email AS contact_email,
                k.email AS knowledge_email,
                k.about AS about,
                k.products AS products,
                k.last_enrichment_attempt_at AS last_enrichment_attempt_at
           FROM agent_knowledge k
           JOIN agents a ON a.id = k.agent_id
          WHERE a.umbrella_type IS NULL
            AND a.trust_score < ?
            AND (k.website IS NOT NULL AND k.website != '' OR a.url IS NOT NULL AND a.url != '')
            ${parkingExclusion}
            ${backoffExclusion}
          ORDER BY a.trust_score ASC
          LIMIT ?`
      )
      .all(LOW_QUALITY_TRUST_THRESHOLD, LOW_QUALITY_CANDIDATE_CAP) as Array<{
      agent_id: string;
      homepage_url: string | null;
      trust_score: number;
      description: string | null;
      contact_email: string | null;
      knowledge_email: string | null;
      about: string | null;
      products: string | null;
      last_enrichment_attempt_at: string | null;
    }>;

    // Thinness: the two "core" enrichable agent_knowledge fields (about text,
    // products list) are still empty — the literal "tynne profiler" (thin
    // profiles) reading from the dev-request title.
    const isThinKnowledge = (about: string | null, productsJson: string | null): boolean => {
      const aboutEmpty = !about || !about.trim();
      let productsEmpty = true;
      try {
        const arr = JSON.parse(productsJson || "[]");
        productsEmpty = !Array.isArray(arr) || arr.length === 0;
      } catch {
        productsEmpty = true;
      }
      return aboutEmpty || productsEmpty;
    };

    targetIds = candidates
      .filter((r) => r.homepage_url && r.homepage_url.trim())
      .map((r) => {
        const emailForJunkCheck =
          r.knowledge_email && r.knowledge_email.trim() ? r.knowledge_email : r.contact_email;
        const junkSignalCount =
          (isJunkEmail(emailForJunkCheck) ? 1 : 0) +
          (isJunkDescription(r.description) ? 1 : 0) +
          (isThinKnowledge(r.about, r.products) ? 1 : 0);
        return { ...r, junkSignalCount };
      })
      .sort((a, b) => {
        // Primary: worst (lowest) trust_score first — the dominant term.
        if (a.trust_score !== b.trust_score) return a.trust_score - b.trust_score;
        // Tie-break 1: more junk/thinness signals first (worse profile).
        if (a.junkSignalCount !== b.junkSignalCount) return b.junkSignalCount - a.junkSignalCount;
        // Tie-break 2: same rotation-fairness idiom as the default auto-
        // select below — never-attempted (NULL) first, then oldest attempt
        // first — so this cohort rotates through its full membership too,
        // not just its worst-scoring head, once no_yield/wrong_entity outcomes
        // start accumulating on the same agents.
        const aAt = a.last_enrichment_attempt_at;
        const bAt = b.last_enrichment_attempt_at;
        if (aAt === null || bAt === null) {
          if (aAt === bAt) return 0;
          return aAt === null ? -1 : 1;
        }
        return aAt < bAt ? -1 : aAt > bAt ? 1 : 0;
      })
      .slice(0, limit)
      .map((r) => r.agent_id);
  } else {
    // Auto-select: agents with a website, some enrichment data, whose
    // verification_status indicates they need more enrichment, and whose
    // homepage has NOT yet been used for a contact field.
    // dev-request 2026-10-28-rfb-uttrekk-adresse-og-hjemmeside-forverring
    // (AC4, skive C1): the exclusion used to be `field_provenance NOT LIKE
    // '%"homepage"%'` — any homepage source on any field. applyRfbAgentWebsite
    // writes a homepage source on `website` only (and the thin-profile text
    // writer on `about`/`description`), so a profile that just got its website
    // was never picked for contact extraction. Only a homepage source on
    // address/phone/email (the fields this batch extracts) excludes now;
    // NULL, '{}' and malformed JSON stay selectable. Shared with
    // GET /admin/homepage-provenance-cohort and pool-blocker-explain via
    // services/homepage-contact-provenance.ts.
    const rows = db
      .prepare(
        `SELECT k.agent_id, COALESCE(k.website, a.url) AS homepage_url
           FROM agent_knowledge k
           JOIN agents a ON a.id = k.agent_id
          WHERE k.verification_status IN ('data_insufficient', 'review_required', 'pending_verify')
            AND (k.website IS NOT NULL AND k.website != '' OR a.url IS NOT NULL AND a.url != '')
            AND k.about IS NOT NULL AND k.about != ''
            ${HOMEPAGE_CONTACT_PROVENANCE_EXCLUSION_SQL}
            ${parkingExclusion}
            ${backoffExclusion}
          -- orch-pr-20260625-1 (controller-handoff 2026-06-24-lokal-agent-enrichment-2
          --   + companion -homepage-fetch-wall-1): order REACHABLE homepages first so the
          --   batch stops re-selecting the same dead-URL TIER-1 cohort every run. Pure
          --   ordering change (no row excluded -> outreach_pool candidate set unchanged);
          --   reachable = url_last_status 2xx/3xx (same predicate as init.ts pool gate).
          -- dev-request 2026-07-19-enrichment-selector-rotasjon-no-yield-backoff:
          --   within each reachability tier, order by last_enrichment_attempt_at ASC
          --   (never-attempted NULLs first — same "(x IS NOT NULL), x ASC" idiom as
          --   selectProvidersForContentRefresh in experience-store.ts) instead of
          --   updated_at, so a fetch that yields nothing but touches no other column
          --   still rotates to the back of the queue instead of being reselected
          --   forever.
          ORDER BY
            CASE WHEN k.url_last_status BETWEEN 200 AND 399 THEN 0 ELSE 1 END,
            (k.last_enrichment_attempt_at IS NOT NULL), k.last_enrichment_attempt_at ASC
          LIMIT ?`
      )
      .all(limit) as Array<{ agent_id: string; homepage_url: string | null }>;
    targetIds = rows
      .filter((r) => r.homepage_url && r.homepage_url.trim())
      .map((r) => r.agent_id);
  }

  // ── Enrichment write-pause gate (dev-request 2026-08-20-enrichment-write-
  // pause-mekanisk-gjerde; PR review finding 1) ─────────────────────────────
  // `lokal-agent-enrichment` calls this in PHASE 2B/2D (SKILL:
  // `POST $BASE/api/marketplace/admin/homepage-provenance-batch`); it writes
  // agent_knowledge email/phone/address + field_provenance. Placed HERE rather
  // than at the top of the handler on purpose: the two auto-select modes learn
  // WHICH agents they will touch only after the selection query above, and the
  // gate must judge the verticals actually about to be written, not just the
  // ones the caller happened to name. Everything above this line is pure
  // SELECT — zero rows change on a rejection. Gated per-REQUEST (any paused
  // vertical in the batch blocks the whole batch), and before the first
  // outbound homepage fetch, so a paused run also does no crawling.
  {
    const pauseBlock = enrichmentWritePauseBlockForAgents(getDb, targetIds);
    if (pauseBlock) {
      return { status: ENRICHMENT_WRITE_PAUSE_HTTP_STATUS, body: pauseBlock, outcomes: [] };
    }
  }

  // dev-request 2026-07-13-enrichment-tynne-profiler-trust-score (item 3):
  // gates the post-write trust_score recompute below to the low_quality mode
  // only — every other select path already gets its trust_score refreshed on
  // the next periodic recalculateAll() sweep, same as today.
  const isLowQualityMode = selectRaw === "low_quality";

  // ── Norwegian contact-field extractors ───────────────────────────────────
  // extractEmail() moved to module scope (2026-08-17, W34 breach fix) so it
  // can be unit-tested the same way as extractPhone/extractAddress — it took
  // no closure state from this handler (only its `html` parameter), so this
  // is a pure relocation, not a behavior change. See its definition above,
  // near extractPhone/extractAddress.

  /**
   * Extract visible page text (title + headings + de-tagged body) for the
   * website-ownership name-match (Guard #1). Strips <script>/<style>, decodes a
   * few common entities, collapses whitespace, and caps length so a huge page
   * doesn't blow up the regex check.
   */
  function extractPageText(rawHtml: string): string {
    let h = rawHtml;
    // Pull the <title> explicitly so it survives tag-stripping prominence.
    const titleMatch = h.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1] : "";
    // Drop script/style blocks entirely.
    h = h.replace(/<script[\s\S]*?<\/script>/gi, " ")
         .replace(/<style[\s\S]*?<\/style>/gi, " ");
    const body = h
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&aelig;/gi, "æ").replace(/&oslash;/gi, "ø").replace(/&aring;/gi, "å")
      .replace(/\s+/g, " ");
    return `${title} ${body}`.slice(0, 200_000);
  }

  // ── Per-agent processing ─────────────────────────────────────────────────

  const CONCURRENCY = 3;
  const FETCH_TIMEOUT_MS = 10_000;

  type AgentOutcome = HomepageProvenanceAgentOutcome;

  // dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction:
  // dead-cohort parking. Every fetch failure increments
  // homepage_fetch_attempts; at PARK_AFTER_ATTEMPTS consecutive failures the
  // agent is parked (homepage_unreachable_since stamped) and excluded from
  // both auto-select paths for 30 days. Any successful fetch fully resets
  // the counter. parked_now (in the response) names the agents that crossed
  // the threshold during THIS run so enrichment reports can list them.
  const PARK_AFTER_ATTEMPTS = 3;
  const PARK_BACKOFF_MS = 30 * 86_400_000;
  const parkedNow: string[] = [];

  // Per-call headless-fallback counters (dev-request 2026-08-14-fetch-vegg-
  // headless-fallback, 2nd consumer) — purely additive observability, same
  // shape as RFB website discovery's RfbWdFallbackCounters.
  const fallbackCounters = { attempted: 0, verified: 0 };

  function recordHomepageFetchFailure(agentId: string): void {
    // dev-request 2026-07-19-enrichment-selector-rotasjon-no-yield-backoff:
    // stamp attempt/outcome in the SAME statement that already increments
    // homepage_fetch_attempts (no extra round-trip) — additive observability
    // alongside the existing fetch-failure counter, does not alter it.
    db.prepare(
      "UPDATE agent_knowledge SET homepage_fetch_attempts = homepage_fetch_attempts + 1, " +
      "last_enrichment_attempt_at = ?, last_enrichment_outcome = 'fetch_failed' WHERE agent_id = ?"
    ).run(new Date().toISOString(), agentId);
    const row = db
      .prepare(
        "SELECT homepage_fetch_attempts, homepage_unreachable_since FROM agent_knowledge WHERE agent_id = ?"
      )
      .get(agentId) as
      | { homepage_fetch_attempts: number; homepage_unreachable_since: string | null }
      | undefined;
    if (row && row.homepage_fetch_attempts >= PARK_AFTER_ATTEMPTS) {
      // Stamp when not yet parked — or RE-STAMP when the 30-day backoff has
      // expired and the retry failed again. Without the re-stamp, the stale
      // timestamp keeps satisfying the exclusion clause's `<= now-30d`
      // forever, so a still-dead agent would revert to being selected every
      // run after its first backoff cycle (PR #248 review blocker).
      const since = row.homepage_unreachable_since;
      const expired = since !== null && Date.parse(since) <= Date.now() - PARK_BACKOFF_MS;
      if (!since || expired) {
        db.prepare(
          "UPDATE agent_knowledge SET homepage_unreachable_since = ? WHERE agent_id = ?"
        ).run(new Date().toISOString(), agentId);
        parkedNow.push(agentId);
      }
    }
  }

  async function processAgent(agentId: string): Promise<AgentOutcome> {
    // Look up homepage URL (prefer agent_knowledge.website, fall back to agents.url).
    const kRow = db
      .prepare(
        "SELECT website, address, phone, email, field_provenance FROM agent_knowledge WHERE agent_id = ?"
      )
      .get(agentId) as
      | { website: string | null; address: string | null; phone: string | null; email: string | null; field_provenance: string | null }
      | undefined;

    const agentRow = db
      .prepare("SELECT url, name FROM agents WHERE id = ?")
      .get(agentId) as { url: string | null; name: string | null } | undefined;

    if (!kRow) return { agentId, status: "not_found" };

    const homepageUrl = (kRow.website && kRow.website.trim())
      ? kRow.website.trim()
      : (agentRow?.url && agentRow.url.trim() ? agentRow.url.trim() : null);

    if (!homepageUrl) return { agentId, status: "no_data" };

    // Ensure URL has a scheme.
    const fetchUrl = /^https?:\/\//i.test(homepageUrl)
      ? homepageUrl
      : `https://${homepageUrl}`;

    // Fetch homepage HTML server-side.
    let html: string;
    try {
      const resp = await fetch(fetchUrl, {
        redirect: "follow",
        headers: {
          "User-Agent": "Lokal-RFB-Scraper/1.0 (+https://rettfrabonden.com)",
          Accept: "text/html,application/xhtml+xml",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!resp.ok) {
        recordHomepageFetchFailure(agentId);
        return {
          agentId,
          status: "fetch_error",
          error: `HTTP ${resp.status} for ${fetchUrl}`,
        };
      }
      html = await resp.text();
    } catch (fetchErr: any) {
      recordHomepageFetchFailure(agentId);
      return {
        agentId,
        status: "fetch_error",
        error: fetchErr?.message ?? String(fetchErr),
      };
    }

    // Successful fetch — reset the parking counter before any extraction, so
    // a reachable homepage never accumulates stale failure attempts.
    db.prepare(
      "UPDATE agent_knowledge SET homepage_fetch_attempts = 0, homepage_unreachable_since = NULL WHERE agent_id = ?"
    ).run(agentId);

    // ── Guard #1: website-ownership name-match (orchestrator-pr-16) ──────────
    // Before recording ANY homepage (Tier-A) provenance from this page, verify
    // the producer's own name is actually reflected by the page/host. This is
    // the wrong-entity fix: "Grette Andelslandbruk" was anchored to
    // grettegaard.no (Grette *Gård* — a different business). When the page does
    // not mention the producer, we do NOT trust it as the producer's own site:
    // we omit the homepage provenance and stamp website_ownership:"unverified"
    // so the verifier quarantines the agent from the pool (advisory — the
    // producer is never deleted and contactability is untouched).
    const producerName = (agentRow?.name ?? "").toString().trim();

    // Extract contact fields + run the ownership check on a given HTML/url
    // pair. Factored out so the SAME logic runs once on the plain-fetched
    // html and, only on headless-fallback escalation below, a second time on
    // rendered html — never a copy-pasted duplicate block.
    function extractAndVerifyOwnership(pageHtml: string, pageUrl: string) {
      const email = extractEmail(pageHtml);
      const phone = extractPhone(pageHtml);
      const address = extractAddress(pageHtml);
      const pageText = extractPageText(pageHtml);
      const verified = producerName
        ? pageMentionsProducer(producerName, { pageText, host: pageUrl })
        : true; // no name on file → cannot judge → conservative (do not downgrade)
      return { email, phone, address, pageText, verified };
    }

    let extraction = extractAndVerifyOwnership(html, fetchUrl);
    // Tracks which URL the (eventually accepted) extraction actually came
    // from — the original fetchUrl unless a headless-render escalation below
    // both succeeds AND newly verifies ownership, in which case every
    // downstream provenance write must use the RENDERED page's final URL.
    let effectiveUrl = fetchUrl;

    // ── Headless-render fallback (flag-gated, default OFF) ──────────────────
    // Only for a page that (a) already fetched fine, (b) really did fail the
    // plain ownership check, and (c) really does look like a JS shell — never
    // a blanket retry of every ownership miss. Mirrors RFB website
    // discovery's tryRfbWebsiteCandidateHost escalation exactly, minus the
    // host-exclusion re-check (this route has no host-exclusion mechanism for
    // homepageUrl — none is invented here).
    if (
      !extraction.verified &&
      homepageProvenanceHeadlessFallbackEnabled() &&
      shouldEscalateToRender(html)
    ) {
      fallbackCounters.attempted++;
      const renderFn = renderPageImplForTesting ?? renderPage;
      const rendered = await renderFn(fetchUrl, {
        userAgent: HOMEPAGE_PROVENANCE_FETCH_USER_AGENT,
        timeoutMs: HOMEPAGE_PROVENANCE_RENDER_TIMEOUT_MS,
      });
      if (rendered.ok) {
        const renderedExtraction = extractAndVerifyOwnership(rendered.html, rendered.finalUrl);
        if (renderedExtraction.verified) {
          fallbackCounters.verified++;
          extraction = renderedExtraction;
          effectiveUrl = rendered.finalUrl;
        }
      }
      // !rendered.ok (including `renderer_unavailable` — this machine simply
      // cannot render, never a statement about the site) or render succeeded
      // but still didn't verify: fall through to the exact same
      // `ownership_unverified` outcome as if no fallback had ever been
      // attempted. Never a throw, never an extra negative signal recorded
      // against the producer.
    }

    const { email: extractedEmail, phone: extractedPhone, address: extractedAddress, pageText: extractedPageText, verified: ownershipVerified } = extraction;

    if (!ownershipVerified) {
      // Record an advisory marker (no homepage provenance written). Merge into
      // the existing field_provenance under a reserved key so the verifier /
      // admin tooling can see why this site was not trusted.
      const nowIsoU = new Date().toISOString();
      let existingProvU: Record<string, unknown> = {};
      if (kRow.field_provenance) {
        try {
          const parsed = JSON.parse(kRow.field_provenance);
          if (parsed && typeof parsed === "object") existingProvU = parsed as Record<string, unknown>;
        } catch { /* tolerate junk */ }
      }
      existingProvU.website_ownership = {
        status: "unverified",
        reason: "homepage_name_mismatch",
        url: fetchUrl,
        checked_at: nowIsoU,
      };
      // dev-request 2026-07-19-enrichment-selector-rotasjon-no-yield-backoff:
      // this branch already writes a row (field_provenance/updated_at), so
      // batch the attempt/outcome stamp into the same UPDATE. Outcome is
      // 'wrong_entity' (the real, reachable branch for that value in this
      // handler) — deliberately NOT counted toward no_yield_streak, since the
      // no-yield backoff is scoped to "fetched fine, nothing extractable",
      // not "fetched fine, wrong site"; this agent still rotates via
      // last_enrichment_attempt_at ASC same as every other outcome.
      // Follow-up slice (orch-pr-wrongentity): a wrong-site mismatch never
      // resolves itself on its own (same wrong site, forever), so it needs
      // its own independent streak/backoff here — wrong_entity_streak.
      db.prepare(
        "UPDATE agent_knowledge SET field_provenance = ?, updated_at = ?, " +
        "last_enrichment_attempt_at = ?, last_enrichment_outcome = 'wrong_entity', " +
        "wrong_entity_streak = COALESCE(wrong_entity_streak, 0) + 1 WHERE agent_id = ?"
      ).run(JSON.stringify(existingProvU), nowIsoU, nowIsoU, agentId);
      console.log(
        `[homepage-provenance] ${agentId} (${producerName}) website ownership UNVERIFIED for ${fetchUrl} — page does not mention producer; homepage source NOT recorded`
      );
      return { agentId, status: "ownership_unverified" };
    }

    // dev-request 2026-08-19-rfb-kontakt-llm-dommer (W34 breach follow-up,
    // platform-alerts/2026-08-17-rfb-enrichment-spotcheck-breach.md): every
    // raw phone/email candidate extractPhone()/extractEmail() produced above
    // must ALSO clear gateRfbContactCandidates (backstop classifier + LLM
    // judge, both defined above near extractPhone/extractEmail) before it is
    // eligible to be written below. Run only in this (ownership-verified)
    // branch — a wrong-entity page's candidates are already discarded above
    // and never reach this LLM call, so no cost is spent judging them. A
    // rejected candidate is treated EXACTLY like extractPhone/extractEmail
    // having found nothing: `gated.phone`/`gated.email` is null, so it never
    // enters incomingProv below and the existing "no candidate found" shape
    // (no field written, no fieldsFound entry) fires unchanged. The rejection
    // reason is logged in the same console.log style as the website-ownership
    // UNVERIFIED log just above.
    const contactGate = await gateRfbContactCandidates({
      producerName,
      sourceContext: extractedPageText,
      candidatePhone: extractedPhone,
      candidateEmail: extractedEmail,
    });
    if (extractedPhone && !contactGate.phone) {
      console.log(
        `[homepage-provenance] ${agentId} (${producerName}) phone candidate "${extractedPhone}" REJECTED by contact gate for ${effectiveUrl} — ${contactGate.phoneRejectedReason ?? "unknown reason"}; not written`
      );
    }
    if (extractedEmail && !contactGate.email) {
      console.log(
        `[homepage-provenance] ${agentId} (${producerName}) email candidate "${extractedEmail}" REJECTED by contact gate for ${effectiveUrl} — ${contactGate.emailRejectedReason ?? "unknown reason"}; not written`
      );
    }
    const gatedEmail = contactGate.email;
    const gatedPhone = contactGate.phone;

    const nowIso = new Date().toISOString();

    // Build the incoming provenance payload (wrapped shape accepted by mergeFieldProvenance).
    const incomingProv: Record<string, { sources: Array<{ source_type: string; value: string; fetched_at: string; source_url: string }> }> = {};

    // orch-PR-20260614-7: guard — only accept this email if it belongs to the
    // producer's own domain, a personal/ISP freemail account, AND is not a
    // known aggregator/directory host (e.g. bondensmarked.no, hanen.no).
    // Without this guard, aggregator emails embedded on their directory pages
    // (which happen to share the producer's URL) would be written as the
    // producer's contact — and different-company emails from contaminated pages
    // (the Eidsmo distributor case) would silently overwrite correct data.
    // gatedEmail (not extractedEmail) — must already have cleared the
    // contact gate above.
    if (gatedEmail && isAcceptableHomepageEmail(gatedEmail, effectiveUrl)) {
      incomingProv.email = {
        sources: [{ source_type: "homepage", value: gatedEmail, fetched_at: nowIso, source_url: effectiveUrl }],
      };
    }
    if (gatedPhone) {
      incomingProv.phone = {
        sources: [{ source_type: "homepage", value: gatedPhone, fetched_at: nowIso, source_url: effectiveUrl }],
      };
    }
    if (extractedAddress) {
      incomingProv.address = {
        sources: [{ source_type: "homepage", value: extractedAddress, fetched_at: nowIso, source_url: effectiveUrl }],
      };
    }

    const fieldsFound = Object.keys(incomingProv);
    if (fieldsFound.length === 0) {
      // dev-request 2026-07-19-enrichment-selector-rotasjon-no-yield-backoff:
      // this is the exact selector-starvation bug — homepage fetched fine but
      // nothing extractable, and previously NOTHING was written here (not even
      // updated_at), so this agent sorted "least recently touched" forever
      // and got reselected on every single call. Stamp the attempt + outcome
      // and bump no_yield_streak so 3 consecutive no-yield outcomes trigger
      // the NO_YIELD_BACKOFF_DAYS rest period (selector WHERE clause above).
      db.prepare(
        "UPDATE agent_knowledge SET last_enrichment_attempt_at = ?, last_enrichment_outcome = 'no_yield', " +
        "no_yield_streak = COALESCE(no_yield_streak, 0) + 1 WHERE agent_id = ?"
      ).run(nowIso, agentId);
      return { agentId, status: "no_data" };
    }

    // Parse existing provenance, merge, write back.
    let existingProv: Record<string, unknown> = {};
    if (kRow.field_provenance) {
      try {
        const parsed = JSON.parse(kRow.field_provenance);
        if (parsed && typeof parsed === "object") existingProv = parsed as Record<string, unknown>;
      } catch { /* tolerate junk */ }
    }

    const mergedProv = mergeFieldProvenance(existingProv, incomingProv);
    const provJson = JSON.stringify(mergedProv);

    // dev-request 2026-07-13-enrichment-tynne-profiler-trust-score (item 2):
    // lazily-fetched curated-field lock cache — knowledgeService.getCuratedFields
    // is a cheap indexed SELECT (same cost class as the kRow lookup above), but
    // only agents that actually reach the junk-email-replacement branch below
    // need it, so it's fetched at most once per call, on demand, rather than
    // unconditionally for every agent processed.
    let curatedFieldsCache: ReturnType<typeof knowledgeService.getCuratedFields> | null = null;
    let emailReplaced = false;
    let addressCorrected = false;
    let addressAdminCorrected = false;
    // RFB nightly new-website chain (dev-request 2026-12-14): the page's
    // address differs from a stored one and was NOT written (not a road-only
    // correction). Internal only — never part of the HTTP response.
    let addressConflict = false;

    // dev-request 2026-09-01-rfb-pending-verify-unpark-lever (Daniel Alternativ B,
    // write-site (g)): mirrors write-site (f)'s already-fixed provenanceChanged
    // guard in POST /admin/google-rating-batch EXACTLY — compare the merged
    // provenance against the canonical re-merge of the existing provenance alone,
    // so a repeated homepage answer with the SAME value (no new provenance entry)
    // doesn't read as "changed" by shape alone. existingProv/provJson are the
    // same values computed just above.
    const provenanceChanged =
      JSON.stringify(mergeFieldProvenance(existingProv, {})) !== provJson;

    // Optionally back-fill empty columns (mirrors google-rating-batch: only write if column empty).
    const tx = db.transaction(() => {
      const sets: string[] = [];
      const params: unknown[] = [];
      // dev-request 2026-09-01-rfb-pending-verify-unpark-lever (write-site (g)):
      // tracks whether ANY of phone/address/email actually got a real column
      // write below — used (together with provenanceChanged) to gate
      // field_provenance/updated_at/data_enriched_at further down so a call that
      // extracted fields but wrote NOTHING new (fieldsFound.length > 0 yet every
      // value byte-identical to what's already stored) is a true no-op, same
      // class of bug write-site (f) had before its own fix.
      let columnWritten = false;

      const currPhone = (kRow.phone ?? "").toString().trim();
      const currAddr = (kRow.address ?? "").toString().trim();
      const currEmail = (kRow.email ?? "").toString().trim();

      // dev-request 2026-11-30 (point 6): not the number an admin removed.
      if (!currPhone && gatedPhone && !adminRemovedPhoneBlocks(db, agentId, gatedPhone)) {
        sets.push("phone = ?");
        params.push(gatedPhone);
        columnWritten = true;
      }
      if (!currAddr && extractedAddress && adminCorrectedAddressBlocks(db, agentId, extractedAddress)) {
        // dev-request 2026-12-22-rfb-feil-adresser-fra-navnesok: removed with
        // content-correction — not filled again (provenance is still merged).
        addressAdminCorrected = true;
      } else if (!currAddr && extractedAddress) {
        sets.push("address = ?");
        params.push(extractedAddress);
        columnWritten = true;
      } else if (currAddr && extractedAddress) {
        // W40 write guards (Kvestad Sideri): the homepage's street address
        // with a house number corrects a road-designation-only stored value.
        if (curatedFieldsCache === null) curatedFieldsCache = knowledgeService.getCuratedFields(agentId);
        if (
          canCorrectRoadOnlyAddress({
            currAddr,
            incoming: extractedAddress,
            incomingSourceType: "homepage",
            ownName: producerName,
            existingAddressProvenance: existingProv.address,
            isCurated: !!curatedFieldsCache["address"],
          })
        ) {
          // dev-request 2026-11-08-rfb-adresse-skriveveier-respekterer-admin-
          // retting: never over an address a person corrected with
          // content-correction (provenance is still merged as before).
          if (adminCorrectedAddressBlocks(db, agentId, extractedAddress)) {
            addressAdminCorrected = true;
          } else {
            sets.push("address = ?");
            params.push(extractedAddress);
            columnWritten = true;
            addressCorrected = true;
            invalidateAgentGeocode(db, agentId);
          }
        }
        if (!addressCorrected && homepageAddressKey(currAddr) !== homepageAddressKey(extractedAddress)) {
          addressConflict = true;
        }
      }
      // orch-pr-<N> (2026-07-05): mirrors the phone/address backfill above.
      // Without this, an extracted+guarded email only ever lands in
      // field_provenance JSON, never in agent_knowledge.email — the exact
      // column outreach_ready_pool's VIEW gates on (k.email IS NOT NULL).
      // Root cause of outreach_pool_added being stuck at 0 despite this batch
      // "succeeding" (controller-handoff 2026-07-05-lokal-agent-enrichment-
      // email-acquisition-1.md).
      if (!currEmail && incomingProv.email) {
        sets.push("email = ?");
        params.push(incomingProv.email.sources[0].value);
        columnWritten = true;
      } else if (
        // dev-request 2026-07-13-enrichment-tynne-profiler-trust-score (item 2):
        // low_quality mode only — a NON-empty stored email that is itself
        // JUNK (isJunkEmail; e.g. "info@example.com") gets REPLACED by a
        // newly extracted, guarded, DIFFERENT value. A non-junk (real,
        // verified-good) stored email is never touched here — only a
        // currently-junk value is eligible. The absolute curated-field-lock
        // guard is checked below, before any write, and is never bypassed.
        isLowQualityMode &&
        currEmail &&
        isJunkEmail(currEmail) &&
        incomingProv.email &&
        incomingProv.email.sources[0].value.toLowerCase() !== currEmail.toLowerCase()
      ) {
        if (curatedFieldsCache === null) {
          curatedFieldsCache = knowledgeService.getCuratedFields(agentId);
        }
        if (!curatedFieldsCache["email"]) {
          sets.push("email = ?");
          params.push(incomingProv.email.sources[0].value);
          emailReplaced = true;
          columnWritten = true;
        }
      }
      // dev-request 2026-09-01-rfb-pending-verify-unpark-lever (write-site (g)):
      // field_provenance/updated_at/data_enriched_at are stamped ONLY when a real
      // column was written above OR the merged provenance genuinely differs from
      // what's already stored — mirrors write-site (f)'s discipline. A pure
      // re-confirmation of already-known, already-recorded data (fieldsFound
      // non-empty but every value byte-identical to what's on file) is a true
      // no-op and must not bump any of these three columns.
      // last_enrichment_attempt_at / last_enrichment_outcome / no_yield_streak /
      // wrong_entity_streak below are UNCONDITIONAL and stay that way — they
      // track the ATTEMPT itself, not whether the content changed, and must
      // never be gated by this comparison.
      if (columnWritten || provenanceChanged) {
        sets.push("field_provenance = ?");
        params.push(provJson);
        sets.push("updated_at = ?");
        params.push(nowIso);
        sets.push("data_enriched_at = ?");
        params.push(nowIso);
      }
      // dev-request 2026-07-19-enrichment-selector-rotasjon-no-yield-backoff:
      // an 'enriched' outcome resets no_yield_streak to 0 — the moment real
      // progress happens, any accumulated no-yield backoff is cleared (the
      // selector's `no_yield_streak >= 3` exclusion condition alone becomes
      // false again, no separate "backoff cleared" column needed).
      // Follow-up slice (orch-pr-wrongentity): real progress also clears any
      // accumulated wrong_entity_streak — only 'enriched' resets either streak.
      sets.push("last_enrichment_attempt_at = ?");
      params.push(nowIso);
      sets.push("last_enrichment_outcome = 'enriched'");
      sets.push("no_yield_streak = 0");
      sets.push("wrong_entity_streak = 0");
      params.push(agentId);

      db.prepare(
        `UPDATE agent_knowledge SET ${sets.join(", ")} WHERE agent_id = ?`
      ).run(...params);
    });
    tx();

    return {
      agentId,
      status: "enriched",
      fieldsFound,
      provenanceWritten: true,
      ...(emailReplaced ? { emailReplaced: true } : {}),
      // W40 write guards: a road-designation-only address was corrected.
      ...(addressCorrected ? { addressCorrected: true } : {}),
      // Admin-corrected address left alone (see processAgent's write block).
      ...(addressAdminCorrected ? { addressAdminCorrected: true } : {}),
      ...(addressConflict ? { addressConflict: true } : {}),
    };
  }

  // Run with limited concurrency (≤3 at a time).
  const outcomes: AgentOutcome[] = [];
  for (let i = 0; i < targetIds.length; i += CONCURRENCY) {
    const slice = targetIds.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(slice.map((id) => processAgent(id)));
    for (const result of settled) {
      if (result.status === "fulfilled") {
        outcomes.push(result.value);
        // dev-request 2026-07-13-enrichment-tynne-profiler-trust-score
        // (item 3): after a successful low_quality re-enrichment, recompute
        // and persist trust_score immediately — same
        // recalculate-then-persist single-agent call as every other
        // trustScoreService.update() site in this file — so the improvement
        // is visible right away (not just on the next periodic
        // recalculateAll() sweep) and the low_quality selector (which ranks
        // worst-trust_score-first) doesn't keep reselecting the same agent
        // forever once its data has genuinely improved.
        if (isLowQualityMode && result.value.status === "enriched") {
          // Never let a trust-score recompute failure (e.g. a transient
          // SQLite busy/locked error) reject this handler's promise —
          // Express 5 auto-forwards an uncaught rejection to the default
          // error handler, which would 500 the whole batch and silently
          // abandon every remaining CONCURRENCY-slice after this one.
          try {
            trustScoreService.update(result.value.agentId);
          } catch (e: any) {
            console.error(
              `[homepage-provenance-batch:low_quality] trust_score update failed (non-critical) for ${result.value.agentId}:`,
              e?.message ?? String(e),
            );
          }
        }
      } else {
        // Should not happen (processAgent catches internally), but guard anyway.
        outcomes.push({
          agentId: "unknown",
          status: "fetch_error",
          error: result.reason?.message ?? String(result.reason),
        });
      }
    }
  }

  // Summarise.
  const processed = outcomes.length;
  const enriched = outcomes.filter((o) => o.status === "enriched").length;
  // Guard #1: producers whose fetched site did not mention them — homepage
  // source withheld, website_ownership stamped unverified.
  const ownershipUnverified = outcomes.filter((o) => o.status === "ownership_unverified").length;
  const provenanceWritten = outcomes.filter(
    (o): o is Extract<AgentOutcome, { status: "enriched" }> => o.status === "enriched"
  ).reduce((acc, o) => acc + (o.provenanceWritten ? 1 : 0), 0);
  // dev-request 2026-07-13-enrichment-tynne-profiler-trust-score (item 2):
  // small additive observability counter — how many 'enriched' outcomes this
  // run involved a low_quality junk-email REPLACEMENT (as opposed to a plain
  // fill-if-empty write). Kept additive/minimal (a count alongside the
  // existing provenance_written count) rather than restructuring the
  // response shape, so a future reporting slice can trend it without a
  // breaking change.
  const emailReplaced = outcomes.filter(
    (o): o is Extract<AgentOutcome, { status: "enriched" }> => o.status === "enriched"
  ).reduce((acc, o) => acc + (o.emailReplaced ? 1 : 0), 0);
  // W40 write guards: road-designation-only addresses corrected this run.
  const addressCorrectedIds = outcomes
    .filter((o): o is Extract<AgentOutcome, { status: "enriched" }> => o.status === "enriched" && !!(o as any).addressCorrected)
    .map((o) => o.agentId);

  // dev-request 2026-11-08-rfb-adresse-skriveveier-respekterer-admin-retting:
  // agents whose admin-corrected address was left alone this run.
  const addressAdminCorrectedIds = outcomes
    .filter((o): o is Extract<AgentOutcome, { status: "enriched" }> => o.status === "enriched" && !!o.addressAdminCorrected)
    .map((o) => o.agentId);

  const byField: Record<string, number> = {};
  for (const o of outcomes) {
    if (o.status === "enriched") {
      for (const f of o.fieldsFound) {
        byField[f] = (byField[f] ?? 0) + 1;
      }
    }
  }

  const errors = outcomes
    .filter((o): o is Extract<AgentOutcome, { status: "fetch_error" }> => o.status === "fetch_error")
    .map((o) => ({ agentId: o.agentId, error: o.error }));

  const responseBody = {
    success: true,
    data: {
      processed,
      enriched,
      ownership_unverified: ownershipUnverified,
      provenance_written: provenanceWritten,
      email_replaced: emailReplaced,
      address_corrected: addressCorrectedIds.length,
      address_corrected_ids: addressCorrectedIds,
      // Additive: present only when an admin-corrected address was left alone.
      ...(addressAdminCorrectedIds.length ? { address_skipped_admin_corrected_ids: addressAdminCorrectedIds, address_skipped_reason: ADMIN_CORRECTED } : {}),
      by_field: byField,
      errors,
      // Agents that crossed the 3-failure parking threshold during this run
      // (dev-request 2026-07-12-rfb-enrichment-pool-refill-and-waste-reduction).
      parked_now: parkedNow,
      // Headless-render fallback counters (dev-request 2026-08-14-fetch-vegg-
      // headless-fallback, 2nd consumer) — purely additive, both 0 whenever
      // HOMEPAGE_PROVENANCE_HEADLESS_FALLBACK_ENABLED is unset/not "true".
      headless_fallback_attempted: fallbackCounters.attempted,
      headless_fallback_verified: fallbackCounters.verified,
    },
  };
  return { status: 200, body: responseBody, outcomes };
}

router.post("/admin/homepage-provenance-batch", async (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"] as string;
  const expectedKey = getAdminKey();
  if (!expectedKey || !adminKey || adminKey !== expectedKey) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }
  const result = await runHomepageProvenanceBatch(req.body);
  res.status(result.status).json(result.body);
});

// ─── POST /admin/agents/geocode-batch ────────────────────────────────
// dev-request 2026-07-25-reisesok-korridor-discovery-og-naerhetssok, Fase 1a.
//
// Manual/routine trigger for services/agents-geocode-worker.ts, the RFB
// counterpart of the dental + experiences geocode workers. The worker also
// runs on its own hourly interval (src/index.ts), exactly like those two; this
// endpoint exists so a backfill can be driven in controlled batches and — the
// important part — so a run can be REHEARSED against prod first.
//
// Body (all optional):
//   { limit?: number (1-200, default 50),
//     dry_run?: boolean (default false),
//     unpark?: boolean (default false) }
//
// dry_run: true performs the identical Kartverket lookups and reports the
// changes it WOULD make in `planned`, but takes no write at all — not even the
// attempt timestamp. Verify with the `status` block: it is captured before and
// after, and a dry run must leave it byte-identical.
//
// unpark: true first clears the retry counter on rows the worker parked after
// AGENTS_GEOCODE_MAX_ATTEMPTS fruitless attempts, so they are selected again.
// For the case parking is meant to survive but cannot detect from inside — a
// Kartverket outage long enough to burn several rotations, or an import that
// fixed the underlying records without going through the postal-backfill worker
// (which resets the counter itself). Honours dry_run: it reports how many it
// WOULD clear and writes nothing.
//
// status_before / status_after answer the two questions Daniel actually asks of
// this queue without a follow-up: `drain` (batch size, cadence, rows/hour, ETA,
// and the hard request-rate ceiling) says whether it will finish, and
// `unreachable` — split into awaiting_postal_backfill /
// seed_coordinates_no_address / no_usable_signal / parked_after_retries — says
// what is left that never will, and why.
//
// Auth: X-Admin-Key, same getAdminKey() convention as every other admin
// endpoint in this file.
router.post("/admin/agents/geocode-batch", async (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || "";
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  const body = (req.body || {}) as { limit?: unknown; dry_run?: unknown; unpark?: unknown };

  const {
    agentsGeocodeTick, agentsGeocodeQueueStatus, clampGeocodeBatchLimit, parseDryRunFlag,
    unparkAgentsGeocode,
  } = require("../services/agents-geocode-worker") as typeof import("../services/agents-geocode-worker");

  const limit = clampGeocodeBatchLimit(body.limit);

  // REVIEW B4: strict boolean. `dry_run === true` fails OPEN — {"dry_run":"true"}
  // would have run a REAL write against prod, on the one endpoint whose whole
  // purpose is rehearsing against prod. Reject rather than interpret.
  const dry = parseDryRunFlag(body.dry_run);
  if (!dry.ok) {
    res.status(400).json({ success: false, error: dry.error });
    return;
  }
  const dryRun = dry.dryRun;

  // `unpark` clears the retry counter on rows the worker gave up on, so they
  // are selected again. It is a WRITE, so it goes through the exact same strict
  // boolean parser — a truthy string must not be able to mutate prod through the
  // back door of a second flag while `dry_run` is being careful about the front
  // one. Under dry_run it counts and writes nothing, like everything else here.
  const unparkParsed = parseDryRunFlag(body.unpark);
  if (!unparkParsed.ok) {
    res.status(400).json({
      success: false,
      error: unparkParsed.error.replace(/^dry_run/, "unpark"),
    });
    return;
  }
  // parseDryRunFlag's success shape names its payload `dryRun`; here it carries
  // the `unpark` boolean. Aliased rather than reused verbatim so the call below
  // does not read as `unpark ? unpark(dryRun) : 0`.
  const wantUnpark = unparkParsed.dryRun;

  try {
    // status_before is captured BEFORE the unpark, so it is the true pre-state
    // of the whole request: `unreachable.parked_after_retries` in `before` and
    // `unparked` then tell the same story from two sides.
    const before = agentsGeocodeQueueStatus(limit);
    const unparked = wantUnpark ? unparkAgentsGeocode(dryRun) : 0;

    const result = await agentsGeocodeTick(limit, { dryRun });
    const after = agentsGeocodeQueueStatus(limit);

    res.json({
      success: true,
      data: {
        ...result,
        limit,
        unparked,
        status_before: before,
        status_after: after,
      },
    });
  } catch (err: any) {
    console.error("[agents-geocode] admin batch failed:", err);
    res.status(500).json({ success: false, error: err?.message || "Geocode batch failed" });
  }
});

// ─── POST /admin/agents/postal-backfill ──────────────────────────────
// dev-request 2026-07-25-reisesok-korridor-discovery-og-naerhetssok, Fase 1a
// follow-up (Daniel: «Kan du lage en fiks for å finne postnummer på de som
// mangler kun dette?»).
//
// Manual/routine trigger for services/agents-postal-backfill.ts. 13.2 % of
// active producers (measured, n=250) have a street address but no postnummer
// and are therefore stuck below address precision — this resolves the missing
// four digits from Kartverket so the Fase-1a geocode worker can finish the job
// on its next pass. The worker also runs on its own hourly interval
// (src/index.ts); this endpoint exists so the backfill can be driven in
// controlled batches and, more importantly, REHEARSED against prod first.
//
// Body (all optional):
//   { limit?: number (1-200, default 50), dry_run?: boolean (default false) }
//
// dry_run: true performs the identical Kartverket probes and reports every
// verdict in `planned` — including the refusals, which is the interesting part
// for a conservative matcher — but takes no write at all, not even the attempt
// timestamp. Verify with the `status` block: it is captured before and after,
// and a dry run must leave it byte-identical.
//
// The limit clamp and the STRICT dry_run parser are reused verbatim from the
// Fase-1a worker rather than re-declared: `{"dry_run":"true"}` performed a real
// production write once already (review B4), and a second copy of that
// decision is a second chance to get it wrong.
//
// Auth: X-Admin-Key, same getAdminKey() convention as every other admin
// endpoint in this file.
router.post("/admin/agents/postal-backfill", async (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || "";
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  const body = (req.body || {}) as { limit?: unknown; dry_run?: unknown };

  const { clampGeocodeBatchLimit, parseDryRunFlag } =
    require("../services/agents-geocode-worker") as typeof import("../services/agents-geocode-worker");
  const { postalBackfillTick, postalBackfillQueueStatus } =
    require("../services/agents-postal-backfill") as typeof import("../services/agents-postal-backfill");

  const limit = clampGeocodeBatchLimit(body.limit);

  const dry = parseDryRunFlag(body.dry_run);
  if (!dry.ok) {
    res.status(400).json({ success: false, error: dry.error });
    return;
  }
  const dryRun = dry.dryRun;

  try {
    const before = postalBackfillQueueStatus();
    const result = await postalBackfillTick(limit, { dryRun });
    const after = postalBackfillQueueStatus();

    res.json({
      success: true,
      data: {
        ...result,
        limit,
        status_before: before,
        status_after: after,
      },
    });
  } catch (err: any) {
    console.error("[postal-backfill] admin batch failed:", err);
    res.status(500).json({ success: false, error: err?.message || "Postal backfill failed" });
  }
});

// ─── POST /admin/agents/city-backfill ────────────────────────────────
// dev-request 2026-09-09-outreach-profilkvalitet.
//
// Manual/routine trigger for services/agents-city-backfill.ts. `agents.city`
// is often empty, which breaks the seo.ts hero location line, the answer-
// first opening line, JSON-LD addressLocality, and the contact card — this
// resolves it via Brreg forretningsadresse > the official postal-code
// registry > Kartverket (in that priority order), never writing an
// uncorroborated/ambiguous value.
//
// Body (all optional):
//   { limit?: number (1-200, default 50), dry_run?: boolean (default false) }
//
// dry_run: true performs the identical resolution and reports every verdict
// in `planned` — including the skips — but takes no write at all, not even
// the attempt timestamp. Verify with the `status` block: captured before
// and after, a dry run must leave it byte-identical.
//
// The limit clamp and the STRICT dry_run parser are reused verbatim from the
// Fase-1a geocode worker (see agents-postal-backfill.ts's own admin route
// just above for why: `{"dry_run":"true"}` performed a real production
// write once already).
//
// Auth: X-Admin-Key, same getAdminKey() convention as every other admin
// endpoint in this file.
router.post("/admin/agents/city-backfill", async (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || "";
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  const body = (req.body || {}) as { limit?: unknown; dry_run?: unknown };

  const { clampGeocodeBatchLimit, parseDryRunFlag } =
    require("../services/agents-geocode-worker") as typeof import("../services/agents-geocode-worker");
  const { cityBackfillTick, cityBackfillQueueStatus } =
    require("../services/agents-city-backfill") as typeof import("../services/agents-city-backfill");

  const limit = clampGeocodeBatchLimit(body.limit);

  const dry = parseDryRunFlag(body.dry_run);
  if (!dry.ok) {
    res.status(400).json({ success: false, error: dry.error });
    return;
  }
  const dryRun = dry.dryRun;

  try {
    const before = cityBackfillQueueStatus();
    const result = await cityBackfillTick(limit, { dryRun });
    const after = cityBackfillQueueStatus();

    res.json({
      success: true,
      data: {
        ...result,
        limit,
        status_before: before,
        status_after: after,
      },
    });
  } catch (err: any) {
    console.error("[city-backfill] admin batch failed:", err);
    res.status(500).json({ success: false, error: err?.message || "City backfill failed" });
  }
});

// ─── POST /admin/agents/geocode-invalidate-backfill ──────────────────
// dev-request 2026-09-11-rettet-adresse-oppdaterer-ikke-kartpunktet, item 2.
//
// One-time backfill for rows whose address was corrected BEFORE PUT
// /admin/knowledge's own invalidation (see that route) shipped — those rows
// are stuck at `geo_precision='address'` with a coordinate computed from an
// address that no longer exists, and agents-geocode-worker.ts's selector
// will never revisit an 'address'-precision row on its own. Concrete case:
// "Valens heimelaga" — address corrected to Nordagutu, stored point stayed
// ~210 km away near Haugesund.
//
// For each eligible row (active, geo_precision='address', has a current
// street address + postal_code), re-runs the SAME Tier-A Kartverket lookup
// the geocode worker uses against the row's CURRENT address and compares the
// result to the STORED point:
//   • fresh lookup misses           -> rejected_uncertain (never guessed at)
//   • agrees within 50 km           -> confirmed_plausible (left alone)
//   • disagrees by more than 50 km  -> re_geocode_flagged (geocode fields
//     CLEARED — never a new coordinate written here; the geocode worker
//     writes the real one on its next tick)
//
// See services/agents-geocode-invalidate-backfill.ts's header for why a
// generic "postal-code centroid" table was not used (no such dataset exists
// in this codebase; re-checking the row's own current address is strictly
// more precise) and for why this is a one-time batch with no new schema
// column rather than a scheduled worker.
//
// Body (all optional):
//   { limit?: number (1-200, default 50), dry_run?: boolean (default false;
//     TRUE when cohort is "centroid"), after?: string (keyset cursor),
//     cohort?: "centroid" }
//
// cohort: omitted = the 'address'-precision cohort described above (unchanged).
// "centroid" = active rows NOT at 'address' precision whose point is >50 km
// from the place of their stored postal code (dev-request
// 2026-12-04-rfb-kartpunkt-etterslep-etter-rettet-adresse). Any other value,
// including "address", is rejected with 400.
//
// The limit clamp and the STRICT dry_run parser are reused verbatim from the
// Fase-1a geocode worker (see agents-postal-backfill.ts's own admin route
// above for why: `{"dry_run":"true"}` performed a real production write
// once already).
//
// Auth: X-Admin-Key, same getAdminKey() convention as every other admin
// endpoint in this file.
router.post("/admin/agents/geocode-invalidate-backfill", async (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || "";
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  const body = (req.body || {}) as { limit?: unknown; dry_run?: unknown; after?: unknown; cohort?: unknown };

  const { clampGeocodeBatchLimit, parseDryRunFlag } =
    require("../services/agents-geocode-worker") as typeof import("../services/agents-geocode-worker");
  const {
    agentsGeocodeInvalidateBackfillTick, agentsGeocodeInvalidateBackfillQueueStatus,
    agentsGeocodeCentroidBackfillTick, agentsGeocodeCentroidBackfillQueueStatus,
  } =
    require("../services/agents-geocode-invalidate-backfill") as
      typeof import("../services/agents-geocode-invalidate-backfill");

  const limit = clampGeocodeBatchLimit(body.limit);
  // Keyset pagination cursor (dev-request 2026-09-11-geo-pagination) — the
  // last id the PREVIOUS call reported as `next_after`. Same JSON-body
  // convention as `limit`/`dry_run` above. Absent/non-string means "start
  // from the beginning".
  const cursorAfter = typeof body.after === "string" ? body.after : undefined;

  // `cohort` (dev-request 2026-12-04-rfb-kartpunkt-etterslep-etter-rettet-adresse):
  // absent -> the default 'address' cohort, unchanged; "centroid" -> rows NOT at
  // 'address' precision whose point is far from their postal code's place.
  // Anything else is rejected rather than silently run as the default.
  if (body.cohort !== undefined && body.cohort !== null && body.cohort !== "centroid") {
    res.status(400).json({ success: false, error: `cohort må være utelatt eller "centroid" — fikk ${JSON.stringify(body.cohort)}` });
    return;
  }
  const centroid = body.cohort === "centroid";

  const dry = parseDryRunFlag(body.dry_run);
  if (!dry.ok) {
    res.status(400).json({ success: false, error: dry.error });
    return;
  }
  // The default cohort keeps its existing default (absent dry_run = apply). The
  // centroid cohort is dry-run unless dry_run is explicitly false.
  const dryRun = centroid && (body.dry_run === undefined || body.dry_run === null) ? true : dry.dryRun;

  try {
    const before = centroid ? agentsGeocodeCentroidBackfillQueueStatus() : agentsGeocodeInvalidateBackfillQueueStatus();
    const result = centroid
      ? await agentsGeocodeCentroidBackfillTick(limit, { dryRun, after: cursorAfter })
      : await agentsGeocodeInvalidateBackfillTick(limit, { dryRun, after: cursorAfter });
    const after = centroid ? agentsGeocodeCentroidBackfillQueueStatus() : agentsGeocodeInvalidateBackfillQueueStatus();

    res.json({
      success: true,
      data: {
        ...result,
        limit,
        status_before: before,
        status_after: after,
      },
    });
  } catch (err: any) {
    console.error("[geocode-invalidate-backfill] admin batch failed:", err);
    res.status(500).json({ success: false, error: err?.message || "Geocode invalidate backfill failed" });
  }
});

// ─── POST /admin/agents/geocode-seed-audit ───────────────────────────
// dev-request 2026-07-25-reisesok-korridor-discovery-og-naerhetssok, Fase 1a
// throughput follow-up — review adjudication (c).
//
// MEASURES, NEVER WRITES. The geocode worker reports a cohort of producers
// (~110 measured on prod) carrying a coordinate of UNKNOWN provenance plus a
// city, with no street address to improve on it. The worker refuses to
// overwrite those, which is right — but "reclassify them as centroid precision
// on an inference, or leave them alone" is a false choice. This endpoint takes
// the third option: geocode each row's own city and compare it to the
// coordinate already stored.
//
//   <=1 km   the stored value demonstrably IS the city centroid. Tagging it
//            'city' would be recording a measurement, not making a guess.
//   1-10 km  same place, but not the centroid point itself.
//   >10 km   the stored coordinate means something else — plausibly the real
//            farm. It keeps its honest NULL.
//
// The reclassification decision stays with Daniel; this gives him the
// distribution to make it on. There is deliberately NO write path in this
// handler or in auditSeedCoordinates(), so there is nothing for a dry_run flag
// to get wrong: the endpoint cannot mutate anything, which is a stronger
// guarantee than promising not to.
//
// Body: { limit?: number (1-500, default 50) }
// Auth: X-Admin-Key, same getAdminKey() convention as every other admin
// endpoint in this file.
router.post("/admin/agents/geocode-seed-audit", async (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || "";
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  const body = (req.body || {}) as { limit?: unknown };
  const raw = typeof body.limit === "number" && Number.isFinite(body.limit) ? Math.floor(body.limit) : 50;
  const limit = Math.max(1, Math.min(500, raw));

  const { auditSeedCoordinates } =
    require("../services/agents-geocode-worker") as typeof import("../services/agents-geocode-worker");

  try {
    const audit = await auditSeedCoordinates(limit);
    res.json({ success: true, data: { ...audit, limit } });
  } catch (err: any) {
    console.error("[seed-audit] admin run failed:", err);
    res.status(500).json({ success: false, error: err?.message || "Seed audit failed" });
  }
});

// ─── POST /admin/agents/geocode-seed-reclassify ──────────────────────
// dev-request 2026-07-26-geokoding-ukjent-opphav-dekningsloft. Daniel's
// decision, 2026-07-26: the seed rows that are demonstrably city centroids
// should say so instead of carrying a NULL that reads as "unknown".
//
// The companion of /admin/agents/geocode-seed-audit above: the audit measures
// the distribution, this one acts on the ONE bucket the measurement justifies.
// Same selector, so the audit's numbers describe exactly this pass's target.
//
// It writes on agreement ONLY (stored coordinate within 1 km of the row's own
// city centroid). Disagreement is deliberately inert — see the block comment on
// reclassifySeedCoordinates() for the two live rows (Fosen, Os) that a
// "disagreement means the data is wrong" rule would have destroyed.
//
// Body: { limit?: number (1-500, default 50), dry_run?: boolean (default false) }
// The dry_run parser is the STRICT one shared with geocode-batch and
// postal-backfill — `{"dry_run":"true"}` performed a real production write once
// already, and a third copy of that decision is a third chance to get it wrong.
//
// Auth: X-Admin-Key, same getAdminKey() convention as every other admin
// endpoint in this file.
router.post("/admin/agents/geocode-seed-reclassify", async (req: Request, res: Response) => {
  const expectedKey = getAdminKey();
  if (!expectedKey) { res.status(503).json({ success: false, error: "Admin not configured" }); return; }
  const adminKey = (req.headers["x-admin-key"] as string) || "";
  if (!adminKey || adminKey !== expectedKey) {
    res.status(403).json({ success: false, error: "Krever X-Admin-Key header" });
    return;
  }

  const body = (req.body || {}) as { limit?: unknown; dry_run?: unknown };

  const { reclassifySeedCoordinates, parseDryRunFlag } =
    require("../services/agents-geocode-worker") as typeof import("../services/agents-geocode-worker");

  const dry = parseDryRunFlag(body.dry_run);
  if (!dry.ok) {
    res.status(400).json({ success: false, error: dry.error });
    return;
  }

  const raw = typeof body.limit === "number" && Number.isFinite(body.limit) ? Math.floor(body.limit) : 50;
  const limit = Math.max(1, Math.min(500, raw));

  try {
    const result = await reclassifySeedCoordinates(limit, { dryRun: dry.dryRun });
    res.json({ success: true, data: { ...result, limit } });
  } catch (err: any) {
    console.error("[seed-reclassify] admin run failed:", err);
    res.status(500).json({ success: false, error: err?.message || "Seed reclassify failed" });
  }
});

export default router;
