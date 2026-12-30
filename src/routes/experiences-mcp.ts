/**
 * experiences-mcp.ts — Streamable HTTP MCP server for opplevagent.no
 *
 * orchestrator-pr-33: Mirrors dental-mcp.ts architecture exactly for the
 * experiences vertical. Per-client transport+server pairs with idle-cleanup,
 * registerExperienceTools(server) with server.registerTool(...).
 *
 * Endpoint: POST https://opplevagent.no/mcp  (JSON-RPC tools/call, tools/list, …)
 *           GET  https://opplevagent.no/mcp  (SSE stream for server-to-client notifications)
 *           DELETE https://opplevagent.no/mcp (session cleanup)
 *
 * ChatGPT / Claude Desktop: paste https://opplevagent.no/mcp as the MCP URL.
 *
 * Tools exposed (5):
 *   discover_experiences         — filter-based discovery (fylke, category, weather, …)
 *   list_experience_categories   — all categories with experience counts
 *   get_experience               — fetch one experience by UUID
 *   discover_gardssalg           — filter-based discovery over the gårdssalg
 *                                  (farm-sale drink producer) vertical, which
 *                                  has zero rows in `experiences` (dev-request
 *                                  2026-07-20-gardssalg-mcp-discoverability)
 *   book_gardssalg                — submit a booking REQUEST for a gårdssalg
 *                                  producer (dev-request 2026-07-21-mcp-
 *                                  booking-tool). A THIN wrapper over the SAME
 *                                  createBooking()/sendBookingConfirmation()/
 *                                  sendProducerNotification() chain the web
 *                                  form (POST /api/opplevelser/book) uses —
 *                                  same table, same confirm-token lifecycle,
 *                                  same gates. ALWAYS returns a pending/draft
 *                                  result; this tool can never itself confirm
 *                                  a booking — only the producer's response
 *                                  (confirm / suggest another time / decline,
 *                                  existing, untouched flow) can do that. The
 *                                  guest's emailed link is a read-only status
 *                                  link, never a confirm-action.
 *
 * Defensive: if the experiences DB is not open (ENABLE_EXPERIENCES not set),
 * every tool returns a graceful "ingen data / not available" text result —
 * never throws (mirrors safeCategories() in experiences-seo.ts).
 *
 * Rate limiting: this router's own chain from middleware/mcp-rate-limit.ts
 * (profile `experiences`): IP brake, a quota per MCP session, and a stricter
 * quota on book_gardssalg (EXPERIENCES_MCP_SIDE_EFFECT_TOOLS). It shares no
 * bucket with /a2a, which keeps jsonRpcLimiter (experiences-a2a.ts). The
 * host-gate in index.ts inserts /mcp BEFORE /a2a, so the global
 * app.use('/a2a', jsonRpcLimiter) mount is never reached for MCP requests.
 */

import { mcpPackageVersion } from "../config/mcp-versions";
import { withProducerInstructions } from "../services/produsent-ai-flater";
import { isPlausibleNorwayCoord } from "../services/geo-distance";
import { fylkeEquivalents, normaliseFylke } from "../services/norway-fylke";
import { outsideNorwayPlace } from "../services/outside-norway";
import { isDisplayablePhone } from "../services/contact-normalizer";
import { classifyDrinkSubcategoryFromProducerType, resolveGardssalgProducerTypeFilter } from "../services/drink-taxonomy";
import { Router, Request, Response } from "express";
import { randomUUID } from "crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { isMcpInitializeRequestBody, sendMcpSessionNotFound } from "../services/mcp-session-protocol";
import { serveMcpRequestWithoutSession, shouldServeUnknownMcpIdStateless, TerminatedMcpIds } from "../services/mcp-stale-id-recovery";
import { serveModernMcpRequest } from "../services/mcp-modern-era";

import {
  discoverExperiencesRelaxed,
  buildNearestNote,
  buildTermsMatchedNote,
  buildKommuneEmptyNote,
  buildUnusedWordsNote,
  buildLeftOutNote,
  buildRelaxationNote,
  buildNarrowingSuggestions,
  formatFilterLabels,
  KOMMUNE_TO_FYLKE_STEP,
  listCategories,
  // dev-request 2026-06-23-experiences-richer-profiles, faithfulness-
  // inflow slice (2026-08-25): get_experience reads through the PUBLISH-
  // GATED by-id variant — same PUBLISH_GATE_SQL as discover_experiences —
  // so a quarantined (needs_review/rejected) or dedup-merged-away row is
  // indistinguishable from a missing id to MCP callers.
  getPublishedExperienceById,
  searchGardssalgProviders,
  countGardssalgProviders,
  getProviderById,
  bookingHoursOf,
  unfilterableDiscoverFields,
  type DiscoverFilter,
  type GardssalgSearchFilter,
} from "../services/experience-store";
// isBookingPaused: used both by discover_gardssalg (this tool's query already
// excludes catalog_hidden=1 rows entirely — see searchGardssalgProviders'
// base WHERE clause — so catalog_hidden is always absent/undefined at that
// call site; isBookingPaused(providerBookingLive) with catalog_hidden
// undefined falls straight to the "real providers: still need the global
// master switch" branch — identical behavior to a normal (non-hidden)
// provider passed explicitly) AND by book_gardssalg below (there
// catalog_hidden IS passed, from getProviderById's full row, exactly like
// POST /api/opplevelser/book does).
//
// book_gardssalg (dev-request 2026-07-21-mcp-booking-tool) reuses — never
// forks — the exact same booking chain as the web form:
//   BookingInputSchema  — the SAME zod validation POST /api/opplevelser/book
//                         runs (src/routes/opplevelser.ts) via .safeParse().
//   createBooking()     — the SAME DB write (gardssalg_bookings), confirm-
//                         token + respond-token issuance. Never reimplemented
//                         here. Only the optional `source` argument (added
//                         additively, default unchanged "opplevagent") is new
//                         — purely an analytics channel stamp, no behavior
//                         change to validation, gating, or token lifecycle.
//   sendBookingConfirmation() / sendProducerNotification() — the SAME guest +
//                         producer emails, fire-and-forget exactly as the web
//                         route does it.
// This tool NEVER calls resolveBooking/producerRespondConfirm/any confirm-
// token verification logic — those are untouched. A booking created here can
// only ever become confirmed once the PRODUCER responds (confirms, proposes
// another time, or declines) via their own emailed respond-link, same as
// every other channel — the guest's emailed link is a read-only status page
// and cannot finalize anything.
import {
  isBookingPaused,
  createBooking,
  BookingInputSchema,
  sendBookingConfirmation,
  sendProducerNotification,
  BOOKING_NOT_ACTIVATED_MSG,
  // slice 1 ("myk åpningstidsvalidering"): normalise BEFORE
  // checkBookingSlotAllowed() — see that call site's own comment.
  normaliseBookingSlotInput,
  getBookingByRef,
  guestRefEnabled,
  issueGuestRef,
  guestStatusUrl,
  verifyGuestRef,
  guestDecisionUrl,
  previsitExpiryDueMs,
  osloDatetimeLocalToUtcIso,
  type GardssalgBooking,
} from "../services/booking-store";
import { dropFristSentences, fillOa1, formatOsloInstant, loadReceiptProvider } from "../services/gardssalg-honest-receipt";
import {
  getCancelInfo,
  gardssalgCancelEnabled,
  guestCancelMode,
  guestCancel,
  sendGuestCancelToProducer,
  CANCEL_REASON_MAX,
  type GuestCancelMode,
} from "../services/gardssalg-cancel";
import { producerNotifyAddressStatus } from "../services/gardssalg-booking-followup";
import { checkGardssalgBookingGuard, duplicateMessage, capReachedMessage } from "../services/gardssalg-booking-caps";
// dev-request 2026-10-22-opplevagent-mine-valg-gardssalg, G1 item 7: one
// source for the booking note (discover_gardssalg) and the "not taking
// requests now" line (book_gardssalg) for owned profiles that are off.
import {
  gardssalgBookingStatus,
  gardssalgNotTakingRequestsText,
  gardssalgBookingPausedByOwner,
  GARDSSALG_NOT_TAKING_REQUESTS_TEXT,
} from "../services/gardssalg-booking-gate";
// dev-request 2026-07-14-booking-flyt-v1, slice 1 ("myk åpningstidsvalidering")
// — the SAME shared choke point POST /api/opplevelser/book and the no-JS SSR
// fallback use, never re-derived here.
import { checkBookingSlotAllowed } from "../services/gardssalg-opening-hours";
import { gardssalgVisitFacts } from "../services/gardssalg-visit-facts";
// dev-request 2026-09-16-opplevagent-en-setning-booking-via-ai («book et møte
// hos X fredag 20. okt kl 10»): name → provider resolution, the requested-
// weekday guard and the shared honest-outcome payloads, all called BEFORE the
// unchanged BookingInputSchema → isBookingPaused → checkBookingSlotAllowed →
// createBooking chain. See that module's header. Same helpers, same payloads,
// on POST /api/opplevelser/book (opplevelser.ts) — one contract, two transports.
import {
  resolveGardssalgProviderByQuery,
  checkRequestedWeekday,
  formatSlotOslo,
  gardssalgProfileUrl,
  providerNotFoundPayload,
  providerAmbiguousPayload,
  providerQueryMissingPayload,
  unknownWeekdayPayload,
  weekdayMismatchPayload,
} from "../services/gardssalg-booking-resolve";

import { EXPERIENCES_LIST_HTML, EXPERIENCE_DETAIL_HTML } from "./opplevagent-widgets";
import {
  GARDSSALG_BOOKING_CARD_HTML, GARDSSALG_BOOKING_CARD_URI, GARDSSALG_LIST_CARD_HTML, GARDSSALG_LIST_CARD_URI,
  buildGardssalgBookingCard, buildGardssalgListCard, cardBadgeForStatusKey, gardssalgCardsEnabled,
} from "./gardssalg-cards";
import rateLimit from "express-rate-limit";
import {
  createMcpRateLimiters,
  MCP_RATE_LIMIT_PROFILES,
  googleRangesAwareMax,
  isSideEffectToolCall,
  mcpIpKey,
  sendMcpRateLimited,
} from "../middleware/mcp-rate-limit";
import { conversationService, buildRequestMeta, type RequestMeta } from "../services/conversation-service";
import { companyFooterLineHtml } from "../services/company-legal";
import { recordMcpDelivery } from "../services/profile-ai-deliveries";
import { tagMcpToolResults } from "../middleware/ai-profile-links";
import { aiClientFromHeaders, sourceClientLabel } from "../utils/url-utm";
import { setMcpSessionAssistant } from "../services/mcp-usage-logger";
import { classifyBookGardssalgResult, recordGardssalgFunnelEvent, type GardssalgFunnelOutcome } from "../services/gardssalg-mcp-funnel";
import { isAsPublicView } from "../services/agent-visibility";
import { capName } from "../utils/free-text";
import { mcpInternalErrorText, mcpToolInternalErrorResult } from "../utils/internal-error";
import { MCP_MAX_TOOL_INPUT_ELEMENTS, parseMcpAddedSince, mcpInvalidAddedSinceResult } from "../services/mcp-input-limits";
import { BRAND_ENTITIES, brandMcpIcons } from "../config/brand-entities";
// dev-request 2026-10-16-opplevagent-mcp-fritekst-query: the category aliases
// (S1, moved from this file) and the free-text `query` interpreter (S2).
import {
  GARDSSALG_CATEGORY,
  interpretDiscoverQueryNearTown,
  unusedSearchWords,
  isStockfishPurchase,
  listCategorySlugs,
  NEAR_PLACE_RADIUS_KM,
  normalizeExperienceCategory,
  type DiscoverQueryInterpretation,
} from "../services/experiences-query-intent";

export { normalizeExperienceCategory, outsideNorwayPlace };

const router = Router();

// dev-request 2026-07-20-gardssalg-mcp-discoverability: same convention as
// booking-store.ts / opplevelser.ts (APP_URL = process.env.APP_URL ||
// "https://opplevagent.no") — used to build the discover_gardssalg
// profile_url below.
const APP_URL = process.env.APP_URL || "https://opplevagent.no";

// dev-request 2026-10-06-opplevagent-visning-mcp-og-tilbydersider: additive
// provider/profile/source fields for discover_experiences + get_experience.
// Every field without a value is null (never "" and never omitted), so an agent
// can tell "unknown" from "empty". Nothing here changes stored data.
function cleanStr(v: unknown): string | null {
  const t = typeof v === "string" ? v.trim() : "";
  return t ? t : null;
}
function cleanHttpUrl(v: unknown): string | null {
  const t = cleanStr(v);
  if (!t) return null;
  try {
    const u = new URL(t);
    return u.protocol === "http:" || u.protocol === "https:" ? t : null;
  } catch {
    return null;
  }
}
export function buildExperienceVisibilityFields(e: {
  provider_id?: string | null;
  slug?: string | null;
  evidence_url?: string | null;
  booking_url?: string | null;
}): {
  provider: { name: string | null; org_nr: string | null; website: string | null; phone: string | null } | null;
  profile_url: string | null;
  source_url: string | null;
  booking_info_only: boolean;
} {
  let provider: { name: string | null; org_nr: string | null; website: string | null; phone: string | null } | null = null;
  if (e.provider_id) {
    try {
      const p = getProviderById(e.provider_id);
      if (p) {
        provider = {
          name: cleanStr(p.navn),
          org_nr: cleanStr(p.org_nr),
          website: cleanHttpUrl(p.hjemmeside),
          phone: isDisplayablePhone(cleanStr(p.telefon)) ? cleanStr(p.telefon) : null,
        };
      }
    } catch { /* provider lookup is best-effort; the experience is still returned */ }
  }
  return {
    provider,
    profile_url: cleanStr(e.slug) ? `${APP_URL}/opplevelse/${encodeURIComponent(String(e.slug).trim())}` : null,
    source_url: cleanHttpUrl(e.evidence_url),
    // true when there is no usable http(s) booking link: the entry is
    // information only and the agent should not promise a booking.
    booking_info_only: cleanHttpUrl(e.booking_url) === null,
  };
}

// The tools with a real outbound effect (producer + guest e-mails), metered
// by the profile's stricter side-effect quota. The list lives in the profile
// (middleware/mcp-rate-limit.ts); every tool registered with
// readOnlyHint: false must be in it (mcp-rate-limit-verticals.test.ts).
export const EXPERIENCES_MCP_SIDE_EFFECT_TOOLS: ReadonlySet<string> = MCP_RATE_LIMIT_PROFILES.experiences.sideEffect.tools;

// Rate limiting for all routes on this router (dev-request
// 2026-10-16-mcp-rate-limit-dental-opplevagent-per-okt): this router's own
// buckets — IP brake, then a quota per MCP session (else per recognized
// consumer key, else per IP), then the book_gardssalg quota. Not
// jsonRpcLimiter, which /a2a keeps. See middleware/mcp-rate-limit.ts.
router.use(createMcpRateLimiters({ ...MCP_RATE_LIMIT_PROFILES.experiences, isKnownSession: hasExperiencesMcpSession }).chain);

// O5-2: get_gardssalg_booking gets its own, stricter quota on top of the chain
// above, built the same way as the chain's side-effect quota (JSON-RPC 429
// body, IP key, Google-ranges aware) but in a separate bucket, so status
// lookups and visit requests never use up each other's calls. Skipped for
// every other request, so nothing else changes.
export const GARDSSALG_STATUS_LOOKUP_TOOLS: ReadonlySet<string> = new Set(["get_gardssalg_booking"]);
export const GARDSSALG_STATUS_LOOKUP_LIMIT = { windowMs: 60 * 1000, max: 20 } as const;
router.use(rateLimit({
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, creationStack: false },
  handler: sendMcpRateLimited,
  windowMs: GARDSSALG_STATUS_LOOKUP_LIMIT.windowMs,
  max: googleRangesAwareMax(GARDSSALG_STATUS_LOOKUP_LIMIT.max, mcpIpKey),
  keyGenerator: mcpIpKey,
  skip: (req) => !isSideEffectToolCall(req.body, GARDSSALG_STATUS_LOOKUP_TOOLS),
}));

// O5-3: cancel_gardssalg_booking gets its own bucket the same way (separate
// from the status lookups and from book_gardssalg's side-effect quota).
export const GARDSSALG_CANCEL_TOOLS: ReadonlySet<string> = new Set(["cancel_gardssalg_booking"]);
export const GARDSSALG_CANCEL_LIMIT = { windowMs: 60 * 1000, max: 10 } as const;
router.use(rateLimit({
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, creationStack: false },
  handler: sendMcpRateLimited,
  windowMs: GARDSSALG_CANCEL_LIMIT.windowMs,
  max: googleRangesAwareMax(GARDSSALG_CANCEL_LIMIT.max, mcpIpKey),
  keyGenerator: mcpIpKey,
  skip: (req) => !isSideEffectToolCall(req.body, GARDSSALG_CANCEL_TOOLS),
}));

// ─── Conversation logging (dev-request 2026-07-10-opplevagent-conversation-logging, slice 1) ──
// Deliberate, narrow exception to this module's content-isolation from the rfb DB:
// `conversations` is a SHARED cross-vertical table (main db, conversation-service.ts),
// tagged per-row with vertical_id — this is agent-traffic observability, not experience
// content. Experience content still goes exclusively through experience-store.ts /
// getDb('experiences').
//
// FAIL-OPEN IS ABSOLUTE: these are live, agent-facing tool calls. A logging failure
// must NEVER change the tool result a real agent gets — every call site wraps this
// in try/catch and ignores it.
interface ExperiencesRequestCtx {
  requestMeta?: RequestMeta;
  clientIdentity?: string;
}

function logExperiencesInteraction(opts: {
  skill: string;
  queryText?: string;
  ctx?: ExperiencesRequestCtx;
}): void {
  conversationService.startConversation({
    verticalId: "experiences",
    source: "mcp",
    queryText: opts.queryText || opts.skill,
    clientIdentity: opts.ctx?.clientIdentity,
    requestMeta: opts.ctx?.requestMeta,
    autoRespond: false,
  });
}

// ─── MCP client identity detection (mirrors mcp.ts's detectMcpClient) ────────
export function detectExperiencesMcpClient(req: Request): string | undefined {
  const ua = (req.headers["user-agent"] as string || "").toLowerCase();
  const origin = (req.headers["origin"] as string || "").toLowerCase();

  if (ua.includes("chatgpt") || ua.includes("openai") || origin.includes("openai") || origin.includes("chatgpt")) return "ChatGPT";
  if (ua.includes("claude") || origin.includes("claude.ai") || origin.includes("anthropic")) return "Claude";
  if (ua.includes("cursor")) return "Cursor";
  if (ua.includes("copilot") || origin.includes("github.com")) return "GitHub Copilot";
  if (ua.includes("windsurf")) return "Windsurf";
  if (ua.includes("cline")) return "Cline";
  if (ua.includes("continue")) return "Continue";
  if (ua.includes("python")) return "Python SDK";
  if (ua.includes("node")) return "Node SDK";
  return undefined;
}

// ─── Zod input schemas (exported for testing) ─────────────────

export const DiscoverExperiencesInputSchema = {
  query: z.string().optional().describe(
    "The user's request in a few words, including any place they named — e.g. 'safari lodge in Kenya', " +
    "'northern lights in Tromsø'. Opplevagent only covers Norway: when this names a place outside Norway and " +
    "no Norwegian fylke/kommune or coordinates are given, the tool returns no experiences and says so. " +
    "Include the purchase intent too: buying stockfish is food retail, not an experience search."
  ),
  fylke: z.string().optional().describe(
    "Norwegian county (fylke). Examples: 'Oslo', 'Vestland', 'Troms', 'Rogaland'"
  ),
  kommune: z.string().optional().describe(
    "Norwegian municipality (kommune). Examples: 'Tromsø', 'Bergen', 'Stavanger'"
  ),
  category: z.string().optional().describe(
    "Experience category slug — one of: 'kultur_historie' (culture/history, museums), 'natur_friluft' (nature/outdoors), " +
    "'adrenalin_action', 'sightseeing_transport' (sightseeing, cruises, cable cars), 'overnatting_opplevelse' (stays), " +
    "'dyreliv_safari' (wildlife, whale/moose safaris, dog sledding), 'vinter_sno' (winter & snow), 'mat_drikke' (food & drink), " +
    "'velvaere_spa' (wellness/spa). Call list_experience_categories for live counts. " +
    "Omit category for a general 'what can we do' question. 'In winter' / 'om vinteren' is a season, not a category: " +
    "use season='winter' — 'vinter_sno' covers only snow activities and would hide e.g. northern-lights cruises."
  ),
  weather: z.enum(["rain", "snow", "clear", "any"]).optional().describe(
    "Today's weather, not the season: 'rain'/'snow' prefers indoor + weather-independent experiences. Examples: 'rain', 'clear'. For 'in winter' use season instead."
  ),
  season: z.string().optional().describe(
    "Season filter: 'summer', 'winter', 'spring' or 'autumn' (the Norwegian words sommer/vinter/vår/høst work too). Year-round experiences are always included. " +
    "Use this (not category or weather) when the user asks what to do in a season, e.g. 'Troms om vinteren' → fylke='Troms', season='winter'."
  ),
  indoor_outdoor: z.enum(["indoor", "outdoor", "both"]).optional().describe(
    "Indoor/outdoor preference. Examples: 'indoor', 'outdoor', 'both'"
  ),
  group_size: z.number().int().positive().optional().describe(
    "Number of people in the group. Used to filter experiences by min/max group capacity. Example: 4"
  ),
  age: z.number().int().nonnegative().optional().describe(
    "Age of the youngest participant. Filters out experiences with a minimum-age requirement above this. Example: 8"
  ),
  max_price: z.number().int().positive().optional().describe(
    "Maximum price per person in Norwegian kroner (NOK). Example: 500"
  ),
  duration_max: z.number().int().positive().optional().describe(
    "Maximum duration in minutes. Example: 120 (2 hours)"
  ),
  language: z.string().optional().describe(
    "Required language for the experience. Examples: 'no', 'en'"
  ),
  lat: z.number().min(-90).max(90).optional().describe(
    "Origin latitude for a near-me search (decimal degrees). Must be given together with lng. Example: 69.65 (Tromsø)"
  ),
  lng: z.number().min(-180).max(180).optional().describe(
    "Origin longitude for a near-me search (decimal degrees). Must be given together with lat. Example: 18.95 (Tromsø)"
  ),
  radius_km: z.number().positive().max(5000).optional().describe(
    "Max distance from lat/lng in kilometers. Only applies when lat/lng are given. Example: 50"
  ),
  sort: z.enum(["distance"]).optional().describe(
    "'distance' — sort results ascending by distance from lat/lng. Already the default whenever lat/lng are given; this makes the request explicit."
  ),
  limit: z.number().min(1).max(50).default(20).describe(
    "Max results (default 20, max 50)"
  ),
  // dev-request 2026-12-05-chatgpt-verktoy-gjentatte-kall-og-nytt-siden-
  // filter, S2 (Opplevagent): optional; a call without it answers exactly as before.
  added_since: z.string().optional().describe(
    "Only experiences published on Opplevagent on or after this ISO date (YYYY-MM-DD) or date-time " +
    "(UTC unless an offset is given), newest first. Leave out for the normal ranking."
  ),
};

// CATEGORY_ALIASES / normalizeExperienceCategory() / listCategorySlugs() live in
// services/experiences-query-intent.ts (dev-request 2026-10-16-opplevagent-mcp-
// fritekst-query, S1), shared with the free-text interpreter; normalizeExperienceCategory
// is re-exported above for existing callers.

// outsideNorwayPlace() (the Norway-only check of discover_experiences and
// discover_gardssalg) and isStockfishPurchase() (the food-purchase early
// return) live in services/outside-norway.ts and services/experiences-query-
// intent.ts (dev-request 2026-10-16-opplevagent-mcp-fritekst-query, S4/S5),
// unchanged, so REST /discover?q= and A2A apply the same checks;
// outsideNorwayPlace is re-exported above for existing callers.

/**
 * Server-wide guidance returned from `initialize`. ChatGPT reads these
 * alongside the tool descriptions (plugins changelog 2026-05-26). They state
 * the app's limits — Norway only, no payment, no confirmed bookings — so a
 * request the app cannot serve is answered as such instead of being bent
 * into a Norwegian search (ChatGPT pre-submission check 2026-10-10, negative
 * case "safari lodge in Kenya").
 */
export const OPPLEVAGENT_MCP_INSTRUCTIONS =
  "Opplevagent covers experiences and farm-sale (gårdssalg) drink producers in Norway only. " +
  "When the user asks about a place outside Norway, say that Opplevagent only covers Norway; do not present " +
  "Norwegian experiences as an answer unless the user asks for Norway. Pass the user's request, with any place " +
  "they named, in discover_experiences' `query`. " +
  "Food-product shopping, such as buying stockfish, is outside the scope of experience discovery. " +
  "If discovery returns out_of_scope, explain that limit and do not retry without the purchase request. " +
  "Food tours, tastings, museums and experience tickets remain supported. " +
  "When price_unit is per_adult, describe price_from as the adult price, not the lowest price for all ages. " +
  "Opplevagent never takes payment: experiences are booked and paid with the provider, and a gårdssalg visit is " +
  "paid on arrival. It cannot confirm a booking: book_gardssalg sends a visit request that stays pending until " +
  "the producer answers by e-mail.";

/**
 * The instructions for a new MCP server. «Produsentløftet» P5-2: with
 * PRODUSENT_INSTRUKS_ENABLED on, the answer to a provider who asks how to be
 * found (T14) follows after them; off (default) => OPPLEVAGENT_MCP_INSTRUCTIONS
 * itself (services/produsent-ai-flater.ts).
 */
export function opplevagentMcpInstructions(): string {
  return withProducerInstructions(OPPLEVAGENT_MCP_INSTRUCTIONS, "opplevagent");
}

/** "kenya" -> "Kenya", "south africa" -> "South Africa"; coordinates pass through. */
function displayPlace(place: string): string {
  return place.replace(/(^|[\s-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toLocaleUpperCase("nb-NO"));
}

function outsideNorwayResult(rawPlace: string, listKey: "experiences" | "gardssalg_producers", filter: object) {
  const place = displayPlace(rawPlace);
  // ChatGPT pre-submission check 2026-10-10: on "Find me a safari lodge in
  // Kenya" the answer said Opplevagent only covers Norway while the card
  // still showed Norwegian experiences — so the result now also tells the
  // model not to fill the gap with a Norway-wide search, and carries a flag
  // the list card renders as a Norway-only notice instead of cards.
  const result = {
    summary:
      `Opplevagent dekker bare opplevelser og gårdssalg i Norge, og «${place}» ligger utenfor. Ingen treff foreslås. ` +
      `Ikke søk på nytt uten stedet for å vise norske alternativer, med mindre brukeren ber om Norge. / ` +
      `Opplevagent only covers experiences and farm-sale producers in Norway; "${place}" is outside that, so nothing is suggested. ` +
      `Do not search again without the place to show Norwegian alternatives unless the user asks for Norway.`,
    count: 0,
    out_of_area: true,
    place,
    filter_applied: filter,
    [listKey]: [],
  };
  return {
    ...(listKey === "experiences" ? { structuredContent: result } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
  };
}

function stockfishPurchaseResult(filter: object) {
  const result = {
    summary:
      "Opplevagent finner opplevelser og gårdssalg med drikke, ikke utsalg for kjøp av tørrfisk. " +
      "Kjøp av matvarer faller utenfor søket. Ingen opplevelser foreslås. Ikke søk på nytt uten kjøpsønsket. / " +
      "Opplevagent covers experiences and farm-sale drink producers, not buying stockfish. " +
      "Food-product purchases are outside this search. No experiences are suggested. Do not retry without the purchase request.",
    count: 0,
    out_of_scope: true,
    scope_reason: "food_product_purchase",
    filter_applied: filter,
    experiences: [],
  };
  return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
}

// Words a model adds to a discover_gardssalg query that describe the whole
// vertical rather than a producer ("gårdssalg Vestland", "local drink
// producers in Vestland"). Every query word must match a producer's name or
// place, so one of these used to turn the search into zero hits.
const GARDSSALG_QUERY_NOISE = new Set([
  "gårdssalg", "gardssalg", "gårdsalg", "farm", "farms", "sale", "sales", "farm-sale", "farmsale",
  "lokal", "lokale", "local", "drikke", "drikkeprodusent", "drikkeprodusenter", "drink", "drinks",
  "produsent", "produsenter", "producer", "producers", "og", "and", "i", "in", "near", "nær", "ved",
]);

/**
 * Split a free-text discover_gardssalg query into the producer lookup and a
 * county. A word that is a fylke name ("Vestland", "hordaland") becomes the
 * fylke filter, because the name lookup does not search the county column;
 * the vertical's own generic words are dropped. (ChatGPT app re-review
 * 2026-10-03: query "gårdssalg Vestland" returned nothing.)
 */
export function splitGardssalgQuery(query: string): { q: string; fylke?: string } {
  const kept: string[] = [];
  let fylke: string | undefined;
  for (const word of query.trim().split(/\s+/)) {
    const lc = word.toLocaleLowerCase("nb-NO").replace(/[.,;:!?]+$/, "");
    if (!lc || GARDSSALG_QUERY_NOISE.has(lc)) continue;
    if (!fylke && normaliseFylke(lc) && fylkeEquivalents(lc).some((v) => v.toLocaleLowerCase("nb-NO") === lc)) {
      fylke = word.replace(/[.,;:!?]+$/, "");
      continue;
    }
    kept.push(word);
  }
  return { q: kept.join(" "), ...(fylke ? { fylke } : {}) };
}

export const ListExperienceCategoriesInputSchema = {};

// dev-request 2026-07-20-gardssalg-mcp-discoverability: same shape/style as
// DiscoverExperiencesInputSchema above, scoped to the gårdssalg (farm-sale
// drink producer) vertical's own columns on experience_providers.
export const DiscoverGardssalgInputSchema = {
  fylke: z.string().optional().describe(
    "Norwegian county (fylke) of the producer. Examples: 'Oslo', 'Vestland', 'Troms', 'Rogaland'"
  ),
  kommune: z.string().optional().describe(
    "Norwegian municipality (kommune) of the producer. Examples: 'Tromsø', 'Bergen', 'Stavanger'"
  ),
  // Fase 5a/5b (dev-request 2026-07-25-reisesok…): the six canonical drink
  // subcategories are drink-taxonomy.ts's DRINK_SUBCATEGORIES, shared with
  // RFB's lokal_discover tool. Kept as z.string() (not a strict z.enum) —
  // the DB's producer_type column also carries values this filter must keep
  // accepting: alternate spellings (vingard/vingaard, mjoderi), non-drink
  // gårdssalg types (gardsbutikk, bakeri, …), and future values — a strict
  // enum here would 400 a caller passing any of those instead of matching
  // nothing, which is what an unrecognised filter value should do.
  producer_type: z.string().optional().describe(
    "Type of drink producer — one of the six canonical drink venue kinds: 'bryggeri' (brewery), " +
    "'cideri' (cidery), 'vingård' (winery), 'destilleri' (distillery), 'gårdskafé' (farm café), " +
    "'mjød'/'mjøderi' (meadery). 'seltzeri' also occurs in the data."
  ),
  // dev-request 2026-09-16-opplevagent-en-setning-booking-via-ai: look a
  // SPECIFIC producer up by name/place — the step «book et møte hos X» needs.
  query: z.string().max(200).optional().describe(
    "Free-text lookup of a specific producer by name and/or place, e.g. 'Fjordgard Bryggeri', 'Egge gård', 'sideri Hardanger'. Every word must match the producer's name, URL slug, place (poststed) or municipality; exact name matches rank first. Use this to get the `id` (provider_id) for book_gardssalg when the guest names a producer. A county name in the query (e.g. 'Vestland') is applied as the fylke filter; for a whole county, prefer fylke."
  ),
  booking_live: z.boolean().optional().describe(
    "When true, only return producers that currently accept direct bookings. Omit to include producers regardless of booking status."
  ),
  lat: z.number().min(-90).max(90).optional().describe(
    "Origin latitude for a near-me search (decimal degrees). Must be given together with lng. Example: 69.65 (Tromsø)"
  ),
  lng: z.number().min(-180).max(180).optional().describe(
    "Origin longitude for a near-me search (decimal degrees). Must be given together with lat. Example: 18.95 (Tromsø)"
  ),
  radius_km: z.number().positive().max(5000).optional().describe(
    "Max distance from lat/lng in kilometers. Only applies when lat/lng are given. Example: 50"
  ),
  limit: z.number().min(1).max(50).default(20).describe(
    "Max results (default 20, max 50)"
  ),
};

export const GetExperienceInputSchema = {
  id: z.string().uuid().describe(
    "UUID of the experience to fetch. Example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890'"
  ),
};

// dev-request 2026-07-21-mcp-booking-tool (Daniel GO 2026-07-21): input for
// book_gardssalg. Deliberately LOOSE here (basic types + describe() only,
// no .email()/.int()/.min()/.max() business rules) — the authoritative
// validation is BookingInputSchema (services/booking-store.ts), run via
// .safeParse() inside the handler below, so the actual rules live in exactly
// one place and can never drift between the web form and this tool. Field
// names match BookingInput 1:1 so the handler can hand the parsed object
// straight to BookingInputSchema without any renaming/remapping step.
export const BookGardssalgInputSchema = {
  // dev-request 2026-09-16-opplevagent-en-setning-booking-via-ai: provider_id
  // is now optional because provider_query (the producer's NAME) is an
  // accepted alternative — resolved server-side by
  // resolveGardssalgProviderByQuery() (services/gardssalg-booking-resolve.ts)
  // to exactly one row, or answered with not-found / ambiguous candidates and
  // NO booking. requested_weekday is the guard for «fredag den 20. okt» when
  // the 20th is not a Friday. Both are pre-checks; BookingInputSchema itself is
  // unchanged and still the only validation of what gets written.
  provider_id: z.string().optional().describe(
    "The gårdssalg producer's id — the `id` field of a discover_gardssalg result (NOT the profile slug). Example: '3f1b2c4d-...'. Either provider_id or provider_query is required; provider_id wins when both are given."
  ),
  provider_query: z.string().max(200).optional().describe(
    "Alternative to provider_id: the producer's name as the guest said it, optionally with a place, e.g. 'Fjordgard Bryggeri' or 'Egge gård Steinkjer'. Resolved to exactly ONE producer; if several match, the tool returns the candidates (no booking created) so you can ask the guest which one; if none match, it says so."
  ),
  requested_weekday: z.string().max(20).optional().describe(
    "Safety check — the weekday the guest actually said, e.g. 'fredag' or 'Friday'. If slot_at does not fall on that weekday (Europe/Oslo) the tool returns weekday_mismatch:true with the nearest dates that do, instead of booking the wrong day. Always pass it when the guest named a weekday."
  ),
  experience_id: z.string().optional().describe(
    "Optional experience UUID if this booking is for a specific listed experience rather than a general gårdssalg visit."
  ),
  slot_at: z.string().describe(
    "Requested visit date/time, local (Europe/Oslo), format 'YYYY-MM-DDTHH:MM'. Example: '2026-08-15T13:00'. This is a REQUEST — the producer may confirm, suggest another time, or decline."
  ),
  party_size: z.number().describe(
    "Number of people in the group (1-50). Example: 4"
  ),
  guest_name: z.string().describe(
    "Full name of the person the reservation is for. Example: 'Kari Nordmann'"
  ),
  guest_email: z.string().describe(
    "Guest's email address — REQUIRED. Receives a confirmation-of-request email plus a read-only status link; the booking stays pending until the PRODUCER responds (confirms, proposes another time, or declines) — the guest's link cannot finalize anything. Example: 'kari@example.no'"
  ),
  guest_phone: z.string().optional().describe(
    "Optional guest phone number."
  ),
  notes: z.string().optional().describe(
    "Optional free-text note to the producer (e.g. dietary needs, arrival details)."
  ),
  // dev-request 2026-07-14-booking-flyt-v1, slice 1 ("myk åpningstidsvalidering"):
  // set this to true ONLY on a retry after a previous call returned
  // outside_hours:true and you still want that exact time — see this tool's
  // description below and checkBookingSlotAllowed() (services/gardssalg-
  // opening-hours.ts).
  confirm_outside_hours: z.boolean().optional().describe(
    "Set to true only when RETRYING after a previous call to this tool returned outside_hours:true and the requested time should be kept anyway, despite falling outside the producer's stated opening hours. Omit on a first attempt."
  ),
};

// O5-1 (dev-request 2026-11-12-opplevagent-o5-besok-i-chatgpt-og-assistenter):
// the book_gardssalg success text behind GARDSSALG_MCP_GUEST_REF_ENABLED.
// Verbatim from the approved text package OA-2 §C3 key `book.ok` (A2A
// marketing-drafts/2026-11-12-opplevagent-tekstpakke-oa-2.md, approved by
// Daniel 2026-11-15). Do not reword here. Placeholders as in OA-1.
export const BOOK_OK_TEXT = {
  nb: "Forespørselen er mottatt ({ref}) og venter på svar fra {produsent}. Besøket er ikke bekreftet. Vi sender en kvittering til {e-post} og et varsel til produsenten, som svarer innen {frist}. Status: {status_url}",
  en: "Request received ({ref}), waiting for a reply from {produsent}. The visit is not confirmed. We are sending a receipt to {e-post} and a notice to the producer, who will reply by {frist}. Status: {status_url}",
} as const;

/** `book.ok` filled, "norsk / English" like the tool's other result texts. */
export function bookOkMessage(vars: { ref: string; produsent: string; epost: string; fristIso: string | null; statusUrl: string }): string {
  const one = (lang: "nb" | "en"): string => {
    const frist = formatOsloInstant(vars.fristIso, lang);
    // No answer deadline: drop only the {frist} sentence (OA-1 review N1).
    const template = frist ? BOOK_OK_TEXT[lang] : dropFristSentences(BOOK_OK_TEXT[lang]);
    // fillOa1 only matches [a-zæøå-] names, so the OA-2 {status_url} is filled here.
    return fillOa1(template, { ref: vars.ref, produsent: vars.produsent, "e-post": vars.epost, frist })
      .split("{status_url}").join(vars.statusUrl);
  };
  return `${one("nb")} / ${one("en")}`;
}

// O5-4 (same dev-request): book_gardssalg `preview`, what is shared with the
// producer, the privacy link and the age line; plus the C1/C2 tool texts. All
// behind GARDSSALG_MCP_PREVIEW_ENABLED (off unless exactly "true"; read when a
// session's tools are registered and again on each call). Off: tools/list and
// every result are byte-identical. Texts verbatim from the owner-approved
// O5-4 package (C1/C2/C3); do not reword here.
export function gardssalgPreviewEnabled(): boolean {
  return process.env.GARDSSALG_MCP_PREVIEW_ENABLED === "true";
}

export const DISCOVER_GARDSSALG_TITLE = { off: "Find drink producers to visit for a tasting (gårdssalg)", on: "Find drink producers in Norway that accept visit requests (gårdssalg)" } as const;
export const DISCOVER_GARDSSALG_LEAD = {
  off:
    "Use this to plan a visit or tasting at a Norwegian drink producer (brewery, cidery, winery, distillery, " +
    "meadery, farm café) and find ones that accept visit requests; it does not sell or order products. " +
    "It searches opplevagent.no's gårdssalg (farm-sale) vertical of Brreg-registered drink producers to visit (besøk, smaking) ",
  on:
    "Use this to plan a visit to a Norwegian drink producer (brewery, cidery, winery, distillery, " +
    "meadery, farm café) and find ones that accept visit requests; it does not sell or order products. " +
    "It searches opplevagent.no's gårdssalg (farm-sale) vertical of Brreg-registered drink producers to visit (besøk) ",
} as const;
export const BOOK_GARDSSALG_TITLE = { off: "Request a visit or tasting at a drink producer (pending until the producer replies)", on: "Request a visit at a drink producer (pending until the producer replies)" } as const;
export const BOOK_GARDSSALG_LEAD = {
  off:
    "Use this to request a visit or tasting (besøk, smaking) at a Norwegian gårdssalg drink producer found with " +
    "discover_gardssalg or named by the guest; it sends a visit request and does not sell or order products. ",
  on:
    "Use this to request a visit (besøk) at a Norwegian gårdssalg drink producer found with " +
    "discover_gardssalg or named by the guest; it sends a visit request and does not sell or order products. ",
} as const;
/** C2, appended last to book_gardssalg's description with the flag on. */
export const BOOK_GARDSSALG_PREVIEW_DESCRIPTION_TAIL =
  "With preview: true the tool runs every check and returns the summary the guest should see, without storing or sending anything. On success the response carries guest_ref and status_url. Keep guest_ref for this conversation: it is needed to check the status or cancel with get_gardssalg_booking and cancel_gardssalg_booking. The response also lists what is shared with the producer and links to the privacy policy.";

export const BookGardssalgPreviewField = {
  preview: z.boolean().optional().describe(
    "Set to true to run every check and return the summary the guest should see, without storing or sending anything. Omit to send the request."
  ),
};

/** C3 result texts, "norsk / English" in one string. */
export const BOOK_PREVIEW_TEXTS = {
  preview: "Forhåndsvisning. Ingenting er sendt ennå. Forespørsel om besøk hos {produsent}, {tid}, {antall} personer. / Preview. Nothing has been sent yet. Visit request to {produsent}, {tid}, {antall} guests.",
  shares: "Dette deles med produsenten: navn, e-postadresse, telefonnummer hvis det er oppgitt, antall personer, tidspunkt og kommentar. / Shared with the producer: name, email address, phone number if given, number of guests, time and note.",
  age: "Produsenten kontrollerer alder ved kjøp og servering, og kan ha egen aldersgrense for hele eller deler av besøket. / The producer checks age for any purchase or serving, and may set its own age limit for all or part of the visit.",
  privacy: "Slik behandler vi personopplysninger: {privacy_url} / How we handle personal data: {privacy_url}",
} as const;

/**
 * Alcohol production: a non-empty alcohol_categories, else any producer_type
 * but a gårdskafé (the gårdssalg vertical is drink producers; an unknown type
 * counts as drink, as isGardssalgDrinkType() in route-corridor-service.ts).
 */
export function gardssalgProducerHasAlcohol(p: { producer_type?: unknown; alcohol_categories?: unknown } | null): boolean {
  try {
    const cats = JSON.parse(String(p?.alcohol_categories ?? "[]"));
    if (Array.isArray(cats) && cats.length > 0) return true;
  } catch { /* malformed: fall through to the type */ }
  return classifyDrinkSubcategoryFromProducerType(typeof p?.producer_type === "string" ? p.producer_type : null) !== "gårdskafé";
}

/** shares + (age) + privacy lines and the structured fields, for preview and success. */
export function gardssalgPreviewNotices(opts: { hasAlcohol: boolean; guestPhone?: string; notes?: string }) {
  const privacyUrl = BRAND_ENTITIES.experiences.privacyUrl;
  const lines = [
    BOOK_PREVIEW_TEXTS.shares,
    ...(opts.hasAlcohol ? [BOOK_PREVIEW_TEXTS.age] : []),
    BOOK_PREVIEW_TEXTS.privacy.split("{privacy_url}").join(privacyUrl),
  ];
  const shared = ["guest_name", "guest_email", ...(opts.guestPhone ? ["guest_phone"] : []), "party_size", "slot_at", ...(opts.notes ? ["notes"] : [])];
  return { lines, privacy_url: privacyUrl, shared_with_producer: shared };
}

/** C3 `book.preview`, filled; {tid} as «Friday 12 December 2026 at 13:00». */
export function bookPreviewMessage(vars: { produsent: string; slotAt: string; antall: number }): string {
  const iso = osloDatetimeLocalToUtcIso(vars.slotAt) ?? vars.slotAt;
  const [nb, en] = BOOK_PREVIEW_TEXTS.preview.split(" / ");
  const fill = (t: string, lang: "nb" | "en") =>
    fillOa1(t, { produsent: vars.produsent, tid: formatOsloInstant(iso, lang), antall: String(vars.antall) });
  return `${fill(nb, "nb")} / ${fill(en, "en")}`;
}

// O5-5 (same dev-request): discover_gardssalg rows carry the producer's own
// opening hours text and visit description, behind
// GARDSSALG_MCP_VISIT_FACTS_ENABLED (off unless exactly "true"; read on each
// call). Off: every row is byte-identical. Only owner-stated, rule-checked
// text — see services/gardssalg-visit-facts.ts. No tools/list change: the
// tool declares no outputSchema.
export function gardssalgVisitFactsEnabled(): boolean {
  return process.env.GARDSSALG_MCP_VISIT_FACTS_ENABLED === "true";
}

// O5-2 (same dev-request): get_gardssalg_booking, behind
// GARDSSALG_MCP_STATUS_TOOL_ENABLED (off unless exactly "true"; read when a
// session's tools are registered). Off: the tool is not registered and
// tools/list is byte-identical.
export function gardssalgStatusToolEnabled(): boolean {
  return process.env.GARDSSALG_MCP_STATUS_TOOL_ENABLED === "true";
}

export const GetGardssalgBookingInputSchema = {
  booking_ref: z.string().max(200).describe("booking_ref from the book_gardssalg result."),
  guest_ref: z.string().max(200).describe("guest_ref from the book_gardssalg result."),
};

// Verbatim from the approved text package OA-2 §C4 (A2A marketing-drafts/
// 2026-11-12-opplevagent-tekstpakke-oa-2.md, approved by Daniel 2026-11-15).
// Do not reword here. Keys are the package's `status.*` keys.
export const GET_GARDSSALG_BOOKING_TITLE = "Check the status of a visit request";
export const GET_GARDSSALG_BOOKING_SHORT_TITLE = "Get visit request status";
export const GET_GARDSSALG_BOOKING_DESCRIPTION =
  "Use this to look up a visit request made with book_gardssalg. It returns the current status (waiting for the producer, confirmed, new time suggested, declined, expired or cancelled), the agreed or suggested time, the reply deadline, the guest's own status page and, when the producer has suggested a new time, the link where the guest replies. It needs the reference and the guest_ref that book_gardssalg returned. It only reads and never changes the request. If the reference and guest_ref do not match a request, it answers that the request was not found.";
export const GARDSSALG_STATUS_TEXT = {
  pending: { nb: "Venter på svar fra {produsent}. Svarfrist: {frist}.", en: "Waiting for a reply from {produsent}. Reply deadline: {frist}." },
  confirmed: { nb: "Besøket er bekreftet: {tid}.", en: "The visit is confirmed: {tid}." },
  suggested: {
    nb: "{produsent} foreslår {nytt_tidspunkt}. Gjesten svarer her: {svarlenke}. Svarfrist: {frist}.",
    en: "{produsent} suggests {nytt_tidspunkt}. The guest replies here: {svarlenke}. Reply deadline: {frist}.",
  },
  declined: { nb: "{produsent} kunne ikke bekrefte forespørselen.", en: "{produsent} could not confirm the request." },
  expired: { nb: "Forespørselen utløp uten svar.", en: "The request expired without a reply." },
  cancelledByGuest: { nb: "Avlyst av gjesten {avlyst_tid}.", en: "Cancelled by the guest {avlyst_tid}." },
  cancelledByProducer: { nb: "Avlyst av produsenten {avlyst_tid}.", en: "Cancelled by the producer {avlyst_tid}." },
  withdrawnByGuest: { nb: "Trukket av gjesten {avlyst_tid}.", en: "Withdrawn by the guest {avlyst_tid}." },
  notFound: {
    nb: "Finner ikke forespørselen. Sjekk referansen, eller åpne statuslenken i e-posten.",
    en: "The request was not found. Check the reference, or open the status link in the email.",
  },
} as const;
export type GardssalgStatusKey = keyof typeof GARDSSALG_STATUS_TEXT;

/** A status text filled, "norsk / English"; times per language; no deadline -> its sentence is dropped. */
export function gardssalgStatusText(key: GardssalgStatusKey, vars: (lang: "nb" | "en") => Record<string, string> = () => ({})): string {
  const one = (lang: "nb" | "en"): string => {
    const v = vars(lang);
    const template = "frist" in v && !v.frist ? dropFristSentences(GARDSSALG_STATUS_TEXT[key][lang]) : GARDSSALG_STATUS_TEXT[key][lang];
    // Split/join, not fillOa1: {nytt_tidspunkt} and {avlyst_tid} have "_".
    return Object.entries(v).reduce((t, [k, val]) => t.split(`{${k}}`).join(val), template);
  };
  return `${one("nb")} / ${one("en")}`;
}

/** The one answer for every lookup that does not match a request (wrong reference or wrong guest_ref). */
export function gardssalgBookingNotFoundPayload(): Record<string, unknown> {
  return { found: false, message: gardssalgStatusText("notFound") };
}

/** get_gardssalg_booking's result for a verified booking. No guest personal data. */
export function gardssalgBookingStatusPayload(booking: GardssalgBooking): Record<string, unknown> {
  const produsent = loadReceiptProvider(booking.provider_id).navn || booking.provider_id;
  const iso = (slot: string | null): string | null => (slot ? osloDatetimeLocalToUtcIso(slot) ?? slot : null);
  const at = (slot: string | null, lang: "nb" | "en"): string => formatOsloInstant(iso(slot), lang);
  let key: GardssalgStatusKey;
  let fristIso: string | null = null;
  let replyUrl: string | null = null;
  let cancelledAt: string | null = null;
  if (booking.status === "cancelled") {
    // Only gardssalg-cancel.ts writes 'cancelled', always with cancelled_by.
    const info = getCancelInfo(booking.booking_id);
    key = info?.cancelled_by === "producer"
      ? "cancelledByProducer"
      : booking.pre_status === "provider_confirmed" ? "cancelledByGuest" : "withdrawnByGuest";
    cancelledAt = info?.cancelled_at ?? booking.resolved_at;
  } else if (booking.pre_status === "time_suggested") {
    key = "suggested";
    const due = previsitExpiryDueMs(booking);
    fristIso = Number.isFinite(due) ? new Date(due).toISOString() : null;
    replyUrl = guestDecisionUrl(booking);
  } else if (booking.pre_status === "provider_confirmed") {
    key = "confirmed";
  } else if (booking.pre_status === "provider_declined") {
    key = "declined";
  } else if (booking.pre_status === "expired") {
    key = "expired";
  } else {
    key = "pending";
    fristIso = booking.respond_token_expires_at;
  }
  const message = gardssalgStatusText(key, (lang) => ({
    produsent,
    tid: at(booking.slot_at, lang),
    nytt_tidspunkt: at(booking.suggested_slot_at, lang),
    svarlenke: replyUrl ?? "",
    frist: formatOsloInstant(fristIso, lang),
    avlyst_tid: formatOsloInstant(iso(cancelledAt), lang),
  }));
  return {
    found: true,
    booking_ref: booking.booking_ref,
    status: key,
    message,
    provider: { navn: produsent },
    // Agreed time once confirmed, otherwise the requested time.
    slot_at_local: formatOsloInstant(iso(booking.slot_at), "nb"),
    ...(key === "suggested" ? { suggested_slot_at_local: formatOsloInstant(iso(booking.suggested_slot_at), "nb") } : {}),
    ...(fristIso ? { reply_deadline_local: formatOsloInstant(fristIso, "nb") } : {}),
    status_url: guestStatusUrl(booking),
    ...(replyUrl ? { reply_url: replyUrl } : {}),
  };
}

// O5-3 (same dev-request): cancel_gardssalg_booking, behind
// GARDSSALG_MCP_CANCEL_TOOL_ENABLED (off unless exactly "true"; read when a
// session's tools are registered). The tool is registered only when the O1-5
// switch GARDSSALG_CANCEL_ENABLED is on as well: the cancellation itself is
// O1-5's (gardssalg-cancel.ts: the guarded write, the stored reason and time,
// the producer e-mail), so turning O1-5 off (its rollback) also takes the MCP
// door away instead of advertising a tool that cannot cancel. Off: the tool
// is not registered and tools/list is byte-identical.
export function gardssalgCancelToolEnabled(): boolean {
  return process.env.GARDSSALG_MCP_CANCEL_TOOL_ENABLED === "true" && gardssalgCancelEnabled();
}

export const CancelGardssalgBookingInputSchema = {
  booking_ref: z.string().max(200).describe("booking_ref from the book_gardssalg result."),
  guest_ref: z.string().max(200).describe("guest_ref from the book_gardssalg result."),
  reason: z.string().max(CANCEL_REASON_MAX).optional().describe("Optional reason from the guest, passed on to the producer."),
};

// Verbatim from the approved text package OA-2 §C5 (A2A marketing-drafts/
// 2026-11-12-opplevagent-tekstpakke-oa-2.md, approved by Daniel 2026-11-15).
// Do not reword here. Keys are the package's `cancel.*` keys.
export const CANCEL_GARDSSALG_BOOKING_TITLE = "Cancel a visit request or a confirmed visit";
export const CANCEL_GARDSSALG_BOOKING_SHORT_TITLE = "Cancel visit request";
export const CANCEL_GARDSSALG_BOOKING_DESCRIPTION =
  "Use this when the guest wants to cancel a visit request or a confirmed visit made with book_gardssalg. It needs the reference and the guest_ref that book_gardssalg returned, and takes an optional reason that is passed on to the producer. The producer is told by email. A cancellation cannot be undone; the guest can send a new request afterwards. Cancelling a request that is already cancelled returns the same answer and sends nothing.";
export const GARDSSALG_CANCEL_TEXT = {
  ok: { nb: "Avlyst. {produsent} har fått beskjed. Referanse: {ref}.", en: "Cancelled. {produsent} has been told. Reference: {ref}." },
  okPending: {
    nb: "Forespørselen er trukket. {produsent} har fått beskjed. Referanse: {ref}.",
    en: "The request is withdrawn. {produsent} has been told. Reference: {ref}.",
  },
  already: {
    nb: "Forespørselen er allerede avlyst eller trukket. Ingenting er sendt på nytt.",
    en: "The request is already cancelled or withdrawn. Nothing was sent again.",
  },
  notPossible: {
    nb: "Forespørselen kan ikke avlyses, fordi den er {status}.",
    en: "The request cannot be cancelled because it is {status}.",
  },
} as const;
export type GardssalgCancelKey = keyof typeof GARDSSALG_CANCEL_TEXT;

// The {status} word in cancel.notPossible. Not in the text package (it names
// the cases: declined, expired or completed); plain words, Daniel approves
// the tool texts before the flag is turned on.
export const GARDSSALG_CANCEL_STATUS_WORD = {
  declined: { nb: "avslått", en: "declined" },
  expired: { nb: "utløpt", en: "expired" },
  completed: { nb: "gjennomført", en: "completed" },
  closed: { nb: "avsluttet", en: "closed" },
} as const;
export type GardssalgCancelStatusWord = keyof typeof GARDSSALG_CANCEL_STATUS_WORD;

/** A cancel.* text filled, "norsk / English". */
export function gardssalgCancelText(key: GardssalgCancelKey, vars: (lang: "nb" | "en") => Record<string, string> = () => ({})): string {
  const one = (lang: "nb" | "en"): string =>
    Object.entries(vars(lang)).reduce((t, [k, val]) => t.split(`{${k}}`).join(val), GARDSSALG_CANCEL_TEXT[key][lang] as string);
  return `${one("nb")} / ${one("en")}`;
}

/** Why a booking the guest may not cancel (guestCancelMode() null, not cancelled) cannot be cancelled. */
export function gardssalgCancelStatusWord(booking: Pick<GardssalgBooking, "status" | "pre_status">): GardssalgCancelStatusWord {
  if (booking.status === "confirmed_attended") return "completed";
  if (booking.status !== "reserved") return "closed";
  if (booking.pre_status === "provider_declined") return "declined";
  if (booking.pre_status === "expired") return "expired";
  // A confirmed visit whose time has passed.
  if (booking.pre_status === "provider_confirmed") return "completed";
  return "closed";
}

/** The answer for a booking that is already cancelled (by anyone): same every time, sends nothing. */
export function gardssalgCancelAlreadyPayload(booking: GardssalgBooking): Record<string, unknown> {
  return { found: true, booking_ref: booking.booking_ref, cancelled: true, result: "already", message: gardssalgCancelText("already") };
}

export type GardssalgCancelToolResult = {
  payload: Record<string, unknown>;
  /** Set only when this call wrote the cancellation (the caller sends the producer e-mail). */
  cancelled?: { booking: GardssalgBooking; mode: GuestCancelMode };
};

/**
 * cancel_gardssalg_booking's decision for a verified booking. The write is
 * O1-5's guestCancel() (one guarded UPDATE): only the call that changes the
 * row gets `cancelled`, so a second call or a race sends nothing.
 */
export function gardssalgCancelBooking(booking: GardssalgBooking, reason: unknown, now: Date = new Date()): GardssalgCancelToolResult {
  if (booking.status === "cancelled") return { payload: gardssalgCancelAlreadyPayload(booking) };
  const notPossible = (b: GardssalgBooking): GardssalgCancelToolResult => {
    const word = GARDSSALG_CANCEL_STATUS_WORD[gardssalgCancelStatusWord(b)];
    return {
      payload: {
        found: true,
        booking_ref: b.booking_ref,
        cancelled: false,
        result: "not_possible",
        message: gardssalgCancelText("notPossible", (lang) => ({ status: word[lang] })),
      },
    };
  };
  if (!guestCancelMode(booking, now)) return notPossible(booking);
  const outcome = guestCancel(booking, reason, now);
  if (!outcome.ok) {
    // Changed under us (a race): answer from the row as it is now.
    const current = getBookingByRef(booking.booking_ref) ?? booking;
    return current.status === "cancelled" ? { payload: gardssalgCancelAlreadyPayload(current) } : notPossible(current);
  }
  const produsent = loadReceiptProvider(booking.provider_id).navn || booking.provider_id;
  const key: GardssalgCancelKey = outcome.mode === "withdraw" ? "okPending" : "ok";
  return {
    payload: {
      found: true,
      booking_ref: booking.booking_ref,
      cancelled: true,
      result: outcome.mode === "withdraw" ? "withdrawn" : "cancelled",
      message: gardssalgCancelText(key, () => ({ produsent, ref: booking.booking_ref })),
    },
    cancelled: { booking: outcome.booking, mode: outcome.mode },
  };
}

// ─── Tool registrations ──────────────────────────────────────

// Uniform JSON-in-text tool result for book_gardssalg's honest non-success
// outcomes (dev-request 2026-09-16-opplevagent-en-setning-booking-via-ai):
// not-found / ambiguous / weekday-mismatch are NORMAL results (the assistant
// is expected to go back to the guest), never protocol errors; only an input
// that cannot be used at all is marked isError.
function jsonToolResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true as const } : {}),
  };
}

// ChatGPT app review 2026-09-24. The widget resources follow the MCP Apps
// standard ChatGPT implements: MIME type `text/html;profile=mcp-app`, tools
// point at them with `_meta.ui.resourceUri` (plus the ChatGPT alias
// `openai/outputTemplate`), and each resource declares its CSP and the
// dedicated `ui.domain` a submission with UI must carry. The templates load
// nothing from the network (inline CSS/JS), so both CSP allow-lists are
// empty; opplevagent.no is listed as the one trusted openExternal target.
export const WIDGET_MIME_TYPE = "text/html;profile=mcp-app";
export const WIDGET_DOMAIN = "https://opplevagent.no";
// New references make changed templates available without the host's old cache.
// Keep the previous references readable for already-open conversations.
export const WIDGET_LIST_URI = "ui://opplevagent/experiences-list-2026-10-12";
export const WIDGET_DETAIL_URI = "ui://opplevagent/experience-detail-2026-10-14";

function registerWidgetResource(
  server: McpServer,
  name: string,
  uri: string,
  html: string,
  widgetDescription: string,
): void {
  const meta = {
    ui: {
      prefersBorder: true,
      domain: WIDGET_DOMAIN,
      csp: { connectDomains: [] as string[], resourceDomains: [] as string[] },
    },
    "openai/widgetDescription": widgetDescription,
    "openai/widgetPrefersBorder": true,
    "openai/widgetDomain": WIDGET_DOMAIN,
    "openai/widgetCSP": {
      connect_domains: [] as string[],
      resource_domains: [] as string[],
      redirect_domains: [WIDGET_DOMAIN],
    },
  };
  server.registerResource(
    name,
    uri,
    { title: "Opplevagent", description: widgetDescription, mimeType: WIDGET_MIME_TYPE, _meta: meta },
    async () => ({
      contents: [{ uri, mimeType: WIDGET_MIME_TYPE, text: html, _meta: meta }],
    }),
  );
}

// O5-6 (dev-request 2026-11-12-opplevagent-o5-besok-i-chatgpt-og-assistenter):
// the two gårdssalg cards (gardssalg-cards.ts), registered only while
// GARDSSALG_MCP_CARDS_ENABLED is on. Same CSP as the experience cards (they
// load nothing), but WITHOUT `ui.domain`: Claude accepts only its own
// `<hash>.claudemcpcontent.com` there and shows an error instead of the card
// for any other value; the standard says to leave it out to get the host's
// default sandbox. ChatGPT's dedicated origin (required for a submission with
// UI) goes in its own alias `openai/widgetDomain`, which other hosts ignore.
function registerCardResource(server: McpServer, name: string, uri: string, html: string, widgetDescription: string): void {
  const meta = {
    ui: {
      prefersBorder: true,
      csp: { connectDomains: [] as string[], resourceDomains: [] as string[] },
    },
    "openai/widgetDescription": widgetDescription,
    "openai/widgetPrefersBorder": true,
    "openai/widgetDomain": WIDGET_DOMAIN,
    "openai/widgetCSP": {
      connect_domains: [] as string[],
      resource_domains: [] as string[],
      redirect_domains: [WIDGET_DOMAIN],
    },
  };
  server.registerResource(
    name,
    uri,
    { title: "Opplevagent", description: widgetDescription, mimeType: WIDGET_MIME_TYPE, _meta: meta },
    async () => ({
      contents: [{ uri, mimeType: WIDGET_MIME_TYPE, text: html, _meta: meta }],
    }),
  );
}

/** A gårdssalg tool's `_meta` pointing at its card (O5-6, flag on only). */
function cardToolMeta(uri: string) {
  return { _meta: { ui: { resourceUri: uri }, "openai/outputTemplate": uri } };
}

/** {nb, en} time in words for a stored slot ('YYYY-MM-DDTHH:MM' Oslo or ISO). */
function cardTime(slot: string | null): { nb: string; en: string } {
  const iso = slot ? osloDatetimeLocalToUtcIso(slot) ?? slot : null;
  return { nb: formatOsloInstant(iso, "nb"), en: formatOsloInstant(iso, "en") };
}

/** The booking card for a stored request; the badge is get_gardssalg_booking's status. */
function bookingCardFor(booking: GardssalgBooking, statusKey: unknown, producer: string, statusUrl: unknown) {
  const status = cardBadgeForStatusKey(String(statusKey));
  if (!status) return null;
  return buildGardssalgBookingCard({
    preview: false,
    producer,
    status,
    time: cardTime(booking.slot_at),
    partySize: booking.party_size,
    bookingRef: booking.booking_ref,
    statusUrl,
  });
}

/**
 * book_gardssalg's MCP result plus the O5-6 card. The text content is left
 * byte-identical; structuredContent is that same payload plus `card`. Only a
 * preview, a stored request and a duplicate get a card; every other outcome
 * is returned untouched (the text answers it). runBookGardssalg itself (shared
 * with the A2A skill) is not changed.
 */
export function withGardssalgBookingCard(result: BookGardssalgToolResult, args: BookGardssalgArgs): BookGardssalgToolResult & { structuredContent?: Record<string, unknown> } {
  let p: any;
  try {
    p = JSON.parse(String(result?.content?.[0]?.text ?? ""));
  } catch {
    return result;
  }
  if (!p || typeof p !== "object" || result.isError || p.success !== true) return result;
  const producer = String(p.provider?.navn || args.provider_id || "");
  let card = null;
  if (p.preview === true) {
    if (!producer || typeof p.party_size !== "number") return result;
    card = buildGardssalgBookingCard({
      preview: true,
      producer,
      status: null,
      time: cardTime(normaliseBookingSlotInput(args.slot_at)),
      partySize: p.party_size,
      bookingRef: null,
      statusUrl: null,
      previewLines: String(p.message ?? "").split("\n").slice(1),
    });
  } else if (typeof p.booking_ref === "string") {
    const booking = getBookingByRef(p.booking_ref);
    if (!booking) return result;
    card = bookingCardFor(booking, gardssalgBookingStatusPayload(booking).status, producer || booking.provider_id, p.status_url);
  }
  return card ? { ...result, structuredContent: { ...p, card } } : result;
}

/**
 * The whole text of a tool result when the tool fails inside. dev-request
 * 2026-10-17-integrasjonstest-oppfolging, slice I-Y3 (FUNN
 * a2a-mcp-intern-feiltekst-rest): the error's own message went to the
 * client («Sokefeil: …», «Feil: …», «Bookingfeil: …»), SQLite's for one. The
 * wording is Rett fra Bonden's MCP_INTERNAL_ERROR_TEXT (routes/mcp.ts), from
 * the same template (utils/internal-error.ts). A database that is not open
 * still answers that no data is available.
 */
export const EXPERIENCES_MCP_INTERNAL_ERROR_TEXT = mcpInternalErrorText("Opplevagent");

/** A failed tool's isError result with EXPERIENCES_MCP_INTERNAL_ERROR_TEXT. The detail is logged with the tool's name, not its arguments. */
function toolInternalError(tool: string, err: unknown) {
  return mcpToolInternalErrorResult("experiences-mcp", EXPERIENCES_MCP_INTERNAL_ERROR_TEXT, tool, err);
}

// ─── book_gardssalg: the one booking chain for MCP and A2A ──────────────────
// O5-7 (dev-request 2026-11-12-opplevagent-o5-besok-i-chatgpt-og-assistenter):
// the body of the book_gardssalg tool, moved here unchanged so the A2A
// `book_gardssalg` skill (experiences-a2a.ts) runs the very same controls,
// caps, texts and outcome logging. Only the two transport-bound pieces come
// from the caller: which assistant it is (stored as source_client) and the
// interaction log row (MCP: source "mcp"; A2A: source "a2a").
export type BookGardssalgArgs = {
  provider_id?: string;
  provider_query?: string;
  requested_weekday?: string;
  experience_id?: string;
  slot_at: string;
  party_size: number;
  guest_name: string;
  guest_email: string;
  guest_phone?: string;
  notes?: string;
  confirm_outside_hours?: boolean;
  preview?: boolean;
};

export type BookGardssalgCallCtx = {
  /** The assistant's fixed source_client label, or null. */
  sourceClient: () => string | null;
  /** One interaction log row for a created request (fail-open at the call site). */
  logInteraction: (bookingRef: string) => void;
};

export type BookGardssalgToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** The loose input schema of the tool as registered now (with `preview` only while the O5-4 flag is on). */
export function bookGardssalgInputShape(): Record<string, z.ZodTypeAny> {
  return gardssalgPreviewEnabled() ? { ...BookGardssalgInputSchema, ...BookGardssalgPreviewField } : BookGardssalgInputSchema;
}

export async function runBookGardssalg(
  { provider_id, provider_query, requested_weekday, experience_id, slot_at, party_size, guest_name, guest_email, guest_phone, notes, confirm_outside_hours, ...rest }: BookGardssalgArgs,
  ctx: BookGardssalgCallCtx,
): Promise<BookGardssalgToolResult> {
  // O5-4: re-read at call time; off, `preview` is ignored (as today).
  const previewOn = gardssalgPreviewEnabled();
  const isPreview = previewOn && (rest as { preview?: unknown }).preview === true;
  // «Vis som offentlig» (dev-request 2026-10-22-opplevagent-mine-valg-
  // gardssalg, O2a) is a read-only admin view of the public surfaces: no
  // visit request is ever created inside it.
  if (isAsPublicView()) {
    return jsonToolResult({ success: false, reason: "as_public_read_only", message: "The as-public view is read-only; no visit request was sent." }, true);
  }
  try {
    // ─── Step 0 (dev-request 2026-09-16-opplevagent-en-setning-booking-
    // via-ai): «hos X» → provider_id. provider_id, when given, wins
    // untouched (existing callers unaffected). Otherwise provider_query
    // is resolved to exactly ONE producer or answered honestly — never a
    // guess between candidates, never a booking on a 'none'.
    let resolvedProviderId = typeof provider_id === "string" && provider_id.trim() ? provider_id.trim() : "";
    let resolvedFromQuery: string | null = null;
    if (!resolvedProviderId) {
      const pq = typeof provider_query === "string" ? provider_query.trim() : "";
      if (!pq) return jsonToolResult(providerQueryMissingPayload(), true);
      const resolution = resolveGardssalgProviderByQuery(pq, { surface: "mcp" });
      if (resolution.kind === "none") return jsonToolResult(providerNotFoundPayload(pq));
      if (resolution.kind === "ambiguous") return jsonToolResult(providerAmbiguousPayload(pq, resolution.candidates));
      resolvedProviderId = resolution.provider.id;
      resolvedFromQuery = pq;
    }

    // ─── Step 0b: the stated weekday («fredag») must agree with slot_at
    // in Europe/Oslo — otherwise answer with the nearest matching dates
    // and create nothing. Runs on the RAW slot_at (naked local or ISO).
    const weekdayCheck = checkRequestedWeekday(slot_at, requested_weekday);
    if (!weekdayCheck.ok) {
      return weekdayCheck.reason === "unknown_weekday"
        ? jsonToolResult(unknownWeekdayPayload(weekdayCheck.requested_weekday), true)
        : jsonToolResult(weekdayMismatchPayload(weekdayCheck.mismatch));
    }

    // Build a candidate object matching BookingInput's own field names
    // and hand it straight to BookingInputSchema.safeParse() — the SAME
    // zod schema POST /api/opplevelser/book runs. This is the ONLY place
    // the actual business rules (email format, party_size 1-50, string
    // length caps, …) are enforced; BookGardssalgInputSchema above is
    // deliberately loose so those rules are never duplicated/forked.
    const candidate: Record<string, unknown> = {
      provider_id: resolvedProviderId,
      slot_at,
      party_size,
      guest_name,
      guest_email,
    };
    if (experience_id) candidate.experience_id = experience_id;
    if (guest_phone) candidate.guest_phone = guest_phone;
    if (notes) candidate.notes = notes;
    if (confirm_outside_hours) candidate.confirm_outside_hours = confirm_outside_hours;

    const parsed = BookingInputSchema.safeParse(candidate);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            pending: false,
            error: "invalid_input",
            message: `Ugyldig forespørsel: ${issues}. / Invalid request: ${issues}.`,
          }, null, 2),
        }],
        isError: true,
      };
    }

    // ─── Same gate as POST /api/opplevelser/book (dark-launch-stop) ───
    // Only booking_live=1 producers, AND (for real, non-hidden providers)
    // only while BOOKING_DISPATCH_ENABLED="true" globally — see
    // isBookingPaused() in services/booking-store.ts, never re-derived
    // here. An unknown provider_id falls through the same path (no row
    // -> booking_live undefined -> "not live"), same as the web form.
    const provider = getProviderById(parsed.data.provider_id) as
      | { navn?: string | null; slug?: string | null; booking_live?: number | null; epost?: string | null; catalog_hidden?: number | null; is_test_provider?: number | null; opening_hours_text?: string | null; claimed_at?: string | null; producer_type?: string | null; alcohol_categories?: string | null }
      | null;
    // Echoed on every outcome below so the assistant can name the producer
    // it acted on (and link the profile when booking is not activated).
    // Never epost/telefon — those never leave the server here.
    const providerInfo = provider
      ? {
          id: parsed.data.provider_id,
          navn: String(provider.navn ?? ""),
          profile_url: gardssalgProfileUrl(provider.slug ?? null),
          ...(resolvedFromQuery ? { resolved_from_query: resolvedFromQuery } : {}),
        }
      : null;
    const slotLocal = formatSlotOslo(parsed.data.slot_at);
    if (isBookingPaused(provider?.booking_live ?? null, provider?.catalog_hidden ?? null, provider?.is_test_provider ?? null)) {
      // Owned profile that is off: "tar ikke imot forespørsler nå", not
      // "ikke aktivert ennå" (G1 item 7). Never-claimed: unchanged copy.
      const notTaking = gardssalgNotTakingRequestsText(provider?.claimed_at ?? null);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            pending: false,
            rejected: true,
            reason: "not_live",
            provider: providerInfo,
            message:
              (providerInfo?.navn ? `${providerInfo.navn}: ` : "") +
              (notTaking ? notTaking.no : BOOKING_NOT_ACTIVATED_MSG) +
              (providerInfo?.profile_url ? ` Gjesten kan ta kontakt via profilsiden: ${providerInfo.profile_url}.` : "") +
              (notTaking ? ` / ${notTaking.en}` : " / Booking is not activated for this producer yet.") +
              (providerInfo?.profile_url ? ` The guest can get in touch via the profile page: ${providerInfo.profile_url}.` : ""),
          }, null, 2),
        }],
      };
    }

    // «Mine valg» booking.pause (dev-request 2026-10-22-opplevagent-mine-
    // valg-gardssalg O1a): the owner's seasonal pause — same not-taking
    // line as above (G1 item 7). Off unless OA_OWNER_FEATURES_ENABLED and
    // the producer is allowlisted.
    if (gardssalgBookingPausedByOwner(parsed.data.provider_id)) {
      const t = GARDSSALG_NOT_TAKING_REQUESTS_TEXT;
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            pending: false,
            rejected: true,
            reason: "owner_paused",
            provider: providerInfo,
            message:
              (providerInfo?.navn ? `${providerInfo.navn}: ` : "") + t.no +
              (providerInfo?.profile_url ? ` Gjesten kan ta kontakt via profilsiden: ${providerInfo.profile_url}.` : "") +
              ` / ${t.en}` +
              (providerInfo?.profile_url ? ` The guest can get in touch via the profile page: ${providerInfo.profile_url}.` : ""),
          }, null, 2),
        }],
      };
    }

    // ─── dev-request 2026-07-14-booking-flyt-v1, slice 1 ("myk åpnings-
    // tidsvalidering") — the SAME shared choke point POST /api/
    // opplevelser/book and the no-JS SSR fallback use. HARD-rejects a
    // past/too-far-ahead slot; SOFTLY warns (still success:false, but not
    // an MCP error — the agent is expected to retry with
    // confirm_outside_hours:true if it still wants that time) when the
    // slot falls outside the provider's stated opening_hours_text.
    const slotCheck = checkBookingSlotAllowed(
      bookingHoursOf(parsed.data.provider_id),
      { slot_at: normaliseBookingSlotInput(parsed.data.slot_at), confirm_outside_hours: parsed.data.confirm_outside_hours },
    );
    if (!slotCheck.ok) {
      const body = slotCheck.body as {
        error?: string;
        outside_hours?: boolean;
        opening_hours_text?: string | null;
        message?: string;
      };
      if (body.outside_hours) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              success: false,
              pending: false,
              outside_hours: true,
              provider: providerInfo,
              slot_at_local: slotLocal,
              opening_hours_text: body.opening_hours_text ?? null,
              message:
                (body.message ?? "") +
                " / The requested time falls outside the producer's stated opening hours. " +
                "Retry this tool with confirm_outside_hours: true if you still want that exact time.",
            }, null, 2),
          }],
        };
      }
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            pending: false,
            rejected: true,
            reason: "slot_bounds",
            provider: providerInfo,
            slot_at_local: slotLocal,
            message: `${body.error ?? "Ugyldig tidspunkt."} / The requested time is invalid — it must be in the future and within the booking window.`,
          }, null, 2),
        }],
        isError: true,
      };
    }

    // O1-3 (G6/G7): duplicate guard + request caps, behind
    // GARDSSALG_BOOKING_CAP_ENABLED (flag off → always "ok", no DB read).
    // Either outcome: no new row and no e-mail.
    const guard = checkGardssalgBookingGuard(parsed.data);
    if (guard.kind === "duplicate") {
      const existing = getBookingByRef(guard.booking_ref);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: true,
            pending: true,
            duplicate: true,
            status: existing?.status ?? "reserved",
            booking_ref: guard.booking_ref,
            provider: providerInfo,
            slot_at_local: existing ? formatSlotOslo(existing.slot_at) : slotLocal,
            message: `${duplicateMessage(guard.booking_ref, "no")} / ${duplicateMessage(guard.booking_ref, "en")}`,
          }, null, 2),
        }],
      };
    }
    if (guard.kind === "cap_reached") {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            pending: false,
            cap_reached: true,
            reason: "cap_reached",
            cap: guard.cap,
            limit: guard.limit,
            provider: providerInfo,
            slot_at_local: slotLocal,
            message: `${capReachedMessage(guard.cap, "no", providerInfo?.navn)} / ${capReachedMessage(guard.cap, "en", providerInfo?.navn)}`,
          }, null, 2),
        }],
      };
    }

    // O5-4: every check above has passed; preview stops here — no row, no
    // e-mail, no interaction log. Nothing about the guest is logged.
    const notices = previewOn
      ? gardssalgPreviewNotices({ hasAlcohol: gardssalgProducerHasAlcohol(provider), guestPhone: parsed.data.guest_phone, notes: parsed.data.notes })
      : null;
    if (isPreview && notices) {
      return jsonToolResult({
        success: true,
        preview: true,
        sent: false,
        pending: false,
        provider: providerInfo,
        slot_at_local: slotLocal,
        party_size: parsed.data.party_size,
        shared_with_producer: notices.shared_with_producer,
        privacy_url: notices.privacy_url,
        message: [
          bookPreviewMessage({ produsent: providerInfo?.navn || parsed.data.provider_id, slotAt: normaliseBookingSlotInput(parsed.data.slot_at), antall: parsed.data.party_size }),
          ...notices.lines,
        ].join("\n"),
      });
    }

    let booking;
    try {
      // "mcp" only stamps the channel column for analytics — createBooking()
      // is the exact same function (same DB table, same confirm-token +
      // respond-token issuance) the web form calls; nothing here reimplements it.
      // F1-1: which AI assistant, stored only as a fixed label
      // (sessionSourceClient above).
      booking = createBooking(parsed.data, "mcp", { sourceClient: ctx.sourceClient() });
    } catch (err: any) {
      console.error("[book_gardssalg] createBooking failed", err);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            pending: false,
            error: "internal_error",
            message: "Kunne ikke opprette påmelding. / Could not create the booking request.",
          }, null, 2),
        }],
        isError: true,
      };
    }

    // O5-1: the guest's secret reference, only with the flag on (flag off:
    // nothing generated or stored, result byte-identical). Fail-open: a
    // failure here never fails the already-stored request; the result
    // then simply has no guest_ref. Never log the reference.
    let guestRef: string | null = null;
    if (guestRefEnabled()) {
      try {
        guestRef = issueGuestRef(booking.booking_id);
      } catch {
        console.error("[book_gardssalg] guest_ref not issued", booking.booking_ref);
      }
    }

    // Fire-and-forget — the SAME two sends POST /api/opplevelser/book
    // triggers, never blocking the tool response on either.
    sendBookingConfirmation(booking).catch((e) =>
      console.error("[book_gardssalg] confirmation email failed", booking.booking_ref, e),
    );
    sendProducerNotification(booking, provider?.epost ?? null, provider?.opening_hours_text ?? null).catch((e) =>
      console.error("[book_gardssalg] producer notification failed", booking.booking_ref, e),
    );

    try {
      ctx.logInteraction(booking.booking_ref);
    } catch { /* fail-open: never affects the tool result */ }

    // NB: deliberately NEVER returns confirm_token/confirm_url — exactly
    // like POST /api/opplevelser/book's own response (see that handler's
    // comment): that credential belongs to the PRODUCER's attendance-
    // resolution flow, and handing it to the calling agent would let it
    // resolve its own booking. This tool has no way to confirm a
    // booking — only the PRODUCER's own response (via their emailed
    // respond-link) can do that.
    const result = {
          success: true,
          pending: true,
          status: booking.status,
          booking_ref: booking.booking_ref,
          source: booking.source,
          confirmation_required: true,
          // dev-request 2026-09-16: what was booked, in words the assistant
          // can read straight back to the guest.
          provider: providerInfo,
          slot_at_local: slotLocal,
          party_size: booking.party_size,
          // O1-1 (R11): same field as POST /api/opplevelser/book.
          producer_notification: { status: producerNotifyAddressStatus(provider?.epost) },
          message:
            `Produsent: ${providerInfo?.navn || parsed.data.provider_id} · Tidspunkt: ${slotLocal} · ${booking.party_size} person(er). ` +
            `Reservasjonsforespørsel mottatt (${booking.booking_ref}) — status: PENDING/AVVENTER. ` +
            `En bekreftelse på forespørselen er sendt til ${booking.guest_email}; produsenten er varslet ` +
            `og svarer på e-post (bekrefter, foreslår nytt tidspunkt eller avslår) — reservasjonen blir ` +
            `IKKE endelig før produsenten har svart. / ` +
            `Reservation request received (${booking.booking_ref}) — status: PENDING. A confirmation ` +
            `email has been sent to ${booking.guest_email}; the producer has been notified and will ` +
            `respond by email (confirm, propose another time, or decline) — the booking only becomes ` +
            `final once the producer responds, and this tool can never confirm it itself.`,
    };
    // O5-1 (flag on): + guest_ref and the guest's own read-only status page
    // (the same link the receipt e-mail carries), and the OA-2 `book.ok`
    // text: the e-mails are being sent, not already sent.
    const statusUrl = guestRef ? guestStatusUrl(booking) : null;
    const payload = guestRef && statusUrl
      ? {
          ...result,
          guest_ref: guestRef,
          status_url: statusUrl,
          message: bookOkMessage({
            ref: booking.booking_ref,
            produsent: providerInfo?.navn || parsed.data.provider_id,
            epost: booking.guest_email,
            fristIso: booking.respond_token_expires_at,
            statusUrl,
          }),
        }
      : result;
    // O5-4 (flag on): + what is shared, the privacy link, the age line.
    const finalPayload = notices
      ? { ...payload, shared_with_producer: notices.shared_with_producer, privacy_url: notices.privacy_url, message: [payload.message, ...notices.lines].join("\n") }
      : payload;
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(finalPayload, null, 2),
      }],
    };
  } catch (err: any) {
    return toolInternalError("book_gardssalg", err);
  }
}

/**
 * runBookGardssalg plus the O5-8 outcome row, as the MCP tool's
 * withFunnelOutcome wrapper writes it: one row per call, fail-open, the result
 * returned untouched.
 */
export async function runBookGardssalgWithFunnelOutcome(args: BookGardssalgArgs, ctx: BookGardssalgCallCtx): Promise<BookGardssalgToolResult> {
  let result: BookGardssalgToolResult;
  try {
    result = await runBookGardssalg(args, ctx);
  } catch (err) {
    try { recordGardssalgFunnelEvent("internal_error", ctx.sourceClient()); } catch { /* fail-open */ }
    throw err;
  }
  try { recordGardssalgFunnelEvent(classifyBookGardssalgResult(result), ctx.sourceClient()); } catch { /* fail-open */ }
  return result;
}

export function registerExperienceTools(
  server: McpServer,
  getClientIdentity?: () => string | undefined,
  getRequestMeta?: () => RequestMeta | undefined,
): void {
  // «Klikk fra AI-svar» slice 3: experience, provider and gårdssalg profile
  // links in every tool result (text and structuredContent) are tagged for AI
  // (utm_medium=mcp). The ChatGPT widget does NOT use the tagged link yet: its
  // pageUrl() still builds the link from `slug`, because the widget template
  // is hash-frozen while OpenAI reviews the app (spec item 10 deferred).
  tagMcpToolResults(server, () => getClientIdentity?.());

  // «Med i AI-svar» (dev-request 2026-10-14-med-i-ai-svar-per-profil, S2): the
  // experiences / gårdssalg producers a data tool hands the caller, counted
  // with the same rules as rfb (profile-ai-deliveries.ts recordMcpDelivery).
  type ToolExtra = { sessionId?: string; requestInfo?: { headers?: Record<string, string | string[] | undefined> } } | undefined;
  // F1-1: which AI assistant (session identity, else this call's headers /
  // initialize client name; the same rule as the profile-link tagging), as a
  // fixed label or null.
  const sessionSourceClient = (extra: unknown): string | null => sourceClientLabel(
    getClientIdentity?.()
      ?? aiClientFromHeaders((extra as ToolExtra)?.requestInfo?.headers, (server as any).server?.getClientVersion?.()?.name ?? null),
  );
  // O5-8: one outcome row per discover_gardssalg / book_gardssalg call (counts
  // only, services/gardssalg-mcp-funnel.ts). The handler's result is returned
  // untouched; the write is fail-open.
  const withFunnelOutcome = <A, E, R>(outcomeOf: (result: R) => GardssalgFunnelOutcome, handler: (args: A, extra: E) => Promise<R>) =>
    async (args: A, extra: E): Promise<R> => {
      let result: R;
      try {
        result = await handler(args, extra);
      } catch (err) {
        try { recordGardssalgFunnelEvent("internal_error", sessionSourceClient(extra)); } catch { /* fail-open */ }
        throw err;
      }
      try { recordGardssalgFunnelEvent(outcomeOf(result), sessionSourceClient(extra)); } catch { /* fail-open */ }
      return result;
    };
  const deliver = (tool: string, args: unknown, extra: ToolExtra, profileIds: string[]) => {
    recordMcpDelivery({
      vertical: "experiences",
      tool,
      args,
      profileIds,
      clientName: (server as any).server?.getClientVersion?.()?.name ?? null,
      headers: extra?.requestInfo?.headers,
      sessionId: extra?.sessionId,
    });
  };

  // Tool 1: discover_experiences
  server.registerTool(
    "discover_experiences",
    {
      title: "Find experiences, tastings and producer visits in Norway",
      description:
        "Search Opplevagent's published catalogue of experiences in Norway, including food and drink tastings " +
        "and producer visits (smaking, besøk hos drikkeprodusenter). " +
        "Filtrer på fylke (county), kategori, vær, sesong, innendørs/utendørs, gruppestørrelse, " +
        "pris og varighet. / Filter by county, category, weather, season, indoor/outdoor, group size, " +
        "price, and duration. " +
        "Also supports near-me search via lat/lng (+ optional radius_km): when given, results include " +
        "a rounded distance_km and a geo_precision flag ('address' = exact, 'kommune' = approximate " +
        "municipality centroid) and are sorted nearest-first. " +
        "Returns title, category, location (fylke/kommune), description, and booking URL if available. " +
        "Only verified experiences from active providers (Brreg-checked) are returned. " +
        "Covers Norway only: pass the user's request in `query`; for a place outside Norway (e.g. Kenya) the tool " +
        "returns no experiences, and the answer is that Opplevagent only covers Norway. " +
        "Food-product shopping such as buying stockfish is outside this tool's scope. " +
        "Pass that intent in query; an out_of_scope response must not be retried as a general discovery search. " +
        "Examples: 'hva kan vi finne på i Troms om vinteren?' (fylke='Troms', season='winter'), " +
        "'wildlife experiences' (category='dyreliv_safari'), 'outdoor activities in Oslo for 4 people', " +
        "'experiences within 50km of lat 69.65 / lng 18.95'.",
      inputSchema: DiscoverExperiencesInputSchema,
      annotations: {
        title: "Discover Norwegian experiences",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // Closed world: reads only Opplevagent's own catalogue database and
        // calls no outside service. Returning a provider's URL is not
        // "interacting" with that provider. (ChatGPT app review 2026-09-24:
        // this used to be true with a "results link out" justification — the
        // same kind of read-only DB lookup as list_experience_categories.)
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: WIDGET_LIST_URI },
        "openai/outputTemplate": WIDGET_LIST_URI,
        "openai/toolInvocation/invoking": "Searching experiences…",
        "openai/toolInvocation/invoked": "Found experiences",
      },
    },
    async ({ query, fylke: fylkeAsSent, kommune: kommuneAsSent, category, weather, season, indoor_outdoor, group_size, age, max_price, duration_max, language, lat, lng, radius_km, sort, limit, added_since }, extra) => {
      // S2 (2026-12-05): `added_since` is refused, like lokal_discover's,
      // before anything is read (services/mcp-input-limits.ts).
      let addedSinceIso: string | undefined;
      if (added_since !== undefined) {
        const parsed = parseMcpAddedSince(added_since);
        if (parsed === null) return mcpInvalidAddedSinceResult();
        addedSinceIso = new Date(parsed).toISOString();
      }
      // dev-request 2026-10-17-integrasjonstest-oppfolging, slice I-Y2 (FUNN
      // strukturerte-stedsfelt-uten-lengdetak): `fylke` and `kommune` are place
      // names, cut to MAX_NAME_CHARS at a word boundary (utils/free-text.ts)
      // before the filter, the free-text reading and the answer use them.
      const fylke = capName(fylkeAsSent);
      const kommune = capName(kommuneAsSent);
      try {
        const filter: DiscoverFilter = {};
        if (fylke) filter.fylke = fylke;
        if (kommune) filter.kommune = kommune;
        if (category) filter.category = normalizeExperienceCategory(category);
        if (weather) filter.weather = weather;
        if (season) filter.season = season;
        if (indoor_outdoor) filter.indoor_outdoor = indoor_outdoor;
        if (typeof group_size === "number") filter.group_size = group_size;
        if (typeof age === "number") filter.age = age;
        if (typeof max_price === "number") filter.max_price = max_price;
        if (typeof duration_max === "number") filter.duration_max = duration_max;
        if (language) filter.language = language;
        if (typeof lat === "number") filter.lat = lat;
        if (typeof lng === "number") filter.lng = lng;
        if (typeof radius_km === "number") filter.radius_km = radius_km;
        if (sort) filter.sort = sort;
        const hasGeo = typeof filter.lat === "number" && typeof filter.lng === "number";

        // `query` only decides when no place filter was given: "flying in from
        // London, what can we do in Tromsø?" arrives with kommune='Tromsø' and
        // must be searched, not refused because the text names London.
        const placeGiven = Boolean(fylke || kommune) || hasGeo;
        // No schema max on purpose: a model that pastes the whole message
        // must not fail the call; only the first 300 characters are read.
        const queryText = typeof query === "string" ? query.slice(0, 300) : undefined;
        const foreign = outsideNorwayPlace({ fylke, kommune, lat, lng, query: placeGiven ? undefined : queryText });
        if (foreign) return outsideNorwayResult(foreign, "experiences", filter);
        if (isStockfishPurchase(queryText)) return stockfishPurchaseResult(filter);

        // A category that is not a real slug even after normalisation used to
        // be relaxed away like an over-narrow filter, so the caller silently
        // got every category. Say so instead and name the valid slugs; the
        // gårdssalg entry from list_experience_categories points at its own
        // tool. (ChatGPT app re-review 2026-10-03.) Also run for a category
        // read from `query` below ("gårdssalg i Hardanger").
        const categoryPointer = (extraFields: Record<string, unknown> = {}) => {
          if (!filter.category) return null;
          const slugs = listCategorySlugs();
          const pointer =
            filter.category === GARDSSALG_CATEGORY
              ? "Gårdssalg-produsenter søkes med verktøyet discover_gardssalg. / Farm-sale drink producers are searched with the discover_gardssalg tool."
              : slugs.length > 0 && !slugs.includes(filter.category)
                ? `Ukjent kategori «${filter.category}». Gyldige kategorier: ${slugs.join(", ")}. / Unknown category "${filter.category}". Valid categories: ${slugs.join(", ")}.`
                : null;
          if (!pointer) return null;
          const result = { summary: pointer, count: 0, filter_applied: filter, ...extraFields, valid_categories: slugs, experiences: [] };
          return {
            structuredContent: result,
            content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          };
        };
        const explicitCategoryPointer = categoryPointer();
        if (explicitCategoryPointer) return explicitCategoryPointer;

        // ── Free-text `query` (dev-request 2026-10-16-opplevagent-mcp-fritekst-
        // query, S2). It used to be read only by the two checks above, so a
        // query-only call ("hvalsafari i Tromsø") searched with an empty filter
        // and got the first rows of the whole country. The query now fills the
        // keys the caller left empty; explicit arguments always win (see
        // interpretDiscoverQuery for the place and search-word rules).
        const explicitKeyCount = Object.keys(filter).length;
        const fromQuery: Array<keyof DiscoverFilter> = [];
        let queryInterpretation: Record<string, unknown> | undefined;
        let queryHasContent = false;
        let near: DiscoverQueryInterpretation["near"];
        let unusedWords: string[] = [];
        if (queryText) {
          const explicit = { fylke, kommune, lat, lng, category: filter.category, season, weather, indoor_outdoor };
          unusedWords = unusedSearchWords(queryText, explicit);
          const read = interpretDiscoverQueryNearTown(queryText, explicit);
          queryHasContent = read.hasContent;
          const fill = <K extends keyof DiscoverFilter>(key: K, value: DiscoverFilter[K] | undefined) => {
            if (value === undefined || filter[key] !== undefined) return;
            filter[key] = value;
            fromQuery.push(key);
          };
          fill("kommune", read.kommune);
          fill("kommuner", read.kommuner);
          fill("fylke", read.fylke);
          fill("fylker", read.fylker);
          fill("category", read.category);
          fill("not_categories", read.not_categories);
          fill("season", read.season);
          fill("weather", read.weather);
          fill("indoor_outdoor", read.indoor_outdoor);
          fill("text_terms", read.terms);
          near = read.near;
          if (near) {
            fill("lat", near.lat);
            fill("lng", near.lng);
            fill("radius_km", NEAR_PLACE_RADIUS_KM);
          }
          if (fromQuery.length > 0) {
            const { hasContent: _hasContent, ...values } = read;
            queryInterpretation = { source: "query", ...values };
          }
        }
        // "gårdssalg i Hardanger" gets the same pointer as category='gardssalg'.
        if (filter.category === GARDSSALG_CATEGORY && fromQuery.includes("category")) {
          const pointer = categoryPointer({ query_interpretation: queryInterpretation });
          if (pointer) return pointer;
        }

        // Every answer below is logged and counted the same way. Logged as
        // structured keys only: never the raw query, and of the search words
        // only how many there were (felles regel 5).
        const finish = (result: Record<string, unknown>, deliveredIds: string[]) => {
          const { text_terms: loggedTerms, ...loggedFilter } = filter;
          const logged = loggedTerms ? { ...loggedFilter, text_terms_count: loggedTerms.length } : loggedFilter;
          try {
            logExperiencesInteraction({
              skill: "discover_experiences",
              queryText: Object.keys(logged).length ? JSON.stringify(logged) : undefined,
              ctx: { clientIdentity: getClientIdentity?.(), requestMeta: getRequestMeta?.() },
            });
          } catch { /* fail-open: never affects the tool result */ }

          deliver("discover_experiences", filter, extra, deliveredIds);
          // structuredContent is what the experiences-list widget reads
          // (window.openai.toolOutput); the text block keeps the same JSON for
          // MCP clients without widget support.
          return {
            structuredContent: result,
            content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          };
        };

        // Zero answers instead of a list that only looks like a match (the A2A
        // guard of lokal#824, mirrored): the query had words but nothing to
        // search by; the place has nothing; or every filter read from the
        // query was relaxed away, leaving the unfiltered catalogue. The place,
        // given or read from the query, is never relaxed away (S2, S3): a
        // kommune without hits is widened once to its fylke, then it is zero.
        // Search words are relaxed gradually before they are dropped
        // (discoverExperiencesRelaxed), so this zero means no row has any of them.
        // S2: `added_since` only narrows the search. It is set here, after the
        // explicit-key count and the query reading, so it never counts as a
        // search criterion of its own and is never relaxed away.
        if (addedSinceIso) filter.added_since = addedSinceIso;
        let zeroHitReason: "unrecognized_query" | "place_no_match" | "relaxation_exhausted" | undefined =
          queryHasContent && fromQuery.length === 0 && explicitKeyCount === 0 ? "unrecognized_query" : undefined;
        let termsMatchedNothing = false;
        const placeKeys = (["kommune", "kommuner", "fylke", "fylker"] as const).filter((k) => filter[k] !== undefined);
        const relaxed = zeroHitReason
          ? null
          : discoverExperiencesRelaxed(filter, limit ?? 20, { protectKeys: placeKeys, widenKommuneToFylke: true, nearestOfKind: !!near });
        const results = relaxed?.results ?? [];
        const relaxedKeys = relaxed?.relaxedKeys ?? [];
        if (relaxed && results.length === 0 && (placeKeys.length > 0 || near)) {
          zeroHitReason = "place_no_match";
        } else if (relaxed && fromQuery.length > 0 && relaxedKeys.length > 0 && Object.entries(relaxed.appliedFilter).every(([k, v]) => k === "added_since" || k === "not_categories" || v === undefined)) {
          termsMatchedNothing = fromQuery.every((k) => k === "text_terms") && explicitKeyCount === 0;
          zeroHitReason = termsMatchedNothing ? "unrecognized_query" : "relaxation_exhausted";
        }
        const leftOutNote = buildLeftOutNote(filter, near?.name);
        if (zeroHitReason) {
          let summary: string;
          let suggestions: string[] = [];
          if (zeroHitReason === "place_no_match") {
            const place = filter.kommune ?? filter.kommuner?.join(", ") ?? filter.fylke ?? filter.fylker?.join(", ") ?? near?.name;
            const widenedTo = relaxedKeys.includes(KOMMUNE_TO_FYLKE_STEP) ? relaxed?.appliedFilter.fylke : undefined;
            summary =
              `Ingen opplevelser funnet i ${place}${widenedTo ? ` eller ellers i ${widenedTo}` : ""}. ` +
              "Opplevagent viser ikke treff fra resten av landet i stedet. / " +
              `No experiences found in ${place}${widenedTo ? ` or elsewhere in ${widenedTo}` : ""}. ` +
              "Opplevagent does not fall back to results from the rest of the country.";
            // Places that do have experiences for the rest of the request; each
            // suggestion returns hits.
            const { kommune: _k, kommuner: _ks, fylke: _f, fylker: _fs, ...rest } = filter;
            if (near) for (const key of ["lat", "lng", "radius_km"] as const) delete rest[key];
            suggestions = buildNarrowingSuggestions(discoverExperiencesRelaxed(rest, limit ?? 20).results, ["kommune", "fylke"]);
          } else if (termsMatchedNothing) {
            summary =
              "Søket nevner verken sted, kategori, sesong eller vær, og ingen opplevelse inneholder søkeordene i det — ingen treff. " +
              "Prøv f.eks. «hvalsafari i Tromsø», eller oppgi fylke, kommune eller category. / " +
              "The query names no place, category, season or weather, and no experience contains its search words — no matches. " +
              'Try e.g. "whale safari in Tromsø", or pass fylke, kommune or category.';
          } else if (zeroHitReason === "unrecognized_query") {
            summary =
              "Fant ingen gjenkjennelige søkekriterier eller treff i søket (sted, kategori, sesong, vær eller søkeord) — ingen treff. " +
              "Prøv f.eks. «hvalsafari i Tromsø», eller oppgi fylke, kommune eller category. / " +
              "No recognisable criteria or matches in the query (place, category, season, weather or keywords) — no matches. " +
              'Try e.g. "whale safari in Tromsø", or pass fylke, kommune or category.';
          } else {
            const labels = formatFilterLabels(relaxedKeys);
            summary =
              `Ingen opplevelser funnet med filtrene fra søket — heller ikke etter å ha løsnet: ${labels}. / ` +
              `No experiences found for the filters read from the query — not even after relaxing: ${labels}.`;
            suggestions = buildNarrowingSuggestions(results, relaxedKeys);
          }
          if (leftOutNote) summary += ` ${leftOutNote}`;
          return finish({
            summary,
            count: 0,
            filter_applied: filter,
            query_interpretation: queryInterpretation,
            relaxed_filters: relaxedKeys.length > 0 ? relaxedKeys : undefined,
            suggestions: suggestions.length > 0 ? suggestions : undefined,
            zero_hit_reason: zeroHitReason,
            valid_categories: zeroHitReason === "unrecognized_query" ? listCategorySlugs() : undefined,
            experiences: [],
          }, []);
        }

        const relaxationNote = near && relaxedKeys.includes("radius_km")
          ? buildNearestNote(near.name, NEAR_PLACE_RADIUS_KM, results[0].distance_km)
          : buildRelaxationNote(relaxedKeys);

        let summary =
          results.length === 0
            ? "Ingen opplevelser funnet med de angitte filtrene. / No experiences found matching the given filters."
            : `Fant ${results.length} opplevelse(r). / Found ${results.length} experience(s).`;
        if (relaxationNote) summary += ` ${relaxationNote}`;
        if (addedSinceIso && results.length > 0) {
          summary += ` Nye siden ${added_since}, nyeste først. / Published since ${added_since}, newest first.`;
        }
        if (relaxed?.textTermsMatched !== undefined) {
          summary += ` ${buildTermsMatchedNote(filter.text_terms?.length ?? 0, relaxed.textTermsMatched)}`;
        }
        if (fromQuery.includes("kommune") && relaxedKeys.includes(KOMMUNE_TO_FYLKE_STEP)) {
          summary += ` ${buildKommuneEmptyNote(filter.kommune!, relaxed!.appliedFilter.fylke!)}`;
        }
        const unusedNote = relaxed && results.length > 0 ? buildUnusedWordsNote(unusedWords, relaxed.appliedFilter) : null;
        if (unusedNote) summary += ` ${unusedNote}`;
        if (leftOutNote) summary += ` ${leftOutNote}`;

        const suggestions = buildNarrowingSuggestions(results, relaxedKeys);

        const formatted = results.map((e) => ({
          id: e.id,
          slug: e.slug ?? null,
          title: e.title,
          title_no: e.title_no ?? null,
          category: e.category ?? null,
          subcategory: e.subcategory ?? null,
          fylke: e.fylke ?? null,
          kommune: e.kommune ?? null,
          indoor_outdoor: e.indoor_outdoor ?? null,
          season: e.season ?? [],
          price_from: e.price_from ?? null,
          price_unit: e.price_unit ?? null,
          duration_min: e.duration_min ?? null,
          duration_max: e.duration_max ?? null,
          description: e.description
            ? e.description.slice(0, 300) + (e.description.length > 300 ? "…" : "")
            : null,
          booking_url: cleanHttpUrl(e.booking_url),
          booking_type: e.booking_type ?? null,
          ...buildExperienceVisibilityFields(e),
          tags: e.tags ?? [],
          // Only present when an origin (lat/lng) was given. geo_precision
          // tells the caller whether distance_km is an exact address-based
          // distance or an approximate kommune-centroid distance — never
          // presented as exact when it isn't.
          ...(hasGeo || near ? { distance_km: e.distance_km ?? null, geo_precision: e.geo_precision ?? null } : {}),
        }));

        // Filters that cannot narrow anything because no published experience
        // carries the field (group_size / age / language): say so.
        let unfilterable: string[] = [];
        try { unfilterable = unfilterableDiscoverFields(filter); } catch { unfilterable = []; }

        const result = {
          summary,
          count: results.length,
          filter_applied: filter,
          query_interpretation: queryInterpretation,
          unfilterable_fields: unfilterable.length > 0 ? unfilterable : undefined,
          relaxed_filters: relaxedKeys.length > 0 ? relaxedKeys : undefined,
          suggestions: suggestions.length > 0 ? suggestions : undefined,
          experiences: formatted,
        };

        return finish(result, results.map((e) => e.id));
      } catch (err: any) {
        // Defensive: DB not open or other failure -> graceful degradation
        if (err.message?.includes("database") || err.message?.includes("no such table") || err.message?.includes("getDb")) {
          return {
            content: [{ type: "text" as const, text: "Ingen data tilgjengelig for oyeblikket. / No experience data available at this time." }],
          };
        }
        return toolInternalError("discover_experiences", err);
      }
    }
  );

  // Tool 2: list_experience_categories
  server.registerTool(
    "list_experience_categories",
    {
      title: "List experience categories in Norway",
      description:
        "List the experience categories in Opplevagent's catalogue for Norway, such as food and drink (mat og drikke), " +
        "with the number of verified experiences in each category. " +
        "Henter alle kategorier med antall verifiserte opplevelser. " +
        "Use this to understand what kinds of experiences are available before " +
        "calling discover_experiences with a specific category filter. " +
        "Example question: 'hvilke typer opplevelser finnes i Norge?', 'what categories are available?'.",
      inputSchema: ListExperienceCategoriesInputSchema,
      annotations: {
        title: "List experience categories",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        // dev-request 2026-07-20-gardssalg-mcp-discoverability: the gårdssalg
        // vertical (farm-sale drink producers) has zero rows in `experiences`
        // (see getGardssalgProviderBySlug's doc comment in experience-store.ts)
        // so listCategories() never surfaces it — append one synthetic entry
        // so agents can discover it exists before calling discover_gardssalg.
        // Copy first: listCategories() returns a fresh array from a fresh
        // .all() call each time, but never mutate a store function's return
        // value on principle.
        const categories = [...listCategories()];
        categories.push({ category: GARDSSALG_CATEGORY, count: countGardssalgProviders(undefined, "mcp") });
        const result = {
          count: categories.length,
          categories,
        };
        try {
          logExperiencesInteraction({
            skill: "list_experience_categories",
            ctx: { clientIdentity: getClientIdentity?.(), requestMeta: getRequestMeta?.() },
          });
        } catch { /* fail-open: never affects the tool result */ }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: any) {
        // Defensive: DB not open -> graceful degradation (mirrors safeCategories())
        if (err.message?.includes("database") || err.message?.includes("no such table") || err.message?.includes("getDb")) {
          return {
            content: [{ type: "text" as const, text: "Ingen kategorier tilgjengelig for oyeblikket. / No category data available at this time." }],
          };
        }
        return toolInternalError("list_experience_categories", err);
      }
    }
  );

  // ─── OpenAI Apps SDK resources ──────────────────────────────
  // resources/list returns these two; resources/read returns the HTML content.
  // ChatGPT uses these as output templates referenced by tools via _meta.
  // ChatGPT app review 2026-09-24: served as MCP Apps resources (see
  // registerWidgetResource above) — plain `text/html` is not rendered as a
  // component. The templates themselves live in opplevagent-widgets.ts; see
  // its header for the toolOutput fix.
  registerWidgetResource(
    server,
    "experiences-list",
    WIDGET_LIST_URI,
    EXPERIENCES_LIST_HTML,
    "Cards for the experiences the assistant just found, each with a Details button and a link to opplevagent.no. The assistant should summarise the results briefly rather than repeat every card.",
  );
  registerWidgetResource(
    server,
    "experience-detail",
    WIDGET_DETAIL_URI,
    EXPERIENCE_DETAIL_HTML,
    "A detail card for one experience: category, place, price, duration, season, description and links to the provider and opplevagent.no.",
  );
  registerWidgetResource(server, "experiences-list-legacy", "ui://opplevagent/experiences-list", EXPERIENCES_LIST_HTML,
    "Experience cards for existing conversations.");
  registerWidgetResource(server, "experience-detail-legacy", "ui://opplevagent/experience-detail", EXPERIENCE_DETAIL_HTML,
    "An experience detail card for existing conversations.");
  registerWidgetResource(server, "experience-detail-adult-price", "ui://opplevagent/experience-detail-2026-10-12", EXPERIENCE_DETAIL_HTML,
    "An experience detail card for existing adult-price conversations.");

  // Tool 3: get_experience
  server.registerTool(
    "get_experience",
    {
      title: "Get details for an experience, tasting or visit",
      description:
        "Fetch the full details of one experience in Opplevagent's catalogue, such as a tasting or a producer visit, by its UUID. " +
        "Henter fullstendig informasjon om en opplevelse via UUID. " +
        "Returns title, full description, category, location (fylke/kommune/meeting point), " +
        "indoor/outdoor, season, weather suitability, group size limits, age suitability, " +
        "price, duration, languages, booking URL, and booking type. " +
        "Obtain the UUID from discover_experiences results. " +
        "Example: id 'a1b2c3d4-e5f6-7890-abcd-ef1234567890'.",
      inputSchema: GetExperienceInputSchema,
      annotations: {
        title: "Get experience details",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // Closed world: reads only Opplevagent's own catalogue database and
        // calls no outside service. Returning a provider's URL is not
        // "interacting" with that provider. (ChatGPT app review 2026-09-24:
        // this used to be true with a "results link out" justification — the
        // same kind of read-only DB lookup as list_experience_categories.)
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: WIDGET_DETAIL_URI },
        "openai/outputTemplate": WIDGET_DETAIL_URI,
        "openai/toolInvocation/invoking": "Loading experience…",
        "openai/toolInvocation/invoked": "Loaded experience",
      },
    },
    async ({ id }, extra) => {
      try {
        // Publish-gated read (see the import comment above): a row failing
        // the publish gate returns the exact same not-found result as a
        // missing id — never a distinguishable "exists but hidden" answer.
        const experience = getPublishedExperienceById(id);

        if (!experience) {
          return {
            content: [{ type: "text" as const, text: `Ingen opplevelse funnet med id ${id}. / No experience found with id ${id}.` }],
            isError: true,
          };
        }

        // Return the full hydrated experience record
        const result = {
          id: experience.id,
          title: experience.title,
          title_no: experience.title_no ?? null,
          slug: experience.slug ?? null,
          description: experience.description ?? null,
          category: experience.category ?? null,
          subcategory: experience.subcategory ?? null,
          activity_tags: experience.activity_tags ?? [],
          season: experience.season ?? [],
          indoor_outdoor: experience.indoor_outdoor ?? null,
          weather_dependent: experience.weather_dependent,
          physical_intensity: experience.physical_intensity ?? null,
          duration_min: experience.duration_min ?? null,
          duration_max: experience.duration_max ?? null,
          group_min: experience.group_min ?? null,
          group_max: experience.group_max ?? null,
          age_suitability: experience.age_suitability ?? null,
          min_age: experience.min_age ?? null,
          price_band: experience.price_band ?? null,
          price_from: experience.price_from ?? null,
          price_unit: experience.price_unit ?? null,
          languages: experience.languages ?? [],
          accessibility: experience.accessibility ?? [],
          booking_url: cleanHttpUrl(experience.booking_url),
          booking_type: experience.booking_type ?? null,
          ...buildExperienceVisibilityFields(experience),
          meeting_point: experience.meeting_point ?? null,
          kommune: experience.kommune ?? null,
          fylke: experience.fylke ?? null,
          verification_status: experience.verification_status ?? null,
          tags: experience.tags ?? [],
        };

        try {
          logExperiencesInteraction({
            skill: "get_experience",
            queryText: id,
            ctx: { clientIdentity: getClientIdentity?.(), requestMeta: getRequestMeta?.() },
          });
        } catch { /* fail-open: never affects the tool result */ }

        deliver("get_experience", { id }, extra, [experience.id]);
        // structuredContent feeds the experience-detail widget; see discover_experiences.
        return {
          structuredContent: result,
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: any) {
        // Defensive: DB not open -> graceful degradation
        if (err.message?.includes("database") || err.message?.includes("no such table") || err.message?.includes("getDb")) {
          return {
            content: [{ type: "text" as const, text: "Ingen data tilgjengelig for oyeblikket. / No experience data available at this time." }],
          };
        }
        return toolInternalError("get_experience", err);
      }
    }
  );

  // Tool 4: discover_gardssalg (dev-request 2026-07-20-gardssalg-mcp-
  // discoverability). Gårdssalg producers have zero rows in `experiences` —
  // see getGardssalgProviderBySlug's doc comment in experience-store.ts —
  // so discover_experiences/get_experience never surface them. This tool is
  // the dedicated search surface over experience_providers for that
  // vertical, backed by searchGardssalgProviders().
  // O5-4: C1/C2 tool texts and the `preview` field only with the flag on.
  const previewTexts = gardssalgPreviewEnabled() ? "on" : "off";
  // O5-6: the cards only for a session registered with the flag on (its
  // tools/list then names the card), and only while the flag is still on.
  // Off: tools/list, resources/list and every result are byte-identical.
  const cardsOn = gardssalgCardsEnabled();
  const cardsNow = (): boolean => cardsOn && gardssalgCardsEnabled();
  server.registerTool(
    "discover_gardssalg",
    {
      title: DISCOVER_GARDSSALG_TITLE[previewTexts],
      description:
        DISCOVER_GARDSSALG_LEAD[previewTexts] +
        "(bryggeri/sideri/vingård/destilleri/mjøderi/gårdskafé/seltzeri). " +
        "Finn norske gårdssalg-produsenter (drikkeprodusenter som selger direkte fra gården) etter fylke, " +
        "kommune og produsenttype. / Filter by county (fylke), municipality (kommune), and producer type. " +
        "Also supports near-me search via lat/lng (+ optional radius_km): when given, results include a " +
        "rounded distance_km and are sorted nearest-first, and rows with no geocoded location are excluded " +
        "(never a fabricated distance). Returns id (the provider_id for book_gardssalg), name, location, producer " +
        "type, profile_url, and an honest booking status " +
        "(live direct booking vs. a dark-launch 'coming soon' note — never overclaims booking availability). " +
        "Include each returned producer's profile_url as a clickable link when available; when booking is paused, tell the user to contact the producer via that profile page. " +
        "To look up ONE specific producer by name (e.g. when the guest says 'book hos Fjordgard Bryggeri'), " +
        "pass `query`. " +
        "Examples: 'gårdssalg i Vestland', 'cideri near lat 60.4 / lng 5.3', 'bryggeri med booking', " +
        "query: 'Fjordgard Bryggeri'.",
      inputSchema: DiscoverGardssalgInputSchema,
      annotations: {
        title: "Discover gårdssalg producers",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // Closed world: reads only Opplevagent's own catalogue database and
        // calls no outside service. Returning a provider's URL is not
        // "interacting" with that provider. (ChatGPT app review 2026-09-24:
        // this used to be true with a "results link out" justification — the
        // same kind of read-only DB lookup as list_experience_categories.)
        openWorldHint: false,
      },
      ...(cardsOn ? cardToolMeta(GARDSSALG_LIST_CARD_URI) : {}),
    },
    withFunnelOutcome(() => "search", async ({ fylke: fylkeAsSent, kommune: kommuneAsSent, producer_type, query, booking_live, lat, lng, radius_km, limit }, extra) => {
      // Slice I-Y2: place names, cut as in discover_experiences.
      const fylke = capName(fylkeAsSent);
      const kommune = capName(kommuneAsSent);
      try {
        const foreign = outsideNorwayPlace({ fylke, kommune, query, lat, lng });
        if (foreign) return outsideNorwayResult(foreign, "gardssalg_producers", { fylke, kommune, query });
        const filter: GardssalgSearchFilter = {};
        if (fylke) filter.fylke = fylke;
        if (kommune) filter.kommune = kommune;
        // Fase 5a/5b: resolveGardssalgProducerTypeFilter (drink-taxonomy.ts)
        // expands one of the six canonical spellings (e.g. the spec's own
        // "mjød") to every known DB spelling of that type; any other value
        // passes through unchanged. See that function's own doc comment.
        if (producer_type) filter.producer_type = resolveGardssalgProducerTypeFilter(producer_type);
        if (typeof query === "string" && query.trim()) {
          const { q, fylke: queryFylke } = splitGardssalgQuery(query);
          if (q) filter.q = q;
          if (queryFylke && !filter.fylke) filter.fylke = queryFylke;
        }
        if (typeof booking_live === "boolean") filter.booking_live = booking_live;
        if (typeof lat === "number") filter.lat = lat;
        if (typeof lng === "number") filter.lng = lng;
        if (typeof radius_km === "number") filter.radius_km = radius_km;
        const hasGeo = typeof filter.lat === "number" && typeof filter.lng === "number";

        // expandDrinkWords: a drink word in `query` («cider», «sider», «øl»)
        // also finds producers of that kind, as producer_type does (dev-request
        // 2026-10-17-integrasjonstest-oppfolging, AI-5).
        const results = searchGardssalgProviders(filter, limit ?? 20, { expandDrinkWords: true, surface: "mcp" });

        const summary =
          results.length === 0
            ? "Ingen gårdssalg-produsenter funnet med de angitte filtrene. / No gårdssalg producers found matching the given filters."
            : `Fant ${results.length} gårdssalg-produsent(er). / Found ${results.length} gårdssalg producer(s).`;

        const withVisitFacts = gardssalgVisitFactsEnabled();
        const formatted = results.map((row) => {
          // catalog_hidden is never 1 here — searchGardssalgProviders()'s base
          // WHERE clause already excludes those rows entirely — so this call
          // site never needs to (and never does) pass a catalog_hidden arg.
          return {
            // `id` is the provider_id book_gardssalg needs. It was MISSING from
            // this row until 2026-09-16 (dev-request …-en-setning-booking-via-
            // ai): the booking tool documented "provider_id from a
            // discover_gardssalg result", but discover never returned one — no
            // AI assistant could complete a booking end-to-end.
            id: row.id,
            navn: row.navn,
            fylke: row.fylke ?? null,
            kommune: row.kommune ?? null,
            producer_type: row.producer_type ?? null,
            // An impossible coordinate is reported as "we do not know", not as a
            // position (Daniel 2026-08-25). An agent that trusts lat/lon would
            // otherwise route a traveller at a producer sitting on 0/0.
            lat: isPlausibleNorwayCoord(row.lat, row.lon) ? row.lat : null,
            lon: isPlausibleNorwayCoord(row.lat, row.lon) ? row.lon : null,
            geocode_confidence: row.geocode_confidence ?? null,
            // One source for the note (services/gardssalg-booking-gate.ts):
            // an owned profile that is off says "tar ikke imot forespørsler
            // nå"; only never-claimed profiles say "åpner snart".
            booking: gardssalgBookingStatus(row),
            profile_url: row.slug ? `${APP_URL}/kategori/gardssalg/produsent/${row.slug}` : null,
            // Only present when an origin (lat/lng) was given — mirrors
            // discover_experiences's own ...(hasGeo ? {...} : {}) spread.
            ...(hasGeo ? { distance_km: row.distance_km ?? null } : {}),
            // O5-5: only with the flag on, and only the fields the producer
            // stated itself (absent otherwise — never null/empty).
            ...(withVisitFacts ? gardssalgVisitFacts(row) : {}),
          };
        });

        const result = {
          summary,
          count: results.length,
          filter_applied: filter,
          gardssalg_producers: formatted,
          presentation_note: "Include each available profile_url as a clickable producer link. When booking.mode is paused, direct contact is via the profile page; no reservation has been sent.",
        };

        try {
          logExperiencesInteraction({
            skill: "discover_gardssalg",
            queryText: Object.keys(filter).length ? JSON.stringify(filter) : undefined,
            ctx: { clientIdentity: getClientIdentity?.(), requestMeta: getRequestMeta?.() },
          });
        } catch { /* fail-open: never affects the tool result */ }

        deliver("discover_gardssalg", filter, extra, results.map((row) => row.id));
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          // O5-6: the whole payload plus the list card's own fields.
          ...(cardsNow() ? { structuredContent: { ...result, card: buildGardssalgListCard(formatted) } } : {}),
        };
      } catch (err: any) {
        // Defensive: DB not open or other failure -> graceful degradation
        if (err.message?.includes("database") || err.message?.includes("no such table") || err.message?.includes("getDb")) {
          return {
            content: [{ type: "text" as const, text: "Ingen data tilgjengelig for oyeblikket. / No experience data available at this time." }],
          };
        }
        return toolInternalError("discover_gardssalg", err);
      }
    }),
  );

  // Tool 5: book_gardssalg (dev-request 2026-07-21-mcp-booking-tool, Daniel
  // GO 2026-07-21). A THIN wrapper over the EXACT SAME booking chain
  // POST /api/opplevelser/book uses (opplevelser.ts) — see the import
  // comment above for the full reuse list. This tool can only ever produce
  // the same 'reserved'/pending draft state the web form produces; it never
  // calls, and this file never imports, any confirm-token verification
  // logic — a booking becomes real only once the PRODUCER responds (confirm /
  // suggest another time / decline) via their own emailed respond-link
  // (existing, untouched flow). The guest's emailed link is read-only status,
  // never a confirm action.
  server.registerTool(
    "book_gardssalg",
    {
      title: BOOK_GARDSSALG_TITLE[previewTexts],
      description:
        BOOK_GARDSSALG_LEAD[previewTexts] +
        "Send inn en reservasjonsforespørsel for et gårdssalg-besøk. " +
        "IMPORTANT: this NEVER creates a confirmed booking — it creates a PENDING request, exactly " +
        "like the producer's own website form. The PRODUCER reviews the request and responds " +
        "(confirms, proposes another time, or declines); guest_email only receives a read-only " +
        "status link, never anything that can finalize the booking. No payment is involved " +
        "(pickup/visit, pay on arrival, as today). Only producers with an active booking status " +
        "(see discover_gardssalg's booking.live field) can be booked — a paused/not-yet-onboarded " +
        "producer is rejected with a clear message, never a silent failure. " +
        "VIKTIG: oppretter ALDRI en bekreftet booking — kun en avventende forespørsel; produsenten " +
        "mottar forespørselen og svarer (bekrefter, foreslår nytt tidspunkt eller avslår). " +
        "ONE-SENTENCE FLOW («book et møte hos X fredag 20. oktober kl. 10 for 4 personer»): call this ONCE with " +
        "provider_query='X' (the producer's name — no discover_gardssalg round-trip needed), slot_at, party_size, " +
        "guest_name, guest_email and requested_weekday='fredag'. The tool resolves X to exactly one producer " +
        "(or returns candidates / not-found with NO booking created), checks that the date really is a Friday " +
        "(or returns weekday_mismatch:true with the nearest Fridays, NO booking created), then submits the request " +
        "and notifies the producer by email. guest_name and guest_email are the HUMAN guest's own — ask the guest " +
        "for them if you do not have them; never invent or reuse someone else's. " +
        "Required: provider_id OR provider_query, slot_at (requested date/time, 'YYYY-MM-DDTHH:MM' Europe/Oslo), " +
        "party_size, guest_name, guest_email. Optional: requested_weekday, experience_id, guest_phone, notes, " +
        "confirm_outside_hours. " +
        "The requested slot_at is ALWAYS hard-rejected if it's in the past or too far ahead. If the " +
        "producer has stated opening hours and slot_at falls outside them, this returns " +
        "outside_hours:true (not an error) and creates no booking — retry once with " +
        "confirm_outside_hours:true if the exact requested time should be kept anyway. " +
        "On success the response carries the resolved producer (provider.navn) and slot_at_local " +
        "(e.g. 'fredag 23. oktober 2026 kl. 10:00') — read both back to the guest. " +
        "Example: provider_query 'Fjordgard Bryggeri', slot_at '2026-10-23T10:00', requested_weekday 'fredag', " +
        "party_size 4, guest_name 'Kari Nordmann', guest_email 'kari@example.no'." +
        (previewTexts === "on" ? ` ${BOOK_GARDSSALG_PREVIEW_DESCRIPTION_TAIL}` : ""),
      inputSchema: previewTexts === "on" ? { ...BookGardssalgInputSchema, ...BookGardssalgPreviewField } : BookGardssalgInputSchema,
      annotations: {
        title: "Request a gårdssalg booking",
        readOnlyHint: false,
        // Destructive: the request itself is only a pending row, but the call
        // e-mails the producer and the guest, and a sent e-mail cannot be
        // recalled — OpenAI's rule for "sending messages … you can't undo".
        // Same rule as lokal_cart_submit. (ChatGPT app review 2026-09-24:
        // false in v1.0.0.)
        destructiveHint: true,
        idempotentHint: false,
        // openWorldHint is TRUE because submitting reaches third parties outside
        // this app: the producer is notified and the guest receives a
        // confirmation-of-request email. Same rule as lokal_cart_submit on the
        // RFB endpoint (slookisen/lokal#836) — an outbound e-mail to someone
        // outside the app is open-world, whatever the record it writes.
        openWorldHint: true,
      },
      ...(cardsOn ? cardToolMeta(GARDSSALG_BOOKING_CARD_URI) : {}),
    },
    withFunnelOutcome(classifyBookGardssalgResult, async (args, extra) => {
      const result = await runBookGardssalg(args, {
        sourceClient: () => sessionSourceClient(extra),
        logInteraction: (bookingRef) => logExperiencesInteraction({
          skill: "book_gardssalg",
          queryText: bookingRef,
          ctx: { clientIdentity: getClientIdentity?.(), requestMeta: getRequestMeta?.() },
        }),
      });
      // O5-6: + the booking card (text untouched). Fail-open: no card on error.
      if (!cardsNow()) return result;
      try {
        return withGardssalgBookingCard(result, args);
      } catch {
        return result;
      }
    }),
  );

  // O5-2: registered last and only with the flag on, so tools/list with the
  // flag off is byte-identical. Reads only. A wrong reference and a wrong
  // guest_ref get the same answer and no booking data. Rate limited by
  // GARDSSALG_STATUS_LOOKUP_LIMIT (router.use above). Logs nothing about the
  // guest, the reference or the guest_ref.
  if (gardssalgStatusToolEnabled()) {
    server.registerTool(
      "get_gardssalg_booking",
      {
        title: GET_GARDSSALG_BOOKING_TITLE,
        description: GET_GARDSSALG_BOOKING_DESCRIPTION,
        inputSchema: GetGardssalgBookingInputSchema,
        annotations: {
          title: GET_GARDSSALG_BOOKING_SHORT_TITLE,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          // Closed world: reads Opplevagent's own booking table, sends nothing.
          openWorldHint: false,
        },
        ...(cardsOn ? cardToolMeta(GARDSSALG_BOOKING_CARD_URI) : {}),
      },
      async ({ booking_ref, guest_ref }) => {
        try {
          const booking = verifyGuestRef(booking_ref, guest_ref);
          try {
            logExperiencesInteraction({
              skill: "get_gardssalg_booking",
              ctx: { clientIdentity: getClientIdentity?.(), requestMeta: getRequestMeta?.() },
            });
          } catch { /* fail-open: never affects the tool result */ }
          if (!booking) return jsonToolResult(gardssalgBookingNotFoundPayload());
          const payload = gardssalgBookingStatusPayload(booking);
          // O5-6: + the booking card (text untouched).
          const card = cardsNow()
            ? bookingCardFor(booking, payload.status, String((payload.provider as { navn?: unknown } | undefined)?.navn || booking.provider_id), payload.status_url)
            : null;
          return card ? { ...jsonToolResult(payload), structuredContent: { ...payload, card } } : jsonToolResult(payload);
        } catch (err: any) {
          return toolInternalError("get_gardssalg_booking", err);
        }
      }
    );
  }

  // O5-3: registered last and only with GARDSSALG_MCP_CANCEL_TOOL_ENABLED and
  // GARDSSALG_CANCEL_ENABLED on (gardssalgCancelToolEnabled()), so tools/list
  // with the flag off is byte-identical. A wrong reference and a wrong
  // guest_ref get get_gardssalg_booking's not-found answer, write nothing and
  // send nothing. The cancellation is O1-5's guestCancel(); the producer gets
  // one e-mail from the call that wrote it. Rate limited by
  // GARDSSALG_CANCEL_LIMIT (router.use above). Logs nothing about the guest,
  // the reference, the guest_ref or the reason.
  if (gardssalgCancelToolEnabled()) {
    server.registerTool(
      "cancel_gardssalg_booking",
      {
        title: CANCEL_GARDSSALG_BOOKING_TITLE,
        description: CANCEL_GARDSSALG_BOOKING_DESCRIPTION,
        inputSchema: CancelGardssalgBookingInputSchema,
        annotations: {
          title: CANCEL_GARDSSALG_BOOKING_SHORT_TITLE,
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          // Closed world: Opplevagent's own booking table and its own e-mail to the producer.
          openWorldHint: false,
        },
      },
      async ({ booking_ref, guest_ref, reason }) => {
        try {
          // Always verify first (it hashes in every branch), then re-check the
          // switches: a session registered before a flag went off cancels nothing.
          const verified = verifyGuestRef(booking_ref, guest_ref);
          const booking = gardssalgCancelToolEnabled() ? verified : null;
          try {
            logExperiencesInteraction({
              skill: "cancel_gardssalg_booking",
              ctx: { clientIdentity: getClientIdentity?.(), requestMeta: getRequestMeta?.() },
            });
          } catch { /* fail-open: never affects the tool result */ }
          if (!booking) return jsonToolResult(gardssalgBookingNotFoundPayload());
          const result = gardssalgCancelBooking(booking, reason);
          if (result.cancelled) {
            try {
              await sendGuestCancelToProducer(result.cancelled.booking, result.cancelled.mode);
            } catch {
              // No reference or guest data in the log line.
              console.error("[booking-cancel] mcp: producer cancel notice failed");
            }
          }
          return jsonToolResult(result.payload);
        } catch (err: any) {
          return toolInternalError("cancel_gardssalg_booking", err);
        }
      }
    );
  }

  // O5-6: the two card resources, listed last and only with the flag on, so
  // resources/list with the flag off is byte-identical.
  if (cardsOn) {
    registerCardResource(server, "gardssalg-producers", GARDSSALG_LIST_CARD_URI, GARDSSALG_LIST_CARD_HTML,
      "A list of the gårdssalg producers the assistant just found: name, type of place, municipality and whether it takes visit requests, with a Request a visit button and a link to the profile page. The assistant should summarise briefly rather than repeat every producer.");
    registerCardResource(server, "gardssalg-booking", GARDSSALG_BOOKING_CARD_URI, GARDSSALG_BOOKING_CARD_HTML,
      "A summary of one visit request: producer, time, number of guests, status and a link to the guest's status page. In a preview it shows what will be sent, and to whom; nothing has been sent.");
  }
}

// ─── Session management ──────────────────────────────────────
// Each MCP client gets its own transport+server pair.
// Sessions are cleaned up after 30 min of inactivity (mirrors dental-mcp.ts).

interface ExperiencesMcpSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastActivity: number;
  clientIdentity?: string;
  requestMeta?: RequestMeta;  // (dev-request 2026-07-10-opplevagent-conversation-logging) internal-traffic classification signals
}

const experiencesSessions = new Map<string, ExperiencesMcpSession>();
// F1-3: ids this process ended (DELETE or idle sweep) keep their 404.
const terminatedExperiencesSessions = new TerminatedMcpIds();
const EXPERIENCES_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

// The rate limiter's "is this a live session?" check (router.use near the
// top of this file): only a session this router minted gets its own bucket.
export function hasExperiencesMcpSession(sessionId: string): boolean {
  return experiencesSessions.has(sessionId);
}

// Cleanup stale sessions every 5 minutes (mirrors dental-mcp.ts)
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of experiencesSessions) {
    if (now - session.lastActivity > EXPERIENCES_SESSION_TTL_MS) {
      session.transport.close?.();
      experiencesSessions.delete(id);
      terminatedExperiencesSessions.add(id);
    }
  }
}, 5 * 60 * 1000);

/** serverInfo title and icons (G3-S5): the brand's name and 512 PNG logo, read from BRAND_ENTITIES.experiences. */
export const OPPLEVAGENT_MCP_SERVER_TITLE = `${BRAND_ENTITIES.experiences.name} — norske opplevelser`;
export const OPPLEVAGENT_MCP_SERVER_ICONS = brandMcpIcons(BRAND_ENTITIES.experiences);

/** The McpServer without tools; used by a new session and by the stateless answer to an unknown id (F1-3). */
function buildOpplevagentMcpServer(): McpServer {
  return new McpServer({
    name: "opplevagent",
    version: mcpPackageVersion("experiences"),
    title: OPPLEVAGENT_MCP_SERVER_TITLE,
    websiteUrl: BRAND_ENTITIES.experiences.url,
    icons: OPPLEVAGENT_MCP_SERVER_ICONS,
    description:
      "AI-discoverable marketplace of Norwegian experiences — curated, Brreg-verified activities " +
      "searchable by county, category, weather, season, and group size. / " +
      "Kuratert markedsplass for norske opplevelser, sokbar for AI-agenter.",
  }, { instructions: opplevagentMcpInstructions(), maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS });
}

/** The McpServer with its tools, for one request without a session. */
function buildOpplevagentMcpServerFor(req: Request): McpServer {
  const server = buildOpplevagentMcpServer();
  const clientIdentity = detectExperiencesMcpClient(req);
  const requestMeta = buildRequestMeta(req);
  registerExperienceTools(server, () => clientIdentity, () => requestMeta);
  return server;
}

async function getOrCreateExperiencesSession(
  sessionId: string | undefined,
  isInitialize: boolean,
  req?: Request
): Promise<{ id: string; session: ExperiencesMcpSession } | { notFound: true }> {
  if (sessionId && experiencesSessions.has(sessionId)) {
    const session = experiencesSessions.get(sessionId)!;
    session.lastActivity = Date.now();
    if (!session.clientIdentity && req) {
      session.clientIdentity = detectExperiencesMcpClient(req);
    }
    if (!session.requestMeta && req) {
      session.requestMeta = buildRequestMeta(req);
    }
    return { id: sessionId, session };
  }

  if (!isInitialize) {
    // A session id was PROVIDED but is unknown/expired (in-memory Map wiped
    // by a deploy/restart), or no session id was sent at all — per the MCP
    // spec both are a 404, not a silently-created new session (mirrors
    // getOrCreateSession() in mcp.ts / getOrCreateDentalSession() in
    // dental-mcp.ts, PR #878). Nothing is inserted into `experiencesSessions`
    // on this branch.
    return { notFound: true };
  }

  // initialize ALWAYS mints the server's own id — a client-supplied id is
  // never adopted, whether or not it happens to already be in the map.
  const id = randomUUID();
  const clientIdentity = req ? detectExperiencesMcpClient(req) : undefined;
  const requestMeta = req ? buildRequestMeta(req) : undefined;

  const server = buildOpplevagentMcpServer();

  // Getters read live from the sessions map (by id) rather than closing over
  // a snapshot, so a later request on the same session that resolves a
  // clientIdentity/requestMeta the first request couldn't (see the reuse
  // branch above) is visible to tool calls made after that point too.
  registerExperienceTools(
    server,
    () => experiencesSessions.get(id)?.clientIdentity,
    () => experiencesSessions.get(id)?.requestMeta,
  );

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => id,
  });

  await server.connect(transport);

  const session: ExperiencesMcpSession = {
    transport,
    server,
    lastActivity: Date.now(),
    clientIdentity,
    requestMeta,
  };
  experiencesSessions.set(id, session);
  return { id, session };
}

// ─── Routes ─────────────────────────────────────────────────

// POST /mcp — Main MCP message handler (JSON-RPC over HTTP)
// The opplevagent host-gate in index.ts dispatches the UNstripped path
// ("/mcp") into this router (no app.use prefix mounting, mirroring
// dental-mcp.ts / dental-a2a.ts). Routes therefore match both "/" and "/mcp"
// so the router works under either mounting style and never falls through
// (next()) to the rfb /mcp router.
router.post(["/", "/mcp"], async (req: Request, res: Response) => {
  try {
    // MCP 2026-07-28 (no session), when it is on; every other request goes on below as before.
    if (await serveModernMcpRequest(req, res, () => buildOpplevagentMcpServerFor(req))) return;
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    // F1-3: an id this process does not know (e.g. from before a deploy) on a
    // stateless request is answered without a session instead of a 404.
    if (shouldServeUnknownMcpIdStateless(sessionId, (id) => experiencesSessions.has(id) || terminatedExperiencesSessions.has(id), req.body)) {
      await serveMcpRequestWithoutSession(buildOpplevagentMcpServerFor(req), req, res, req.body);
      return;
    }
    const result = await getOrCreateExperiencesSession(sessionId, isMcpInitializeRequestBody(req.body), req);
    if ("notFound" in result) {
      sendMcpSessionNotFound(res);
      return;
    }
    // Usage log (dev-request 2026-12-06-brukslogg-chatgpt-kall-uten-klientnavn):
    // the session's assistant by the same rule as sessionSourceClient in
    // registerExperienceTools (session identity, else headers + initialize name).
    const { session } = result;
    setMcpSessionAssistant(res, () => session.clientIdentity
      ?? aiClientFromHeaders(req.headers, session.server.server?.getClientVersion?.()?.name ?? null));
    await result.session.transport.handleRequest(req, res, req.body);
  } catch (err: any) {
    console.error("[experiences-mcp] POST error:", err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: "MCP transport error" });
    }
  }
});

// GET /mcp — SSE stream for server-to-client notifications
router.get(["/", "/mcp"], async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId || !experiencesSessions.has(sessionId)) {
    // Return a human-friendly landing page for browser GET (Accept: text/html, no session).
    // The MCP POST/session handshake path is unaffected — this branch only fires when
    // there is no valid session header, which a real MCP client would never send as GET.
    const accept = req.headers["accept"] || "";
    if (accept.includes("text/html")) {
      res.status(200).contentType("text/html").send(`<!doctype html>
<html lang="no">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Opplevagent MCP — Model Context Protocol</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:60px auto;padding:0 24px;color:#1a1a1a;line-height:1.6}
h1{font-size:1.5rem;margin-bottom:.25rem}p{margin:.75rem 0}code{background:#f0f0f0;padding:2px 6px;border-radius:4px;font-size:.9em}
pre{background:#f6f8fa;border:1px solid #e1e4e8;border-radius:6px;padding:16px;overflow-x:auto;font-size:.85rem}
a{color:#0070f3}.back{display:inline-block;margin-top:24px;color:#555;text-decoration:none;font-size:.9rem}
.company-line{margin-top:32px;padding-top:12px;border-top:1px solid #e1e4e8;font-size:.8rem;color:#666}.company-line a{color:inherit}</style>
</head>
<body>
<h1>Opplevagent MCP-endepunkt</h1>
<p>Dette er Opplevagent sitt <a href="https://modelcontextprotocol.io" rel="noopener">Model Context Protocol</a>-endepunkt (Streamable HTTP). Det er designet for AI-agenter og MCP-klienter, ikke nettlesere.</p>
<p><strong>Koble til fra Claude Desktop / ChatGPT:</strong><br>Lim inn denne URL-en som MCP-server:</p>
<pre>https://opplevagent.no/mcp</pre>
<p><strong>Tilgjengelige verktøy:</strong></p>
<ul>
<li><code>discover_experiences</code> — finn opplevelser etter fylke, kategori, vær, sesong, pris, varighet</li>
<li><code>list_experience_categories</code> — alle kategorier med antall opplevelser</li>
<li><code>get_experience</code> — hent én opplevelse med full profil</li>
<li><code>discover_gardssalg</code> — finn gårdssalg-produsenter etter fylke, kommune, produsenttype, nær-meg og bookingstatus</li>
<li><code>book_gardssalg</code> — send inn en reservasjonsforespørsel hos en gårdssalg-produsent (kun avventende/pending — produsenten svarer via e-post, ingen betaling)</li>
</ul>
<p><strong>For utviklere — eksempel (cURL):</strong></p>
<pre>curl -X POST https://opplevagent.no/mcp \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'</pre>
<p>Se også: <a href="/.well-known/agent-card.json">Agent Card</a> · <a href="/openapi.json">OpenAPI 3.1</a> · <a href="/llms.txt">llms.txt</a></p>
<a class="back" href="/">← Tilbake til Opplevagent</a>
<footer class="company-line">${companyFooterLineHtml("nb", { contactHref: "/kontakt" })}</footer>
</body></html>`);
      return;
    }
    sendMcpSessionNotFound(res);
    return;
  }
  const session = experiencesSessions.get(sessionId)!;
  session.lastActivity = Date.now();
  await session.transport.handleRequest(req, res, req.body);
});

// DELETE /mcp — Session cleanup
router.delete(["/", "/mcp"], async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (sessionId && experiencesSessions.has(sessionId)) {
    const session = experiencesSessions.get(sessionId)!;
    session.transport.close?.();
    experiencesSessions.delete(sessionId);
    terminatedExperiencesSessions.add(sessionId);
  }
  res.status(200).json({ ok: true });
});

// Hard stop — any /mcp/* subpath that did not match above must NOT
// fall through to rfb's /mcp router via next() (mirrors dental-mcp.ts PR-115 pattern).
router.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found on Opplevagent MCP endpoint" });
});

export default router;
